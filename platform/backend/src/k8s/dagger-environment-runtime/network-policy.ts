import type * as k8s from "@kubernetes/client-node";
import type { ClusterIpFamily } from "@/k8s/cluster-ip-families";
import {
  buildManagedAwsApplicationNetworkPolicy,
  buildManagedCiliumNetworkPolicy,
  buildManagedGkeFqdnNetworkPolicy,
  buildManagedNetworkPolicy,
  buildUnrestrictedFloorPolicy,
  constructManagedNetworkPolicyName,
  shouldManageK8sNetworkPolicy,
  shouldUseAwsApplicationNetworkPolicy,
  shouldUseCiliumNetworkPolicy,
  shouldUseGkeFqdnNetworkPolicy,
} from "@/k8s/mcp-server-runtime/network-policy";
import type {
  EffectiveNetworkPolicy,
  K8sNetworkPolicyCapabilities,
} from "@/types";

/**
 * Per-environment Dagger engine egress policy — a thin reuse of the MCP
 * server-runtime network-policy machinery.
 *
 * The Dagger engine pod is the chokepoint all sandbox exec traffic SNATs through
 * (it leaves the pod with the engine pod's IP), so a pod-level egress policy on
 * the engine governs the execs. We therefore apply the *same* egress policy an
 * MCP server in the environment would get, just targeting the engine pod's
 * labels. The provider selection (plain NetworkPolicy / Cilium / GKE FQDN / AWS)
 * mirrors `K8sDeployment.applyK8sNetworkPolicy` exactly — see DESIGN.md.
 */

const DAGGER_ENGINE_APP_LABEL = "dagger-engine";
const DAGGER_ENGINE_INGRESS_POLICY_NAME = "dagger-engine-deny-ingress";

/** RFC1123 deployment name for an environment's dedicated Dagger engine. */
export function daggerEngineDeploymentName(environmentId: string): string {
  return `dagger-engine-${environmentId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 253)
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/g, "");
}

/** Labels stamped on the engine pod and matched by its egress policy. */
export function daggerEnginePodLabels(
  environmentId: string,
): Record<string, string> {
  return {
    app: DAGGER_ENGINE_APP_LABEL,
    "dagger-environment-id": environmentId,
  };
}

/**
 * Deny all inbound traffic to every Dagger engine pod in a namespace. The
 * platform drives an engine through the Kubernetes API (`kube-pod://` is a
 * pod exec), never over the pod network, so no pod needs to connect to one;
 * without this any pod in the cluster could reach a privileged engine.
 * Namespace-wide and the same for every engine, so it is applied before each
 * engine and never removed with one.
 */
export function buildDaggerEngineIngressPolicy(
  labels: Record<string, string>,
): k8s.V1NetworkPolicy {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: DAGGER_ENGINE_INGRESS_POLICY_NAME,
      labels: {
        ...labels,
        "app.kubernetes.io/managed-by": "archestra",
        "archestra.io/resource": "dagger-ingress-policy",
      },
    },
    spec: {
      podSelector: { matchLabels: { app: DAGGER_ENGINE_APP_LABEL } },
      policyTypes: ["Ingress"],
      ingress: [],
    },
  };
}

/** Labels only a pod sandbox carries, on top of its engine labels. */
export const CODE_SANDBOX_POD_LABELS = {
  "archestra.io/resource": "code-sandbox",
} as const;

/**
 * ConfigMap recording that a target's egress policy is applied. A pod sandbox
 * mounts it, so no sandbox pod starts for a target whose policy is missing:
 * with an engine, a target that was never reconciled had no engine to run on.
 */
export function sandboxPolicyMarkerName(environmentId: string): string {
  return `code-sandbox-policy-${environmentId}`;
}

/** A network-policy object ready to apply, tagged with its kind/CRD. */
export type DaggerEgressPolicyObject =
  | { kind: "NetworkPolicy"; object: k8s.V1NetworkPolicy }
  | {
      kind:
        | "CiliumNetworkPolicy"
        | "FQDNNetworkPolicy"
        | "ApplicationNetworkPolicy";
      object: Record<string, unknown>;
    };

