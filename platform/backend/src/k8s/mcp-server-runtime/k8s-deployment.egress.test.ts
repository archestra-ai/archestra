import type * as k8s from "@kubernetes/client-node";
import type { Exec } from "@kubernetes/client-node";
import { describe, expect, test } from "vitest";
import type { InternalMcpCatalog, McpServer } from "@/types";
import K8sDeployment, { type McpServerEgress } from "./k8s-deployment";

const placeholder = "archestra-egress-github_token-server-1";
const egress: McpServerEgress = {
  image: "ghcr.io/archestra-ai/runtime-egress:1.6.0",
  bundle: {
    taskId: "server-1",
    replacements: [],
    hosts: [[placeholder, "ghs_real", ["api.github.com"], ["authorization"]]],
  },
};

function deployment(params: {
  egress: McpServerEgress | null;
  yaml?: string;
  environment?: Array<{
    key: string;
    type: "plain_text" | "secret";
    value?: string;
  }>;
}): k8s.V1Deployment {
  const catalogItem = {
    id: "catalog-1",
    deploymentSpecYaml: params.yaml ?? null,
    localConfig: {
      command: "node",
      arguments: ["server.js"],
      environment: (params.environment ?? []).map((entry) => ({
        promptOnInstallation: false,
        ...entry,
      })),
    },
  } as unknown as InternalMcpCatalog;
  return new K8sDeployment({
    mcpServer: {
      id: "server-1",
      name: "github",
      catalogId: "catalog-1",
    } as McpServer,
    k8sApi: {} as k8s.CoreV1Api,
    k8sAppsApi: {} as k8s.AppsV1Api,
    k8sAttach: {} as k8s.Attach,
    k8sLog: {} as k8s.Log,
    k8sExec: {} as Exec,
    namespace: "default",
    catalogItem,
    environmentValues: { GITHUB_TOKEN: placeholder },
    egress: params.egress,
  }).generateDeploymentSpec(
    "ghcr.io/example/github-mcp:1",
    catalogItem.localConfig as never,
    false,
    8080,
  );
}

const envOf = (container: k8s.V1Container | undefined) =>
  Object.fromEntries(
    (container?.env ?? []).map(({ name, value }) => [name, value]),
  );

describe("an MCP server holding credentials bound to hosts", () => {
  test("runs the egress sidecar and points the server at it", () => {
    const pod = deployment({
      egress,
      environment: [
        { key: "GITHUB_TOKEN", type: "secret" },
        {
          key: "NO_PROXY",
          type: "plain_text",
          // The credential's host must not bypass the sidecar.
          value: "internal.example.com,.github.com",
        },
      ],
    }).spec?.template.spec;

    expect(
      pod?.initContainers?.map(({ name, restartPolicy }) => [
        name,
        restartPolicy,
      ]),
    ).toEqual([["runtime-egress", "Always"]]);
    expect(pod?.volumes?.map(({ name }) => name)).toEqual([
      "runtime-egress-live",
      "runtime-egress-ca",
      "runtime-egress-credentials",
    ]);
    // Only the sidecar mounts the Secret, so its files can be world-readable
    // without an fsGroup the server's image may not expect.
    expect(
      pod?.volumes?.find(({ name }) => name === "runtime-egress-credentials")
        ?.secret,
    ).toMatchObject({
      secretName: "mcp-server-server-1-secrets-egress",
      defaultMode: 0o444,
    });
    const server = pod?.containers.find(({ name }) => name === "mcp-server");
    expect(server?.volumeMounts).toContainEqual({
      name: "runtime-egress-ca",
      mountPath: "/var/run/archestra-egress/ca",
      readOnly: true,
    });
    expect(envOf(server)).toMatchObject({
      HTTPS_PROXY: "http://127.0.0.1:39392",
      NO_PROXY: "internal.example.com,127.0.0.1,localhost,::1",
      NODE_USE_ENV_PROXY: "1",
      SSL_CERT_FILE: "/var/run/archestra-egress/ca/roots.pem",
      REQUESTS_CA_BUNDLE: "/var/run/archestra-egress/ca/roots.pem",
      NODE_EXTRA_CA_CERTS: "/var/run/archestra-egress/ca/ca.pem",
    });
    // Each variable once: the sidecar's values replace the server's own.
    const names = (server?.env ?? []).map(({ name }) => name);
    expect(names.filter((name) => name === "NO_PROXY")).toHaveLength(1);
    expect(JSON.stringify(pod)).not.toContain("ghs_real");
  });

  test("adds the sidecar to a Deployment written as YAML, for every container", () => {
    const pod = deployment({
      egress,
      yaml: `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: worker
          image: test:latest
        - name: mcp-server
          image: test:latest
`,
    }).spec?.template.spec;
    expect(pod?.initContainers?.[0]?.name).toBe("runtime-egress");
    // Custom YAML may hand the server's Secret to any container.
    for (const container of pod?.containers ?? [])
      expect(envOf(container)).toMatchObject({
        HTTPS_PROXY: "http://127.0.0.1:39392",
        SSL_CERT_FILE: "/var/run/archestra-egress/ca/roots.pem",
      });
  });

  test.each([
    [
      "the sidecar's Secret",
      `
      volumes:
        - name: stolen
          secret:
            secretName: \${archestra.secret_name}-egress
      containers:
        - name: mcp-server
          image: test:latest
          volumeMounts:
            - name: stolen
              mountPath: /stolen`,
      "only the egress sidecar may read",
    ],
    [
      "a volume of the sidecar",
      `
      containers:
        - name: mcp-server
          image: test:latest
          volumeMounts:
            - name: runtime-egress-credentials
              mountPath: /stolen`,
      "a volume of the egress sidecar",
    ],
  ])("refuses a Deployment written as YAML that mounts %s", (_, pod, error) => {
    expect(() =>
      deployment({
        egress,
        yaml: `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:${pod}
`,
      }),
    ).toThrow(error);
  });

  test("points a server with only an SSH key at the sidecar's SSH agent, not its proxy", () => {
    const pod = deployment({
      egress: {
        ...egress,
        bundle: {
          taskId: "server-1",
          replacements: [],
          hosts: [],
          sshKeys: [["ssh-ed25519 AAAA", "private"]],
        },
      },
    }).spec?.template.spec;
    const env = envOf(pod?.containers[0]);

    expect(pod?.initContainers?.[0]?.name).toBe("runtime-egress");
    expect(env.SSH_AUTH_SOCK).toBe(
      "/var/run/archestra-egress/ca/ssh-agent.sock",
    );
    expect(env).not.toHaveProperty("HTTPS_PROXY");
  });

  test("leaves a server without such credentials as it was", () => {
    const pod = deployment({ egress: null }).spec?.template.spec;
    expect(pod?.initContainers).toBeUndefined();
    expect(envOf(pod?.containers[0]).HTTPS_PROXY).toBeUndefined();
  });
});
