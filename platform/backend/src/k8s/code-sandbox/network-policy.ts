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
 * Per-environment code sandbox egress policy — a thin reuse of the MCP
 * server-runtime network-policy machinery.
 *
 * A sandbox's pod carries its target's labels, so a pod-level egress policy
 * governs every command it runs. We therefore apply the *same* egress policy
 * an MCP server in the environment would get, just targeting the sandbox
 * pods' labels. The label and object names keep the values live clusters
 * already carry. The provider selection (plain NetworkPolicy / Cilium / GKE FQDN / AWS)
 * mirrors `K8sDeployment.applyK8sNetworkPolicy` exactly — see DESIGN.md.
 */

const SANDBOX_APP_LABEL = "dagger-engine";
const SANDBOX_INGRESS_POLICY_NAME = "dagger-engine-deny-ingress";

/** RFC1123 name of a target's policy objects. */
export function sandboxTargetResourceName(environmentId: string): string {
  return `dagger-engine-${environmentId}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, "-")
    .slice(0, 253)
    .replace(/^[^a-z0-9]+/, "")
    .replace(/[^a-z0-9]+$/g, "");
}

/** Labels stamped on a target's sandbox pods and matched by its egress policy. */
export function sandboxTargetPodLabels(
  environmentId: string,
): Record<string, string> {
  return {
    app: SANDBOX_APP_LABEL,
    "dagger-environment-id": environmentId,
  };
}

/**
 * Deny all inbound traffic to every sandbox pod in a namespace. The
 * platform drives a sandbox through the Kubernetes API (a pod exec), never
 * over the pod network, so no pod needs to connect to one. Namespace-wide and
 * the same for every target, so it is applied before any sandbox starts and
 * never removed with a target.
 */
export function buildSandboxIngressPolicy(
  labels: Record<string, string>,
): k8s.V1NetworkPolicy {
  return {
    apiVersion: "networking.k8s.io/v1",
    kind: "NetworkPolicy",
    metadata: {
      name: SANDBOX_INGRESS_POLICY_NAME,
      labels: {
        ...labels,
        "app.kubernetes.io/managed-by": "archestra",
        "archestra.io/resource": "dagger-ingress-policy",
      },
    },
    spec: {
      podSelector: { matchLabels: { app: SANDBOX_APP_LABEL } },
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
export type SandboxEgressPolicyObject =
  | { kind: "NetworkPolicy"; object: k8s.V1NetworkPolicy }
  | {
      kind:
        | "CiliumNetworkPolicy"
        | "FQDNNetworkPolicy"
        | "ApplicationNetworkPolicy";
      object: Record<string, unknown>;
    };

/**
 * Build the network-policy object(s) to apply to an environment's sandbox
 * pods, given the environment's effective egress policy and the cluster's CNI
 * capabilities. Pure — performs no cluster calls — so it is unit-testable.
 *
 * `unrestricted` (and the built-in default) get an open-egress floor: all public
 * egress is allowed, private/link-local ranges are not. `off`/`restricted` use
 * the shared MCP builders, mirroring the provider precedence in
 * `K8sDeployment.applyK8sNetworkPolicy`: Cilium > GKE-FQDN > AWS > Kubernetes
 * (the GKE-FQDN path additionally emits a plain NetworkPolicy for the CIDR rules).
 */
export function buildSandboxEgressPolicies(params: {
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
}): SandboxEgressPolicyObject[] {
  const { environmentId, effectivePolicy, capabilities } = params;
  const clusterDnsIps = params.clusterDnsIps ?? [];

  const podSelectorLabels = sandboxTargetPodLabels(environmentId);
  const name = constructManagedNetworkPolicyName(
    sandboxTargetResourceName(environmentId),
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
