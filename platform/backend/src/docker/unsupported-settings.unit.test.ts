import { describe, expect, test } from "vitest";
import { findUnsupportedDockerSettings } from "./unsupported-settings";

type Params = Parameters<typeof findUnsupportedDockerSettings>[0];

function find({
  localConfig,
  deploymentSpecYaml = null,
  ...rest
}: Partial<Omit<Params, "catalogItem">> &
  Partial<Params["catalogItem"]>): string[] {
  return findUnsupportedDockerSettings({
    catalogItem: {
      deploymentSpecYaml,
      localConfig: { command: "node", ...localConfig },
    },
    placement: {},
    networkPolicy: null,
    hasHostBoundCredentials: false,
    ...rest,
  });
}

describe("findUnsupportedDockerSettings", () => {
  test.each<[string, Parameters<typeof find>[0], RegExp]>([
    [
      "a custom deployment YAML",
      { deploymentSpecYaml: "kind: Deployment" },
      /deployment YAML/,
    ],
    [
      "a service account",
      { localConfig: { serviceAccount: "operator" } },
      /service account "operator"/,
    ],
    [
      "envFrom",
      { localConfig: { envFrom: [{ type: "secret", name: "shared" }] } },
      /existing Secrets and ConfigMaps/,
    ],
    [
      "an existing pull secret",
      {
        localConfig: {
          imagePullSecrets: [{ source: "existing", name: "reg" }],
        },
      },
      /username and password/,
    ],
    ["a node port", { localConfig: { nodePort: 30_000 } }, /node port/],
    [
      "a namespace",
      { placement: { namespace: "team-a" } },
      /namespace "team-a"/,
    ],
    [
      "a node pool",
      { placement: { nodePool: "untrusted" } },
      /node pool "untrusted"/,
    ],
    [
      "restricted egress",
      { networkPolicy: { egressMode: "restricted" } },
      /unrestricted or off/,
    ],
    [
      "a credential bound to hosts",
      { hasHostBoundCredentials: true },
      /limited to certain hosts/,
    ],
  ])("names %s", (_, params, message) => {
    const found = find(params);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(message);
    expect(found[0]).toMatch(/needs? Kubernetes/);
  });

  test("names every setting at once", () => {
    expect(
      find({
        deploymentSpecYaml: "kind: Deployment",
        localConfig: { nodePort: 30_000 },
      }),
    ).toHaveLength(2);
  });

  test("accepts what Docker can do", () => {
    expect(
      find({
        deploymentSpecYaml: "  ",
        localConfig: {
          serviceAccount: "default",
          envFrom: [],
          imagePullSecrets: [
            { source: "credentials", server: "ghcr.io", username: "bot" },
          ],
        },
        networkPolicy: { egressMode: "off" },
      }),
    ).toEqual([]);
  });
});
