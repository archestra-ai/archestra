import type * as k8s from "@kubernetes/client-node";
import config, { type DnsEgressSelector } from "@/config";

// === Public API ===

/** `to` peers for a Kubernetes NetworkPolicy DNS rule. */
export function dnsEgressNetworkPolicyPeers(): k8s.V1NetworkPolicyPeer[] {
  return dnsEgressSelectors().map((selector) => ({
    namespaceSelector: {
      matchLabels: { "kubernetes.io/metadata.name": selector.namespace },
    },
    podSelector: { matchLabels: { ...selector.matchLabels } },
  }));
}

/** `toEndpoints` entries for a CiliumNetworkPolicy DNS rule. */
export function dnsEgressCiliumEndpoints(): Array<{
  matchLabels: Record<string, string>;
}> {
  return dnsEgressSelectors().map((selector) => ({
    matchLabels: {
      "k8s:io.kubernetes.pod.namespace": selector.namespace,
      ...Object.fromEntries(
        Object.entries(selector.matchLabels).map(([key, value]) => [
          `k8s:${key}`,
          value,
        ]),
      ),
    },
  }));
}

// === Internal helpers ===

/**
 * The DNS server pods that egress policies allow port 53 to, matched by label
 * rather than IP. A Service's ClusterIP never matches: kube-proxy or Cilium
 * rewrites it to a pod IP before the egress policy runs. So the rule has to
 * name the pods that actually answer.
 *
 * Built in: CoreDNS (`k8s-app: kube-dns`) and NodeLocal DNSCache
 * (`k8s-app: node-local-dns`). Cilium's local redirect policy, for one, sends
 * every lookup for the kube-dns Service to the node-local-dns pod on the same
 * node. Operators add their own with
 * `ARCHESTRA_ORCHESTRATOR_K8S_DNS_EGRESS_SELECTORS`.
 */
function dnsEgressSelectors(): DnsEgressSelector[] {
  const seen = new Set<string>();
  return [
    ...BUILT_IN_DNS_EGRESS_SELECTORS,
    ...config.orchestrator.kubernetes.dnsEgressSelectors,
  ].filter((selector) => {
    const key = JSON.stringify([
      selector.namespace,
      Object.entries(selector.matchLabels).sort(),
    ]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

const BUILT_IN_DNS_EGRESS_SELECTORS: DnsEgressSelector[] = [
  { namespace: "kube-system", matchLabels: { "k8s-app": "kube-dns" } },
  { namespace: "kube-system", matchLabels: { "k8s-app": "node-local-dns" } },
];
