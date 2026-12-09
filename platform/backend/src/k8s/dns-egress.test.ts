import { afterEach, describe, expect, test } from "vitest";
import config from "@/config";
import {
  dnsEgressCiliumEndpoints,
  dnsEgressNetworkPolicyPeers,
} from "./dns-egress";

describe("dns egress selectors", () => {
  afterEach(() => {
    config.orchestrator.kubernetes.dnsEgressSelectors = [];
  });

  // Cilium's local redirect sends kube-dns lookups to the node-local-dns pod,
  // so a rule naming only kube-dns drops them.
  test("always allow kube-dns and node-local-dns in kube-system", () => {
    expect(dnsEgressNetworkPolicyPeers()).toEqual([
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
        },
        podSelector: { matchLabels: { "k8s-app": "kube-dns" } },
      },
      {
        namespaceSelector: {
          matchLabels: { "kubernetes.io/metadata.name": "kube-system" },
        },
        podSelector: { matchLabels: { "k8s-app": "node-local-dns" } },
      },
    ]);
  });

  test("add configured selectors after the built-in ones, without duplicates", () => {
    config.orchestrator.kubernetes.dnsEgressSelectors = [
      { namespace: "dns", matchLabels: { app: "unbound", tier: "cache" } },
      { namespace: "kube-system", matchLabels: { "k8s-app": "kube-dns" } },
    ];

    expect(
      dnsEgressNetworkPolicyPeers().map((peer) => [
        peer.namespaceSelector?.matchLabels?.["kubernetes.io/metadata.name"],
        peer.podSelector?.matchLabels,
      ]),
    ).toEqual([
      ["kube-system", { "k8s-app": "kube-dns" }],
      ["kube-system", { "k8s-app": "node-local-dns" }],
      ["dns", { app: "unbound", tier: "cache" }],
    ]);
  });

  test("render Cilium endpoints with k8s-prefixed labels", () => {
    config.orchestrator.kubernetes.dnsEgressSelectors = [
      { namespace: "dns", matchLabels: { app: "unbound" } },
    ];

    expect(dnsEgressCiliumEndpoints()).toEqual([
      {
        matchLabels: {
          "k8s:io.kubernetes.pod.namespace": "kube-system",
          "k8s:k8s-app": "kube-dns",
        },
      },
      {
        matchLabels: {
          "k8s:io.kubernetes.pod.namespace": "kube-system",
          "k8s:k8s-app": "node-local-dns",
        },
      },
      {
        matchLabels: {
          "k8s:io.kubernetes.pod.namespace": "dns",
          "k8s:app": "unbound",
        },
      },
    ]);
  });
});