/**
 * Build the network-policy object(s) to apply to an environment's Dagger engine
 * pod, given the environment's effective egress policy and the cluster's CNI
 * capabilities. Pure — performs no cluster calls — so it is unit-testable.
 *
 * `unrestricted` (and the built-in default) get an open-egress floor: all public
 * egress is allowed, private/link-local ranges are not. `off`/`restricted` use
 * the shared MCP builders, mirroring the provider precedence in
 * `K8sDeployment.applyK8sNetworkPolicy`: Cilium > GKE-FQDN > AWS > Kubernetes
 * (the GKE-FQDN path additionally emits a plain NetworkPolicy for the CIDR rules).
 */
export function buildDaggerEgressPolicies(params: {
  environmentId: string;
  effectivePolicy: EffectiveNetworkPolicy;
  capabilities?: K8sNetworkPolicyCapabilities | null;
  /**
   * Resolved by the caller; only the AWS ApplicationNetworkPolicy consumes it.
   * Omitted (or empty) adds no DNS bootstrap exception, matching the MCP
   * path when the cluster resolver cannot be determined.
   */
  clusterDnsIps?: string[];
  /**
   * Extra IPv4 CIDRs to block from the unrestricted floor's public-egress rule,
   * on top of the built-in RFC1918/link-local/metadata ranges. Set to the
   * cluster's Service and Pod CIDRs when they fall outside RFC1918 (common on
   * GKE and other managed clusters) so sandboxed code can't reach in-cluster
   * ClusterIP services. Only consumed by the floor.
   */
  additionalDeniedCidrs?: string[];
  /** Families the cluster serves; only consumed by the floor. */
  clusterIpFamilies?: ClusterIpFamily[];
}): DaggerEgressPolicyObject[] {
  const { environmentId, effectivePolicy, capabilities } = params;
  const clusterDnsIps = params.clusterDnsIps ?? [];

  const podSelectorLabels = daggerEnginePodLabels(environmentId);
  const name = constructManagedNetworkPolicyName(
    daggerEngineDeploymentName(environmentId),
  );

  if (!shouldManageK8sNetworkPolicy(effectivePolicy)) {
    // unrestricted / built-in default: open public egress, private ranges blocked.
    const allowedCidrs = effectivePolicy.policy?.allowedCidrs ?? [];
    return [
      {
        kind: "NetworkPolicy",
        object: buildUnrestrictedFloorPolicy({
          name,
          podSelectorLabels,
          labels: {
            "app.kubernetes.io/managed-by": "archestra",
            "archestra.io/resource": "dagger-egress-policy",
          },
          // Engine pods on clusters whose resolver isn't a labelled kube-dns
          // pod (NodeLocal DNSCache, custom DNS) need :53 to the resolver IPs
          // explicitly; the public-egress rule blocks the private/link-local
          // range such a resolver usually lives in.
          clusterDnsIps,
          additionalDeniedCidrs: params.additionalDeniedCidrs ?? [],
          allowedCidrs,
          clusterIpFamilies: params.clusterIpFamilies ?? [],
        }),
      },
    ];
  }

  if (shouldUseCiliumNetworkPolicy({ effectivePolicy, capabilities })) {
    return [
      {
        kind: "CiliumNetworkPolicy",
        object: buildManagedCiliumNetworkPolicy({
          name,
          podSelectorLabels,
          effectivePolicy,
        }),
      },
    ];
  }

  if (shouldUseGkeFqdnNetworkPolicy({ effectivePolicy, capabilities })) {
    return [
      {
        kind: "FQDNNetworkPolicy",
        object: buildManagedGkeFqdnNetworkPolicy({
          name,
          podSelectorLabels,
          effectivePolicy,
        }),
      },
      {
        kind: "NetworkPolicy",
        object: buildManagedNetworkPolicy({
          name,
          podSelectorLabels,
          effectivePolicy,
        }),
      },
    ];
  }

  if (shouldUseAwsApplicationNetworkPolicy({ effectivePolicy, capabilities })) {
    return [
      {
        kind: "ApplicationNetworkPolicy",
        object: buildManagedAwsApplicationNetworkPolicy({
          name,
          podSelectorLabels,
          effectivePolicy,
          clusterDnsIps,
        }),
      },
    ];
  }

  return [
    {
      kind: "NetworkPolicy",
      object: buildManagedNetworkPolicy({
        name,
        podSelectorLabels,
        effectivePolicy,
      }),
    },
  ];
}
