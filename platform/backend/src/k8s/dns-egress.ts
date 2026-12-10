import type * as k8s from "@kubernetes/client-node";

// === Public API ===

/** `to` peers for a Kubernetes NetworkPolicy DNS rule. */
export function dnsEgressNetworkPolicyPeers(): k8s.V1NetworkPolicyPeer[] {
  return DNS_POD_APP_LABELS.map((app) => ({
    namespaceSelector: {
      matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
    },
    podSelector: { matchLabels: { "k8s-app": app } },
  }));
}

/** `toEndpoints` entries for a CiliumNetworkPolicy DNS rule. */
export function dnsEgressCiliumEndpoints(): Array<{
  matchLabels: Record<string, string>;
}> {
  return DNS_POD_APP_LABELS.map((app) => ({
    matchLabels: {
      "k8s:io.kubernetes.pod.namespace": "kube-system",
      "k8s:k8s-app": app,
    },
  }));
}

// === Internal helpers ===

/**
 * The `k8s-app` labels of the kube-system pods that answer DNS, which egress
 * policies allow port 53 to. They are matched by label rather than IP: a
 * Service's ClusterIP never matches, because kube-proxy or Cilium rewrites it
 * to a pod IP before the egress policy runs.
 *
 * CoreDNS carries `kube-dns`. NodeLocal DNSCache carries `node-local-dns`;
 * Cilium's local redirect policy, for one, sends every lookup for the kube-dns
 * Service to the node-local-dns pod on the same node.
 */
const DNS_POD_APP_LABELS = ["kube-dns", "node-local-dns"];
