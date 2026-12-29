import { describe, expect, test } from "vitest";
import {
  findUnsupportedEnvironmentSettings,
  findUnsupportedServerSettings,
} from "./unsupported-settings";

type Server = Parameters<typeof findUnsupportedServerSettings>[0];

function find(
  settings: Partial<Omit<Server, "localConfig">> & {
    localConfig?: Partial<NonNullable<Server["localConfig"]>>;
  },
): string[] {
  return findUnsupportedServerSettings({
    deploymentSpecYaml: null,
    hasHostBoundCredentials: false,
    ...settings,
    localConfig: { command: "node", ...settings.localConfig },
  });
}

describe("findUnsupportedServerSettings", () => {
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
      /variables from the Secret "shared" need Kubernetes/,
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
      }),
    ).toEqual([]);
  });
});

describe("findUnsupportedEnvironmentSettings", () => {
  test.each<
    [string, Parameters<typeof findUnsupportedEnvironmentSettings>[0], RegExp]
  >([
    ["a namespace", { namespace: "team-a" }, /namespace "team-a"/],
    ["a node pool", { nodePool: "untrusted" }, /node pool "untrusted"/],
    [
      "restricted egress",
      { networkPolicy: { egressMode: "restricted" } },
      /unrestricted or off/,
    ],
  ])("names %s", (_, settings, message) => {
    const found = findUnsupportedEnvironmentSettings(settings);

    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(message);
    expect(found[0]).toMatch(/needs Kubernetes/);
  });

  test("accepts open and closed egress", () => {
    for (const egressMode of ["unrestricted", "off"] as const) {
      expect(
        findUnsupportedEnvironmentSettings({ networkPolicy: { egressMode } }),
      ).toEqual([]);
    }
  });
});
