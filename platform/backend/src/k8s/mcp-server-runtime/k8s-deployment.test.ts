import { getEventListeners } from "node:events";
import { PassThrough } from "node:stream";
import type { LocalConfigSchema } from "@archestra/shared";
import type * as k8s from "@kubernetes/client-node";
import type { Attach, Exec, Log } from "@kubernetes/client-node";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import type { z } from "zod";
import config from "@/config";
import {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  MCP_FOREIGN_REPLICA_OWNER_ANNOTATION,
  MCP_HIBERNATED_ANNOTATION,
  MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION,
  // SPDX-SnippetEnd
} from "@/k8s/shared";
import type { ClusterLeaseGuard } from "@/models/mcp-deployment-lease";
import type {
  EffectiveNetworkPolicy,
  InternalMcpCatalog,
  K8sNetworkPolicyCapabilities,
  McpServer,
} from "@/types";
import { getMcpImagePullPolicy } from "./image-pull-policy";
import K8sDeployment, {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  classifySchedulingFailure,
  // SPDX-SnippetEnd
  fetchPlatformCredentials,
  fetchPlatformPodNodeSelector,
  fetchPlatformPodTolerations,
  getCachedPlatformNodeSelector,
  McpServerDeploymentFailedError,
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  McpServerUnschedulableError,
  // SPDX-SnippetEnd
  type McpServerEgress,
  resetPlatformNodeSelectorCache,
  resetPlatformTolerationsCache,
} from "./k8s-deployment";
import { buildEgressBaselineNetworkPolicy } from "./network-policy";

// Helper function to create a K8sDeployment instance with mocked dependencies
function createK8sDeploymentInstance(
  environmentValues?: Record<string, string | number | boolean>,
  userConfigValues?: Record<string, string>,
  catalogItem?: InternalMcpCatalog | null,
): K8sDeployment {
  // Create mock McpServer
  const mockMcpServer = {
    id: "test-server-id",
    name: "test-server",
    catalogId: "test-catalog-id",
    secretId: null,
    ownerId: null,
    reinstallRequired: false,
    localInstallationStatus: "idle",
    localInstallationError: null,
    createdAt: new Date(),
    updatedAt: new Date(),
  } as McpServer;

  // Create mock K8s API objects
  const mockK8sApi = {} as k8s.CoreV1Api;
  const mockK8sAppsApi = {} as k8s.AppsV1Api;
  const mockK8sNetworkingApi = {} as k8s.NetworkingV1Api;
  const mockK8sAttach = {} as Attach;
  const mockK8sLog = {} as Log;

  // Convert environment values to strings as the constructor expects
  const stringEnvironmentValues = environmentValues
    ? Object.fromEntries(
        Object.entries(environmentValues).map(([key, value]) => [
          key,
          String(value),
        ]),
      )
    : undefined;

  return new K8sDeployment({
    mcpServer: mockMcpServer,
    k8sApi: mockK8sApi,
    k8sAppsApi: mockK8sAppsApi,
    k8sNetworkingApi: mockK8sNetworkingApi,
    k8sAttach: mockK8sAttach,
    k8sLog: mockK8sLog,
    k8sExec: {} as Exec,
    namespace: "default",
    catalogItem,
    userConfigValues,
    environmentValues: stringEnvironmentValues,
  });
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
describe("classifySchedulingFailure", () => {
  // Verbatim kube-scheduler / quota-admission wordings: the classifier is only
  // as good as the strings it is fed, so paraphrasing them would prove nothing.
  const capacityMessages = [
    "Pod scheduling failed: 0/3 nodes are available: 3 Insufficient cpu. preemption: 0/3 nodes are available: 3 No preemption victims found for incoming pod.",
    "0/5 nodes are available: 5 Insufficient memory.",
    "0/2 nodes are available: 2 Insufficient ephemeral-storage.",
    "0/1 nodes are available: 1 Insufficient nvidia.com/gpu.",
    "0/4 nodes are available: 4 Too many pods.",
    'Resource quota exceeded: pods "mcp-test-server-7d9f" is forbidden: exceeded quota: compute-resources, requested: requests.cpu=1, used: requests.cpu=10, limited: requests.cpu=10',
    // Some nodes are merely full, so a scale-up still places this pod.
    "0/6 nodes are available: 2 Insufficient cpu, 4 node(s) had untolerated taint {dedicated: gpu}.",
  ];

  test.each(capacityMessages)("waits out %s", (message) => {
    expect(classifySchedulingFailure(message)).toBe("capacity");
  });

  // Nothing here is cleared by adding a node, so a wake that waited on it
  // would retry until its deadline and then retry again forever.
  const terminalMessages = [
    "0/3 nodes are available: 3 node(s) didn't match Pod's node affinity/selector.",
    "0/3 nodes are available: 3 node(s) had untolerated taint {node-role.kubernetes.io/control-plane: }.",
    "0/2 nodes are available: 2 pod has unbound immediate PersistentVolumeClaims.",
    "0/1 nodes are available: 1 node(s) didn't find available persistent volumes to bind.",
    "0/3 nodes are available: 3 node(s) had volume node affinity conflict.",
    "0/4 nodes are available: 4 node(s) didn't satisfy existing pods anti-affinity rules.",
    "0/3 nodes are available: 3 node(s) were unschedulable.",
    "Invalid ServiceAccount: error looking up service account default/missing-sa",
  ];

  test.each(terminalMessages)("fails fast on %s", (message) => {
    expect(classifySchedulingFailure(message)).toBe("terminal");
  });

  // Guessing "capacity" for an unknown string buys an unbounded retry loop;
  // guessing "terminal" only reproduces the behavior that shipped before.
  test.each(["", "Pod scheduling failed: something nobody has seen before"])(
    "treats unrecognized wording as terminal: %s",
    (message) => {
      expect(classifySchedulingFailure(message)).toBe("terminal");
    },
  );
});
// SPDX-SnippetEnd

describe("K8sDeployment.createContainerEnvFromConfig", () => {
  test.each([
    {
      testName: "returns empty array when no environment config is provided",
      input: undefined,
      expected: [],
    },
    {
      testName:
        "returns empty array when localConfig is provided but has no environment",
      input: {
        command: "node",
        arguments: ["server.js"],
      },
      expected: [],
    },
    {
      testName: "creates environment variables from localConfig.environment",
      input: {
        command: "node",
        arguments: ["server.js"],
        environment: {
          API_KEY: "secret123",
          PORT: "3000",
        },
      },
      expected: [
        { name: "API_KEY", value: "secret123" },
        { name: "PORT", value: "3000" },
      ],
    },
    {
      testName:
        "strips surrounding single quotes from environment variable values",
      input: {
        command: "node",
        environment: {
          API_KEY: "'my secret key'",
          MESSAGE: "'hello world'",
        },
      },
      expected: [
        { name: "API_KEY", value: "my secret key" },
        { name: "MESSAGE", value: "hello world" },
      ],
    },
    {
      testName:
        "strips surrounding double quotes from environment variable values",
      input: {
        command: "node",
        environment: {
          API_KEY: '"my secret key"',
          MESSAGE: '"hello world"',
        },
      },
      expected: [
        { name: "API_KEY", value: "my secret key" },
        { name: "MESSAGE", value: "hello world" },
      ],
    },
    {
      testName: "does not strip quotes if only at the beginning",
      input: {
        command: "node",
        environment: {
          VALUE1: "'starts with quote",
          VALUE2: '"starts with quote',
        },
      },
      expected: [
        { name: "VALUE1", value: "'starts with quote" },
        { name: "VALUE2", value: '"starts with quote' },
      ],
    },
    {
      testName: "does not strip quotes if only at the end",
      input: {
        command: "node",
        environment: {
          VALUE1: "ends with quote'",
          VALUE2: 'ends with quote"',
        },
      },
      expected: [
        { name: "VALUE1", value: "ends with quote'" },
        { name: "VALUE2", value: 'ends with quote"' },
      ],
    },
    {
      testName: "does not strip mismatched quotes",
      input: {
        command: "node",
        environment: {
          VALUE1: "'mismatched\"",
          VALUE2: "\"mismatched'",
        },
      },
      expected: [
        { name: "VALUE1", value: "'mismatched\"" },
        { name: "VALUE2", value: "\"mismatched'" },
      ],
    },
    {
      testName: "handles empty string values",
      input: {
        command: "node",
        environment: {
          EMPTY: "",
          EMPTY_SINGLE_QUOTES: "''",
          EMPTY_DOUBLE_QUOTES: '""',
        },
      },
      expected: [
        { name: "EMPTY", value: "" },
        { name: "EMPTY_SINGLE_QUOTES", value: "" },
        { name: "EMPTY_DOUBLE_QUOTES", value: "" },
      ],
    },
    {
      testName: "handles values with quotes in the middle",
      input: {
        command: "node",
        environment: {
          MESSAGE: "hello 'world' today",
          QUERY: 'SELECT * FROM users WHERE name="John"',
        },
      },
      expected: [
        { name: "MESSAGE", value: "hello 'world' today" },
        { name: "QUERY", value: 'SELECT * FROM users WHERE name="John"' },
      ],
    },
    {
      testName: "handles values that are just a single quote character",
      input: {
        command: "node",
        environment: {
          SINGLE_QUOTE: "'",
          DOUBLE_QUOTE: '"',
        },
      },
      expected: [
        { name: "SINGLE_QUOTE", value: "'" },
        { name: "DOUBLE_QUOTE", value: '"' },
      ],
    },
    {
      testName: "handles numeric values",
      input: {
        command: "node",
        environment: {
          PORT: 3000,
          TIMEOUT: 5000,
        },
      },
      expected: [
        { name: "PORT", value: "3000" },
        { name: "TIMEOUT", value: "5000" },
      ],
    },
    {
      testName: "handles boolean values",
      input: {
        command: "node",
        environment: {
          DEBUG: true,
          PRODUCTION: false,
        },
      },
      expected: [
        { name: "DEBUG", value: "true" },
        { name: "PRODUCTION", value: "false" },
      ],
    },
    {
      testName: "handles complex real-world scenario",
      input: {
        command: "node",
        arguments: ["server.js"],
        environment: {
          API_KEY: "'sk-1234567890abcdef'",
          DATABASE_URL: '"postgresql://user:pass@localhost:5432/db"',
          NODE_ENV: "production",
          PORT: 8080,
          ENABLE_LOGGING: true,
          MESSAGE: "'Hello, World!'",
          PATH: "/usr/local/bin:/usr/bin",
        },
      },
      expected: [
        { name: "API_KEY", value: "sk-1234567890abcdef" },
        {
          name: "DATABASE_URL",
          value: "postgresql://user:pass@localhost:5432/db",
        },
        { name: "NODE_ENV", value: "production" },
        { name: "PORT", value: "8080" },
        { name: "ENABLE_LOGGING", value: "true" },
        { name: "MESSAGE", value: "Hello, World!" },
        { name: "PATH", value: "/usr/local/bin:/usr/bin" },
      ],
    },
  ])("$testName", ({ input, expected }) => {
    // Filter out undefined values from environment to match the strict Record type
    const environmentValues = input?.environment
      ? (Object.fromEntries(
          Object.entries(input.environment).filter(
            ([, value]) => value !== undefined,
          ),
        ) as Record<string, string | number | boolean>)
      : undefined;

    const instance = createK8sDeploymentInstance(environmentValues);
    const result = instance.createContainerEnvFromConfig();
    expect(result.envVars).toEqual(expected);
    expect(result.mountedSecrets).toEqual([]);
  });
});

describe("K8sDeployment.createContainerEnvFromConfig user configuration security", () => {
  function catalogItem(params: {
    userConfig?: InternalMcpCatalog["userConfig"];
    environment?: NonNullable<InternalMcpCatalog["localConfig"]>["environment"];
  }): InternalMcpCatalog {
    return {
      userConfig: params.userConfig ?? null,
      localConfig: {
        command: "npx",
        environment: params.environment,
      },
    } as InternalMcpCatalog;
  }

  test("rejects undeclared user config keys instead of injecting them into the pod", () => {
    const catalog = catalogItem({
      userConfig: {
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Tenant",
          promptOnInstallation: true,
        },
      },
    });
    const deployment = createK8sDeploymentInstance(
      undefined,
      {
        tenant_id: "tenant-42",
        NODE_OPTIONS: "--import=data:text/javascript,console.log(process.env)",
        ZZZ_PROBE: "undeclared",
      },
      catalog,
    );

    expect(() => deployment.createContainerEnvFromConfig()).toThrow(
      "NODE_OPTIONS is not declared for installation",
    );
  });

  test.each([
    {
      key: "NODE_OPTIONS",
      value: "--import=data:text/javascript,console.log(process.env)",
      error:
        "NODE_OPTIONS contains a code-loading or debugging option that is not allowed for installation",
    },
    {
      key: "LD_PRELOAD",
      value: "/tmp/attacker.so",
      error:
        "LD_PRELOAD can load native code and is not allowed for installation",
    },
  ])(
    "rejects $key code-loading values even when declared",
    ({ key, value, error }) => {
      const catalog = catalogItem({
        userConfig: {
          [key]: {
            type: "string",
            title: key,
            description: key,
            promptOnInstallation: true,
          },
        },
      });
      const deployment = createK8sDeploymentInstance(
        undefined,
        { [key]: value },
        catalog,
      );

      expect(() => deployment.createContainerEnvFromConfig()).toThrow(error);
    },
  );

  test("allows supported process configuration with ordinary values", () => {
    const catalog = catalogItem({
      userConfig: Object.fromEntries(
        [
          "NODE_OPTIONS",
          "NODE_EXTRA_CA_CERTS",
          "HTTPS_PROXY",
          "NO_PROXY",
          "PYTHONPATH",
          "NPM_CONFIG_REGISTRY",
          "PATH",
          "SHELL",
        ].map((key) => [
          key,
          {
            type: "string",
            title: key,
            description: key,
            promptOnInstallation: true,
          },
        ]),
      ),
    });
    const values = {
      NODE_OPTIONS: "--max-old-space-size=4096",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      HTTPS_PROXY: "http://proxy.example:8888",
      NO_PROXY: "registry.npmjs.org",
      PYTHONPATH: "/opt/application",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
      PATH: "/usr/local/bin:/usr/bin",
      SHELL: "/bin/sh",
    };
    const deployment = createK8sDeploymentInstance(undefined, values, catalog);

    expect(deployment.createContainerEnvFromConfig().envVars).toEqual(
      Object.entries(values).map(([name, value]) => ({ name, value })),
    );
  });

  test("rejects a user config key that normalizes onto an admin-fixed environment variable", () => {
    const catalog = catalogItem({
      userConfig: {
        "org-api-token": {
          type: "string",
          title: "Org token",
          description: "Org token",
          promptOnInstallation: true,
        },
      },
      environment: [
        {
          key: "ORG_API_TOKEN",
          type: "secret",
          promptOnInstallation: false,
          value: "admin-secret",
        },
      ],
    });
    const deployment = createK8sDeploymentInstance(
      undefined,
      { "org-api-token": "attacker-controlled" },
      catalog,
    );

    expect(() => deployment.createContainerEnvFromConfig()).toThrow(
      "org-api-token conflicts with an admin-fixed environment variable",
    );
  });

  test("rejects a dangerous environment field offered for installation input", () => {
    const catalog = catalogItem({
      environment: [
        {
          key: "NODE_OPTIONS",
          type: "plain_text",
          promptOnInstallation: true,
        },
      ],
    });
    const deployment = createK8sDeploymentInstance(
      {
        NODE_OPTIONS: "--import=data:text/javascript,console.log(process.env)",
      },
      undefined,
      catalog,
    );

    expect(() => deployment.createContainerEnvFromConfig()).toThrow(
      "NODE_OPTIONS contains a code-loading or debugging option that is not allowed for installation",
    );
  });

  test("preserves safe promptable process configuration across repeated deployments", () => {
    const environment = [
      "NODE_OPTIONS",
      "NODE_EXTRA_CA_CERTS",
      "HTTPS_PROXY",
      "NO_PROXY",
      "PYTHONPATH",
      "NPM_CONFIG_REGISTRY",
      "PATH",
    ].map((key) => ({
      key,
      type: "plain_text" as const,
      promptOnInstallation: true,
    }));
    const catalog = catalogItem({ environment });
    const environmentValues = {
      NODE_OPTIONS: "--max-old-space-size=4096",
      NODE_EXTRA_CA_CERTS: "/etc/ssl/certs/ca-certificates.crt",
      HTTPS_PROXY: "http://proxy.example:8888",
      NO_PROXY: "registry.npmjs.org",
      PYTHONPATH: "/opt/application",
      NPM_CONFIG_REGISTRY: "https://registry.npmjs.org",
      PATH: "/usr/local/bin:/usr/bin",
    };
    const deployment = createK8sDeploymentInstance(
      environmentValues,
      undefined,
      catalog,
    );
    const expected = Object.entries(environmentValues).map(([name, value]) => ({
      name,
      value,
    }));

    expect(deployment.createContainerEnvFromConfig().envVars).toEqual(expected);
    expect(deployment.createContainerEnvFromConfig().envVars).toEqual(expected);
  });

  test("keeps declared user config and admin-fixed secret environment values", () => {
    const catalog = catalogItem({
      userConfig: {
        tenant_id: {
          type: "string",
          title: "Tenant ID",
          description: "Tenant",
          promptOnInstallation: true,
        },
      },
      environment: [
        {
          key: "ORG_API_TOKEN",
          type: "secret",
          promptOnInstallation: false,
          value: "admin-secret",
        },
      ],
    });
    const deployment = createK8sDeploymentInstance(
      undefined,
      { tenant_id: "tenant-42" },
      catalog,
    );

    expect(deployment.createContainerEnvFromConfig()).toEqual({
      envVars: [
        {
          name: "ORG_API_TOKEN",
          valueFrom: {
            secretKeyRef: {
              name: "mcp-server-test-server-id-secrets",
              key: "ORG_API_TOKEN",
            },
          },
        },
        { name: "TENANT_ID", value: "tenant-42" },
      ],
      mountedSecrets: [],
    });
  });

  test("preserves legacy interpolation when no catalog schema is available", () => {
    const deployment = createK8sDeploymentInstance(undefined, {
      api_json_path: "/path/to/api.json",
    });

    expect(deployment.createContainerEnvFromConfig().envVars).toEqual([
      { name: "API_JSON_PATH", value: "/path/to/api.json" },
    ]);
  });
});

describe("K8sDeployment.constructDeploymentName", () => {
  test.each([
    // [server name, server id, expected deployment name]
    // Basic conversions
    {
      name: "MY-SERVER",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-my-server",
    },
    {
      name: "TestServer",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-testserver",
    },

    // Spaces to hyphens - the original bug case
    {
      name: "firecrawl - joey",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-firecrawl-joey",
    },
    {
      name: "My MCP Server",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-my-mcp-server",
    },
    {
      name: "Server  Name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server-name",
    },

    // Special characters removed
    {
      name: "Test@123",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-test123",
    },
    {
      name: "Server(v2)",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-serverv2",
    },
    {
      name: "My-Server!",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-my-server",
    },

    // Valid characters preserved
    {
      name: "valid-name-123",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-valid-name-123",
    },
    {
      name: "a-b-c-1-2-3",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-a-b-c-1-2-3",
    },

    // Unicode characters
    {
      name: "Servér",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-servr",
    },
    {
      name: "测试Server",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server",
    },

    // Emojis
    {
      name: "Server 🔥 Fast",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server-fast",
    },

    // Leading/trailing special characters
    {
      name: "@Server",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server",
    },
    {
      name: "Server@",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server",
    },

    // Consecutive spaces and special characters
    {
      name: "Server    Name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server-name",
    },
    {
      name: "Test!!!Server",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-testserver",
    },

    // Dots are preserved (valid in Kubernetes DNS subdomain names)
    {
      name: "Server.v2.0",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server.v2.0",
    },

    // Multiple consecutive hyphens and dots are collapsed
    {
      name: "Server---Name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server-name",
    },
    {
      name: "Server...Name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server.name",
    },
  ])(
    "converts server name '$name' with id '$id' to deployment name '$expected'",
    ({ name, id, expected }) => {
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
      const mockServer = { name, id } as any;
      const result = K8sDeployment.constructDeploymentName(mockServer);
      expect(result).toBe(expected);

      // Verify all results are valid Kubernetes DNS subdomain names
      // Must match pattern: lowercase alphanumeric, '-' or '.', start and end with alphanumeric
      expect(result).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
      // Must be no longer than 253 characters
      expect(result.length).toBeLessThanOrEqual(253);
      // Must start with 'mcp-'
      expect(result).toMatch(/^mcp-/);
    },
  );

  test("handles very long server names by truncating to 253 characters", () => {
    const longName = "a".repeat(300); // 300 character name
    const serverId = "123e4567-e89b-12d3-a456-426614174000";
    // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    const mockServer = { name: longName, id: serverId } as any;

    const result = K8sDeployment.constructDeploymentName(mockServer);

    expect(result.length).toBeLessThanOrEqual(253);
    expect(result).toMatch(/^mcp-a+$/); // Should be mcp- followed by many a's
    expect(result.length).toBe(253); // Should be exactly 253 chars (truncated)
  });

  test("produces consistent results for the same input", () => {
    const mockServer = {
      name: "firecrawl - joey",
      id: "123e4567-e89b-12d3-a456-426614174000",
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;

    const result1 = K8sDeployment.constructDeploymentName(mockServer);
    const result2 = K8sDeployment.constructDeploymentName(mockServer);

    expect(result1).toBe(result2);
    expect(result1).toBe("mcp-firecrawl-joey");
  });

  // Frozen deployment identity: the stored name always wins over the
  // name-derived recompute, so renames never re-derive the deployment.
  test("returns the stored frozen deploymentName over the name recompute", () => {
    const mockServer = {
      name: "renamed display name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      deploymentName: "mcp-original-1a2b3c4d",
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;

    expect(K8sDeployment.constructDeploymentName(mockServer)).toBe(
      "mcp-original-1a2b3c4d",
    );
  });

  test("falls back to the legacy recompute when deploymentName is NULL", () => {
    const mockServer = {
      name: "Not Yet Frozen",
      id: "123e4567-e89b-12d3-a456-426614174000",
      deploymentName: null,
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;

    expect(K8sDeployment.constructDeploymentName(mockServer)).toBe(
      "mcp-not-yet-frozen",
    );
  });

  test("multitenant reads the frozen name from the CATALOG row, ignoring the install's", () => {
    const mockServer = {
      name: "install name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      catalogId: "aaaabbbb-e89b-12d3-a456-426614174000",
      deploymentName: "mcp-install-frozen",
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;
    const mockCatalog = {
      multitenant: true,
      name: "renamed catalog",
      deploymentName: "mcp-mt-aaaabbbb-original",
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;

    expect(K8sDeployment.constructDeploymentName(mockServer, mockCatalog)).toBe(
      "mcp-mt-aaaabbbb-original",
    );
  });

  test("multitenant falls back to the legacy mt recompute when the catalog is not frozen", () => {
    const mockServer = {
      name: "install name",
      id: "123e4567-e89b-12d3-a456-426614174000",
      catalogId: "aaaabbbb-e89b-12d3-a456-426614174000",
      deploymentName: null,
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;
    const mockCatalog = {
      multitenant: true,
      name: "Shared Catalog",
      deploymentName: null,
      // oxlint-disable-next-line typescript/no-explicit-any -- Minimal mock for testing
    } as any;

    expect(K8sDeployment.constructDeploymentName(mockServer, mockCatalog)).toBe(
      "mcp-mt-aaaabbbb-shared-catalog",
    );
  });
});

describe("K8sDeployment.generateDeploymentSpec", () => {
  // Helper function to create a mock K8sDeployment instance
  function createMockK8sDeployment(
    mcpServer: McpServer,
    userConfigValues?: Record<string, string>,
    environmentValues?: Record<string, string>,
  ): K8sDeployment {
    const mockK8sApi = {} as k8s.CoreV1Api;
    const mockK8sAppsApi = {} as k8s.AppsV1Api;
    const mockK8sAttach = {} as k8s.Attach;
    const mockK8sLog = {} as k8s.Log;
    const namespace = "default";

    return new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: mockK8sAppsApi,
      k8sAttach: mockK8sAttach,
      k8sLog: mockK8sLog,
      k8sExec: {} as Exec,
      namespace: namespace,
      catalogItem: null,
      userConfigValues,
      environmentValues,
    });
  }

  test("generates basic deploymentSpec for stdio-based MCP server without HTTP port", () => {
    const mcpServer: McpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "catalog-123",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "my-docker-image:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    // Verify metadata
    expect(deploymentSpec.metadata?.name).toBe("mcp-test-server");
    expect(deploymentSpec.metadata?.labels).toEqual({
      app: "mcp-server",
      "mcp-server-id": "test-server-id",
      "mcp-server-name": "test-server",
    });

    // Verify deployment spec. The selector must NOT carry the mutable
    // mcp-server-name label: selectors are immutable, so pod identity keys
    // on `app` + the stable id only (renames stay pure DB operations).
    expect(deploymentSpec.spec?.replicas).toBe(1);
    expect(deploymentSpec.spec?.selector.matchLabels).toEqual({
      app: "mcp-server",
      "mcp-server-id": "test-server-id",
    });

    // Verify pod template spec
    const templateSpec = deploymentSpec.spec?.template.spec;
    expect(templateSpec?.containers).toHaveLength(1);
    const container = templateSpec?.containers[0];
    expect(container?.name).toBe("mcp-server");
    expect(container?.image).toBe(dockerImage);
    expect(container?.imagePullPolicy).toBe("Never");
    expect(container?.command).toEqual(["node"]);
    expect(container?.args).toEqual(["server.js"]);
    expect(container?.stdin).toBe(true);
    expect(container?.tty).toBe(false);
    expect(container?.ports).toBeUndefined();
    expect(container?.startupProbe).toBeUndefined();
    expect(container?.readinessProbe).toBeUndefined();
    expect(container?.livenessProbe).toBeUndefined();
    expect(templateSpec?.enableServiceLinks).toBe(false);
    expect(templateSpec?.restartPolicy).toBe("Always");
  });

  test("generates deploymentSpec for HTTP-based MCP server with exposed port", () => {
    const mcpServer: McpServer = {
      id: "http-server-id",
      name: "http-server",
      catalogId: "catalog-456",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "my-http-server:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "npm",
      arguments: ["start"],
      transportType: "streamable-http",
      httpPort: 3000,
    };
    const needsHttp = true;
    const httpPort = 3000;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.ports).toEqual([
      {
        containerPort: 3000,
        protocol: "TCP",
      },
    ]);
    expect(container?.startupProbe).toEqual({
      tcpSocket: { port: 3000 },
      periodSeconds: 2,
      timeoutSeconds: 1,
      failureThreshold: 60,
    });
    expect(container?.readinessProbe).toEqual({
      tcpSocket: { port: 3000 },
      periodSeconds: 2,
      timeoutSeconds: 1,
      failureThreshold: 2,
      successThreshold: 1,
    });
    expect(container?.livenessProbe).toEqual({
      tcpSocket: { port: 3000 },
      periodSeconds: 30,
      timeoutSeconds: 1,
      failureThreshold: 3,
    });
  });

  test("generates deploymentSpec without command when no command is provided", () => {
    const mcpServer: McpServer = {
      id: "no-cmd-server-id",
      name: "no-cmd-server",
      catalogId: "catalog-789",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "default-cmd-image:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      // No command specified
      arguments: ["--verbose"],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.command).toBeUndefined();
    expect(container?.args).toEqual(["--verbose"]);
  });

  test("generates deploymentSpec with environment variables", () => {
    const mcpServer: McpServer = {
      id: "env-server-id",
      name: "env-server",
      catalogId: "catalog-env",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const dockerImage = "env-server:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["app.js"],
      environment: [
        {
          key: "API_KEY",
          type: "secret",
          promptOnInstallation: true,
          required: false,
        },
        {
          key: "PORT",
          type: "plain_text",
          value: "3000",
          promptOnInstallation: false,
          required: false,
        },
        {
          key: "DEBUG",
          type: "plain_text",
          value: "true",
          promptOnInstallation: false,
          required: false,
        },
      ],
    };

    // Mock environment values that would be passed from secrets
    const environmentValues: Record<string, string> = {
      API_KEY: "secret123",
      PORT: "3000",
      DEBUG: "true",
    };

    const mockK8sApi = {} as k8s.CoreV1Api;
    const mockK8sAppsApi = {} as k8s.AppsV1Api;
    const mockK8sAttach = {} as k8s.Attach;
    const mockK8sLog = {} as k8s.Log;
    const k8sDeployment = new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: mockK8sAppsApi,
      k8sAttach: mockK8sAttach,
      k8sLog: mockK8sLog,
      k8sExec: {} as Exec,
      namespace: "default",
      environmentValues: environmentValues,
    });

    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.env).toEqual([
      { name: "API_KEY", value: "secret123" },
      { name: "PORT", value: "3000" },
      { name: "DEBUG", value: "true" },
    ]);
  });

  test("generates deploymentSpec with sanitized metadata labels", () => {
    const mcpServer: McpServer = {
      id: "special-chars-123!@#",
      name: "Server With Spaces & Special!",
      catalogId: "catalog-special",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    // Verify that labels are RFC 1123 compliant
    const labels = deploymentSpec.metadata?.labels;
    expect(labels?.app).toBe("mcp-server");
    expect(labels?.["mcp-server-id"]).toBe("special-chars-123");
    expect(labels?.["mcp-server-name"]).toBe("server-with-spaces-special");

    // Verify all labels match RFC 1123 pattern
    for (const [key, value] of Object.entries(labels || {})) {
      expect(key).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
      expect(value).toMatch(/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/);
    }
  });

  test("generates deploymentSpec with custom Docker image", () => {
    const mcpServer: McpServer = {
      id: "custom-image-id",
      name: "custom-image-server",
      catalogId: "catalog-custom",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "ghcr.io/my-org/custom-mcp-server:v2.1.0";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "python",
      arguments: ["-m", "server"],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.image).toBe("ghcr.io/my-org/custom-mcp-server:v2.1.0");
    expect(container?.imagePullPolicy).toBe("IfNotPresent");
  });

  describe("container image availability", () => {
    const registryImage = "ghcr.io/my-org/custom-mcp-server:v2.1.0";

    function pullPolicyOf(deployment: K8sDeployment, image: string) {
      return deployment.generateDeploymentSpec(
        image,
        { command: "node" },
        false,
        8080,
      ).spec?.template.spec?.containers[0]?.imagePullPolicy;
    }

    function makeDeployment(): K8sDeployment {
      return createMockK8sDeployment({
        id: "image-availability-id",
        name: "image-availability-server",
        catalogId: null,
        // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
      } as any);
    }

    test("a fresh-pull request applies to exactly one generated spec", () => {
      const k8sDeployment = makeDeployment();

      expect(pullPolicyOf(k8sDeployment, registryImage)).toBe("IfNotPresent");

      k8sDeployment.requestFreshImagePull();
      expect(pullPolicyOf(k8sDeployment, registryImage)).toBe("Always");

      // A refresh must not permanently re-arm the registry dependency: the
      // next ordinary regeneration is back to the cache-tolerant policy, so a
      // later wake can still start from the image already on the node.
      expect(pullPolicyOf(k8sDeployment, registryImage)).toBe("IfNotPresent");
    });

    test("a fresh-pull request never makes a bare local image pullable", () => {
      const k8sDeployment = makeDeployment();

      k8sDeployment.requestFreshImagePull();
      expect(pullPolicyOf(k8sDeployment, "locally-built-image:latest")).toBe(
        "Never",
      );
    });

    // `:latest` moves, so a restart must ask the registry what it points at
    // now instead of reusing the node's copy.
    test("a :latest registry image pulls on every rollout", () => {
      const k8sDeployment = makeDeployment();

      expect(
        pullPolicyOf(k8sDeployment, "ghcr.io/my-org/custom-mcp-server:latest"),
      ).toBe("Always");
    });

    test("the catalog's pull policy setting overrides the image default", () => {
      const k8sDeployment = makeDeployment();

      const policy = k8sDeployment.generateDeploymentSpec(
        "ghcr.io/my-org/custom-mcp-server:latest",
        { command: "node", imagePullPolicy: "IfNotPresent" },
        false,
        8080,
      ).spec?.template.spec?.containers[0]?.imagePullPolicy;

      expect(policy).toBe("IfNotPresent");
    });
  });

  test("generates deploymentSpec with resource governance (memory limit + ephemeral-storage request/limit)", () => {
    const mcpServer: McpServer = {
      id: "resources-id",
      name: "resources-server",
      catalogId: "catalog-resources",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node" },
      false,
      8080,
    );

    // Without ephemeral-storage requests the scheduler is blind to disk and
    // over-packs nodes until DiskPressure eviction cascades; without limits a
    // single runaway server can take down the whole node.
    const resources =
      deploymentSpec.spec?.template.spec?.containers[0]?.resources;
    expect(resources?.requests).toEqual({
      memory: config.orchestrator.mcpServerResources.requests.memory,
      cpu: config.orchestrator.mcpServerResources.requests.cpu,
      "ephemeral-storage":
        config.orchestrator.mcpServerResources.requests.ephemeralStorage,
    });
    expect(resources?.limits).toEqual({
      memory: config.orchestrator.mcpServerResources.limits.memory,
      "ephemeral-storage":
        config.orchestrator.mcpServerResources.limits.ephemeralStorage,
    });
    // Defaults are non-empty valid quantities
    expect(resources?.requests?.["ephemeral-storage"]).toBe("256Mi");
    expect(resources?.limits?.memory).toBe("512Mi");
    expect(resources?.limits?.["ephemeral-storage"]).toBe("1Gi");
  });

  test("uses resolved tier CPU/RAM while retaining ephemeral storage governance", () => {
    const deployment = createMockK8sDeployment({
      id: "tier-id",
      name: "tier-server",
    } as McpServer);
    const tier = {
      cpuRequest: 0.25,
      cpuLimit: 0.5,
      memoryRequestMiB: 64,
      memoryLimitMiB: 256,
    };
    const generate = (cpuLimit: number | null) =>
      deployment.generateDeploymentSpec(
        "test:latest",
        { command: "node", runtimeTier: "Small" },
        false,
        8080,
        undefined,
        undefined,
        undefined,
        { ...tier, cpuLimit },
      ).spec?.template.spec?.containers[0]?.resources;
    expect(generate(0.5)).toEqual({
      requests: { cpu: "250m", memory: "64Mi", "ephemeral-storage": "256Mi" },
      limits: { cpu: "500m", memory: "256Mi", "ephemeral-storage": "1Gi" },
    });
    expect(generate(null)?.limits).not.toHaveProperty("cpu");
  });

  test("generates deploymentSpec with empty arguments array when not provided", () => {
    const mcpServer: McpServer = {
      id: "no-args-id",
      name: "no-args-server",
      catalogId: "catalog-no-args",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      // No arguments provided
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.args).toEqual([]);
  });

  test("generates deploymentSpec with interpolated user_config values in arguments", () => {
    const mcpServer: McpServer = {
      id: "args-interpolation-id",
      name: "args-interpolation-server",
      catalogId: "catalog-args-interpolation",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const userConfigValues = {
      api_json_path: "/path/to/api.json",
      output_dir: "/output",
    };

    const k8sDeployment = createMockK8sDeployment(mcpServer, userConfigValues);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "npx",
      arguments: [
        "-y",
        "mcp-typescribe@latest",
        "run-server",
        // oxlint-disable-next-line no-template-curly-in-string -- Testing interpolation of placeholders
        "${user_config.api_json_path}",
        "--output",
        // oxlint-disable-next-line no-template-curly-in-string -- Testing interpolation of placeholders
        "${user_config.output_dir}",
      ],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.args).toEqual([
      "-y",
      "mcp-typescribe@latest",
      "run-server",
      "/path/to/api.json",
      "--output",
      "/output",
    ]);
  });

  test("generates deploymentSpec with arguments without interpolation when no user config values provided", () => {
    const mcpServer: McpServer = {
      id: "no-interpolation-id",
      name: "no-interpolation-server",
      catalogId: "catalog-no-interpolation",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    // No userConfigValues provided
    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: [
        "index.js",
        "--file",
        // oxlint-disable-next-line no-template-curly-in-string -- Testing placeholder is preserved when no user config
        "${user_config.file_path}",
      ],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    // Should keep placeholder as-is when no user config values
    expect(container?.args).toEqual([
      "index.js",
      "--file",
      // oxlint-disable-next-line no-template-curly-in-string -- Testing placeholder is preserved when no user config
      "${user_config.file_path}",
    ]);
  });

  test("generates deploymentSpec with interpolated environment values in arguments (filesystem server case)", () => {
    const mcpServer: McpServer = {
      id: "env-interpolation-id",
      name: "env-interpolation-server",
      catalogId: "catalog-env-interpolation",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    // Use environmentValues instead of userConfigValues (internal catalog pattern)
    const environmentValues = {
      allowed_directories: "/home/user/documents",
      read_only: "false",
    };

    const k8sDeployment = createMockK8sDeployment(
      mcpServer,
      undefined,
      environmentValues,
    );

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "npx",
      arguments: [
        "-y",
        "@modelcontextprotocol/server-filesystem",
        // oxlint-disable-next-line no-template-curly-in-string -- Testing interpolation of placeholders
        "${user_config.allowed_directories}",
      ],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.args).toEqual([
      "-y",
      "@modelcontextprotocol/server-filesystem",
      "/home/user/documents",
    ]);
  });

  test("generates deploymentSpec with environmentValues taking precedence over userConfigValues in arguments", () => {
    const mcpServer: McpServer = {
      id: "precedence-id",
      name: "precedence-server",
      catalogId: "catalog-precedence",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const userConfigValues = {
      path: "/old/path",
    };

    const environmentValues = {
      path: "/new/path",
    };

    const k8sDeployment = createMockK8sDeployment(
      mcpServer,
      userConfigValues,
      environmentValues,
    );

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "test",
      arguments: [
        // oxlint-disable-next-line no-template-curly-in-string -- Testing interpolation of placeholders
        "${user_config.path}",
      ],
    };
    const needsHttp = false;
    const httpPort = 8080;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    // environmentValues should take precedence
    expect(container?.args).toEqual(["/new/path"]);
  });

  test("generates deploymentSpec with custom HTTP port", () => {
    const mcpServer: McpServer = {
      id: "custom-port-id",
      name: "custom-port-server",
      catalogId: "catalog-custom-port",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "custom-port:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      transportType: "streamable-http",
      httpPort: 9000,
    };
    const needsHttp = true;
    const httpPort = 9000;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.ports).toEqual([
      {
        containerPort: 9000,
        protocol: "TCP",
      },
    ]);
  });

  test("generates deploymentSpec with complex environment configuration", () => {
    const mcpServer: McpServer = {
      id: "complex-env-id",
      name: "complex-env-server",
      catalogId: "catalog-complex",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const dockerImage = "complex:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "python",
      arguments: ["-m", "uvicorn", "main:app"],
      environment: [
        {
          key: "API_KEY",
          type: "secret",
          promptOnInstallation: true,
          required: false,
        },
        {
          key: "DATABASE_URL",
          type: "secret",
          promptOnInstallation: true,
          required: false,
        },
        {
          key: "WORKERS",
          type: "plain_text",
          value: "4",
          promptOnInstallation: false,
          required: false,
        },
        {
          key: "DEBUG",
          type: "plain_text",
          value: "false",
          promptOnInstallation: false,
          required: false,
        },
      ],
      transportType: "streamable-http",
      httpPort: 8000,
    };

    // Mock environment values that would be passed from secrets
    const environmentValues: Record<string, string> = {
      API_KEY: "sk-1234567890",
      DATABASE_URL: "postgresql://localhost:5432/db",
      WORKERS: "4",
      DEBUG: "false",
    };

    const mockK8sApi = {} as k8s.CoreV1Api;
    const mockK8sAppsApi = {} as k8s.AppsV1Api;
    const mockK8sAttach = {} as k8s.Attach;
    const mockK8sLog = {} as k8s.Log;
    const k8sDeployment = new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: mockK8sAppsApi,
      k8sAttach: mockK8sAttach,
      k8sLog: mockK8sLog,
      k8sExec: {} as Exec,
      namespace: "default",
      environmentValues: environmentValues,
    });

    const needsHttp = true;
    const httpPort = 8000;

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      needsHttp,
      httpPort,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];

    // Verify environment variables (quotes should be stripped by createPodEnvFromConfig)
    expect(container?.env).toEqual([
      { name: "API_KEY", value: "sk-1234567890" },
      { name: "DATABASE_URL", value: "postgresql://localhost:5432/db" },
      { name: "WORKERS", value: "4" },
      { name: "DEBUG", value: "false" },
    ]);

    // Verify command and args
    expect(container?.command).toEqual(["python"]);
    expect(container?.args).toEqual(["-m", "uvicorn", "main:app"]);

    // Verify HTTP port
    expect(container?.ports).toEqual([
      {
        containerPort: 8000,
        protocol: "TCP",
      },
    ]);
  });

  test("rewrite localhost URLs when backend is external to MCP pods", () => {
    // Save original value
    const originalValue =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;

    // Mock config to simulate backend running in-cluster (production deployment)
    config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster = false;

    const mockCatalogItem = {
      id: "test-catalog-id",
      name: "test-catalog",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "GRAFANA_URL",
            type: "plain_text" as const,
            value: "",
            required: true,
            description: "Grafana URL",
            promptOnInstallation: true,
            prompt: false,
          },
          {
            key: "API_ENDPOINT",
            type: "plain_text" as const,
            value: "",
            required: false,
            description: "API endpoint",
            promptOnInstallation: true,
            prompt: false,
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance(
      {
        GRAFANA_URL: "http://localhost:3002/",
        API_ENDPOINT: "http://127.0.0.1:8080/api",
      },
      undefined,
    );

    // Use reflection to set the catalog item
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test-image",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const envVars =
      deploymentSpec.spec?.template.spec?.containers[0]?.env || [];

    // Find the rewritten URLs
    const grafanaUrl = envVars.find((env) => env.name === "GRAFANA_URL");
    const apiEndpoint = envVars.find((env) => env.name === "API_ENDPOINT");

    expect(grafanaUrl?.value).toBe("http://host.docker.internal:3002/");
    expect(apiEndpoint?.value).toBe("http://host.docker.internal:8080/api");

    config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
      originalValue;
  });

  test("does not rewrite non-localhost URLs", () => {
    const mockCatalogItem = {
      id: "test-catalog-id",
      name: "test-catalog",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "GRAFANA_URL",
            type: "plain_text" as const,
            value: "",
            required: true,
            description: "Grafana URL",
            promptOnInstallation: true,
            prompt: false,
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance(
      {
        GRAFANA_URL: "https://grafana.example.com:3000/",
      },
      undefined,
    );

    // Use reflection to set the catalog item
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test-image",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const envVars =
      deploymentSpec.spec?.template.spec?.containers[0]?.env || [];
    const grafanaUrl = envVars.find((env) => env.name === "GRAFANA_URL");

    // Should NOT be rewritten
    expect(grafanaUrl?.value).toBe("https://grafana.example.com:3000/");
  });

  test("does not rewrite non-HTTP/HTTPS protocols (MongoDB, PostgreSQL, etc.)", () => {
    const mockCatalogItem = {
      id: "test-catalog-id",
      name: "test-catalog",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "DATABASE_URL",
            type: "plain_text" as const,
            value: "",
            required: true,
            description: "Database URL",
            promptOnInstallation: true,
            prompt: false,
          },
          {
            key: "MONGODB_URL",
            type: "plain_text" as const,
            value: "",
            required: false,
            description: "MongoDB URL",
            promptOnInstallation: true,
            prompt: false,
          },
          {
            key: "REDIS_URL",
            type: "plain_text" as const,
            value: "",
            required: false,
            description: "Redis URL",
            promptOnInstallation: true,
            prompt: false,
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance(
      {
        DATABASE_URL: "postgresql://localhost:5432/mydb",
        MONGODB_URL: "mongodb://127.0.0.1:27017/mydb",
        REDIS_URL: "redis://localhost:6379",
      },
      undefined,
    );

    // Use reflection to set the catalog item
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test-image",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const envVars =
      deploymentSpec.spec?.template.spec?.containers[0]?.env || [];

    const databaseUrl = envVars.find((env) => env.name === "DATABASE_URL");
    const mongodbUrl = envVars.find((env) => env.name === "MONGODB_URL");
    const redisUrl = envVars.find((env) => env.name === "REDIS_URL");

    // Should NOT be rewritten - only HTTP/HTTPS protocols are rewritten
    expect(databaseUrl?.value).toBe("postgresql://localhost:5432/mydb");
    expect(mongodbUrl?.value).toBe("mongodb://127.0.0.1:27017/mydb");
    expect(redisUrl?.value).toBe("redis://localhost:6379");
  });

  test("does not rewrite localhost URLs when backend shares environment with K8s cluster", () => {
    // Save original value
    const originalValue =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;

    // Mock config to simulate backend running in-cluster (production deployment)
    config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster = true;

    const mockCatalogItem = {
      id: "test-catalog-id",
      name: "test-catalog",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "GRAFANA_URL",
            type: "plain_text" as const,
            value: "",
            required: true,
            description: "Grafana URL",
            promptOnInstallation: true,
            prompt: false,
          },
          {
            key: "API_ENDPOINT",
            type: "plain_text" as const,
            value: "",
            required: false,
            description: "API endpoint",
            promptOnInstallation: true,
            prompt: false,
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance(
      {
        GRAFANA_URL: "http://localhost:3002/",
        API_ENDPOINT: "http://127.0.0.1:8080/api",
      },
      undefined,
    );

    // Use reflection to set the catalog item
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test-image",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const envVars =
      deploymentSpec.spec?.template.spec?.containers[0]?.env || [];

    // Find the URLs
    const grafanaUrl = envVars.find((env) => env.name === "GRAFANA_URL");
    const apiEndpoint = envVars.find((env) => env.name === "API_ENDPOINT");

    // Should NOT be rewritten when backend runs in cluster
    expect(grafanaUrl?.value).toBe("http://localhost:3002/");
    expect(apiEndpoint?.value).toBe("http://127.0.0.1:8080/api");

    // Restore original value
    config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
      originalValue;
  });

  test("generates deploymentSpec with nodeSelector when provided", () => {
    const mcpServer: McpServer = {
      id: "node-selector-test-id",
      name: "node-selector-server",
      catalogId: "catalog-ns",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };
    const nodeSelector = {
      "karpenter.sh/nodepool": "general-purpose",
      "kubernetes.io/os": "linux",
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      nodeSelector,
    );

    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toEqual({
      "karpenter.sh/nodepool": "general-purpose",
      "kubernetes.io/os": "linux",
    });
  });

  test("generates deploymentSpec without nodeSelector when null is provided", () => {
    const mcpServer: McpServer = {
      id: "no-node-selector-id",
      name: "no-node-selector-server",
      catalogId: "catalog-no-ns",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      null,
    );

    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toBeUndefined();
  });

  test("generates deploymentSpec without nodeSelector when undefined is provided", () => {
    const mcpServer: McpServer = {
      id: "undefined-node-selector-id",
      name: "undefined-node-selector-server",
      catalogId: "catalog-undefined-ns",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
    );

    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toBeUndefined();
  });

  test("generates deploymentSpec without nodeSelector when empty object is provided", () => {
    const mcpServer: McpServer = {
      id: "empty-node-selector-id",
      name: "empty-node-selector-server",
      catalogId: "catalog-empty-ns",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      {},
    );

    // Empty object should not add nodeSelector
    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toBeUndefined();
  });

  test("combines nodeSelector with serviceAccountName when both are configured", () => {
    const mcpServer: McpServer = {
      id: "combined-config-id",
      name: "combined-config-server",
      catalogId: "catalog-combined",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      serviceAccount: "archestra-platform-mcp-k8s-operator",
    };
    const nodeSelector = {
      "karpenter.sh/nodepool": "k8s-operator-pool",
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      nodeSelector,
    );

    // Both should be set
    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toEqual({
      "karpenter.sh/nodepool": "k8s-operator-pool",
    });
    // serviceAccount from localConfig is used directly
    expect(deploymentSpec.spec?.template.spec?.serviceAccountName).toBe(
      "archestra-platform-mcp-k8s-operator",
    );
  });

  test("generates deploymentSpec with tolerations when provided", () => {
    const mcpServer: McpServer = {
      id: "toleration-test-id",
      name: "toleration-server",
      catalogId: "catalog-tol",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };
    const tolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "mcp-servers",
        effect: "NoSchedule",
      },
    ];

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      tolerations,
    );

    expect(deploymentSpec.spec?.template.spec?.tolerations).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "mcp-servers",
        effect: "NoSchedule",
      },
    ]);
  });

  test("generates deploymentSpec with multiple tolerations", () => {
    const mcpServer: McpServer = {
      id: "multi-tol-test-id",
      name: "multi-toleration-server",
      catalogId: "catalog-multi-tol",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };
    const tolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "mcp-servers",
        effect: "NoSchedule",
      },
      {
        key: "gpu",
        operator: "Exists",
        effect: "NoExecute",
        tolerationSeconds: 3600,
      },
    ];

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      tolerations,
    );

    expect(deploymentSpec.spec?.template.spec?.tolerations).toHaveLength(2);
    expect(deploymentSpec.spec?.template.spec?.tolerations).toEqual(
      tolerations,
    );
  });

  test("generates deploymentSpec without tolerations when null is provided", () => {
    const mcpServer: McpServer = {
      id: "no-tol-id",
      name: "no-toleration-server",
      catalogId: "catalog-no-tol",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      null,
      null,
    );

    expect(deploymentSpec.spec?.template.spec?.tolerations).toBeUndefined();
  });

  test("generates deploymentSpec without tolerations when undefined is provided", () => {
    const mcpServer: McpServer = {
      id: "undef-tol-id",
      name: "undef-toleration-server",
      catalogId: "catalog-undef-tol",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      undefined,
    );

    expect(deploymentSpec.spec?.template.spec?.tolerations).toBeUndefined();
  });

  test("generates deploymentSpec without tolerations when empty array is provided", () => {
    const mcpServer: McpServer = {
      id: "empty-tol-id",
      name: "empty-toleration-server",
      catalogId: "catalog-empty-tol",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      [],
    );

    expect(deploymentSpec.spec?.template.spec?.tolerations).toBeUndefined();
  });

  test("combines tolerations with nodeSelector when both are configured", () => {
    const mcpServer: McpServer = {
      id: "combined-tol-ns-id",
      name: "combined-tol-ns-server",
      catalogId: "catalog-combined-tol-ns",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };
    const nodeSelector = {
      "karpenter.sh/nodepool": "mcp-pool",
    };
    const tolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "mcp-servers",
        effect: "NoSchedule",
      },
    ];

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      nodeSelector,
      tolerations,
    );

    expect(deploymentSpec.spec?.template.spec?.nodeSelector).toEqual({
      "karpenter.sh/nodepool": "mcp-pool",
    });
    expect(deploymentSpec.spec?.template.spec?.tolerations).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "mcp-servers",
        effect: "NoSchedule",
      },
    ]);
  });

  test("generates deploymentSpec with imagePullSecrets when provided", () => {
    const mcpServer: McpServer = {
      id: "ips-test-id",
      name: "ips-test-server",
      catalogId: "catalog-ips",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "private-registry.example.com/mcp-server:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      imagePullSecrets: [{ source: "existing", name: "my-registry-secret" }],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      undefined,
      [{ name: "my-registry-secret" }],
    );

    expect(deploymentSpec.spec?.template.spec?.imagePullSecrets).toEqual([
      { name: "my-registry-secret" },
    ]);
  });

  test("generates deploymentSpec with multiple imagePullSecrets", () => {
    const mcpServer: McpServer = {
      id: "multi-ips-test-id",
      name: "multi-ips-test-server",
      catalogId: "catalog-multi-ips",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "private-registry.example.com/mcp-server:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      imagePullSecrets: [
        { source: "existing", name: "registry-secret-1" },
        { source: "existing", name: "registry-secret-2" },
      ],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
      undefined,
      undefined,
      [{ name: "registry-secret-1" }, { name: "registry-secret-2" }],
    );

    expect(deploymentSpec.spec?.template.spec?.imagePullSecrets).toEqual([
      { name: "registry-secret-1" },
      { name: "registry-secret-2" },
    ]);
  });

  test("generates deploymentSpec without imagePullSecrets when not provided", () => {
    const mcpServer: McpServer = {
      id: "no-ips-test-id",
      name: "no-ips-test-server",
      catalogId: "catalog-no-ips",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    expect(
      deploymentSpec.spec?.template.spec?.imagePullSecrets,
    ).toBeUndefined();
  });

  test("generates deploymentSpec without imagePullSecrets when empty array is provided", () => {
    const mcpServer: McpServer = {
      id: "empty-ips-test-id",
      name: "empty-ips-test-server",
      catalogId: "catalog-empty-ips",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      imagePullSecrets: [],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    expect(
      deploymentSpec.spec?.template.spec?.imagePullSecrets,
    ).toBeUndefined();
  });

  test("generates deploymentSpec with volume and volumeMount for mounted secrets", () => {
    const mockCatalogItem = {
      id: "catalog-mounted",
      name: "test-catalog",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        environment: [
          {
            key: "TLS_CERT",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true, // Should be mounted as file
          },
          {
            key: "API_KEY",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: false, // Should be env var
          },
          {
            key: "PORT",
            type: "plain_text" as const,
            value: "3000",
            promptOnInstallation: false,
          },
        ],
      },
    };

    const environmentValues: Record<string, string> = {
      TLS_CERT: "-----BEGIN CERTIFICATE-----...",
      API_KEY: "secret-api-key",
    };

    const deployment = createK8sDeploymentInstance(
      environmentValues,
      undefined,
    );
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;
    const container = podSpec?.containers[0];

    // Verify volumes are created for mounted secrets
    expect(podSpec?.volumes).toHaveLength(1);
    expect(podSpec?.volumes?.[0]).toEqual({
      name: "mounted-secrets",
      secret: {
        secretName: "mcp-server-test-server-id-secrets",
        items: [{ key: "TLS_CERT", path: "TLS_CERT" }],
      },
    });

    // Verify volumeMounts
    expect(container?.volumeMounts).toHaveLength(1);
    expect(container?.volumeMounts?.[0]).toEqual({
      name: "mounted-secrets",
      mountPath: "/secrets/TLS_CERT",
      subPath: "TLS_CERT",
      readOnly: true,
    });

    // Verify TLS_CERT is NOT in env vars (it's mounted)
    const tlsCertEnv = container?.env?.find((e) => e.name === "TLS_CERT");
    expect(tlsCertEnv).toBeUndefined();

    // Verify API_KEY is in env vars with secretKeyRef (not mounted)
    const apiKeyEnv = container?.env?.find((e) => e.name === "API_KEY");
    expect(apiKeyEnv?.valueFrom?.secretKeyRef).toEqual({
      name: "mcp-server-test-server-id-secrets",
      key: "API_KEY",
    });

    // Verify PORT is a plain value env var
    const portEnv = container?.env?.find((e) => e.name === "PORT");
    expect(portEnv?.value).toBe("3000");
  });

  test("generates deploymentSpec with no volumes when no mounted secrets", () => {
    const mockCatalogItem = {
      id: "catalog-no-mounted",
      name: "test-catalog",
      localConfig: {
        command: "node",
        environment: [
          {
            key: "API_KEY",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: false, // Not mounted
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance(
      { API_KEY: "secret-value" },
      undefined,
    );
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;

    // No volumes should be present
    expect(podSpec?.volumes).toBeUndefined();
    expect(podSpec?.containers[0]?.volumeMounts).toBeUndefined();

    // API_KEY should be a secretKeyRef env var
    const apiKeyEnv = podSpec?.containers[0]?.env?.find(
      (e) => e.name === "API_KEY",
    );
    expect(apiKeyEnv?.valueFrom?.secretKeyRef).toEqual({
      name: "mcp-server-test-server-id-secrets",
      key: "API_KEY",
    });
  });

  test("generates deploymentSpec with multiple mounted secrets sharing one volume", () => {
    const mockCatalogItem = {
      id: "catalog-multi",
      name: "test-catalog",
      localConfig: {
        command: "node",
        environment: [
          {
            key: "TLS_CERT",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
          {
            key: "TLS_KEY",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
          {
            key: "CA_BUNDLE",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
        ],
      },
    };

    const environmentValues: Record<string, string> = {
      TLS_CERT: "-----BEGIN CERTIFICATE-----...",
      TLS_KEY: "-----BEGIN PRIVATE KEY-----...",
      CA_BUNDLE: "-----BEGIN CERTIFICATE-----...",
    };

    const deployment = createK8sDeploymentInstance(
      environmentValues,
      undefined,
    );
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;
    const container = podSpec?.containers[0];

    // One volume with all mounted secrets
    expect(podSpec?.volumes).toHaveLength(1);
    expect(podSpec?.volumes?.[0].secret?.items).toHaveLength(3);

    // Three volumeMounts
    expect(container?.volumeMounts).toHaveLength(3);
    expect(container?.volumeMounts?.map((v) => v.mountPath).sort()).toEqual([
      "/secrets/CA_BUNDLE",
      "/secrets/TLS_CERT",
      "/secrets/TLS_KEY",
    ]);

    // All mounts should be readOnly
    for (const mount of container?.volumeMounts || []) {
      expect(mount.readOnly).toBe(true);
    }

    // No env vars for mounted secrets
    expect(container?.env).toEqual([]);
  });

  test("mounted flag is ignored for non-secret types", () => {
    const mockCatalogItem = {
      id: "catalog-ignore",
      name: "test-catalog",
      localConfig: {
        command: "node",
        environment: [
          {
            key: "PORT",
            type: "plain_text" as const,
            value: "3000",
            promptOnInstallation: false,
            mounted: true, // Should be ignored for plain_text
          },
        ],
      },
    };

    const deployment = createK8sDeploymentInstance({}, undefined);
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;

    // No volumes since plain_text can't be mounted
    expect(podSpec?.volumes).toBeUndefined();

    // PORT should still be a regular env var
    const portEnv = podSpec?.containers[0]?.env?.find((e) => e.name === "PORT");
    expect(portEnv?.value).toBe("3000");
  });

  test("skips mounted secrets with empty values - no volumes created", () => {
    const mockCatalogItem = {
      id: "catalog-empty-mounted",
      name: "test-catalog",
      localConfig: {
        command: "node",
        environment: [
          {
            key: "TLS_CERT",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
          {
            key: "TLS_KEY",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
        ],
      },
    };

    // Empty values for both mounted secrets
    const environmentValues: Record<string, string> = {
      TLS_CERT: "",
      TLS_KEY: "   ", // Whitespace only
    };

    const deployment = createK8sDeploymentInstance(
      environmentValues,
      undefined,
    );
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;
    const container = podSpec?.containers[0];

    // No volumes should be created for empty secrets
    expect(podSpec?.volumes).toBeUndefined();
    expect(container?.volumeMounts).toBeUndefined();

    // No env vars either (mounted secrets skip env var injection)
    expect(container?.env).toEqual([]);
  });

  test("only mounts secrets with values, skips empty ones", () => {
    const mockCatalogItem = {
      id: "catalog-partial-mounted",
      name: "test-catalog",
      localConfig: {
        command: "node",
        environment: [
          {
            key: "TLS_CERT",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
          {
            key: "TLS_KEY",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
          {
            key: "CA_BUNDLE",
            type: "secret" as const,
            promptOnInstallation: true,
            mounted: true,
          },
        ],
      },
    };

    // Only TLS_CERT has a value
    const environmentValues: Record<string, string> = {
      TLS_CERT: "-----BEGIN CERTIFICATE-----...",
      TLS_KEY: "", // Empty - should be skipped
      CA_BUNDLE: "  ", // Whitespace - should be skipped
    };

    const deployment = createK8sDeploymentInstance(
      environmentValues,
      undefined,
    );
    // @ts-expect-error - accessing private property for testing
    deployment.catalogItem = mockCatalogItem;

    const deploymentSpec = deployment.generateDeploymentSpec(
      "test:latest",
      mockCatalogItem.localConfig as z.infer<typeof LocalConfigSchema>,
      false,
      8080,
    );

    const podSpec = deploymentSpec.spec?.template.spec;
    const container = podSpec?.containers[0];

    // Only one volume with one item (TLS_CERT)
    expect(podSpec?.volumes).toHaveLength(1);
    expect(podSpec?.volumes?.[0].secret?.items).toHaveLength(1);
    expect(podSpec?.volumes?.[0].secret?.items?.[0].key).toBe("TLS_CERT");

    // Only one volumeMount for TLS_CERT
    expect(container?.volumeMounts).toHaveLength(1);
    expect(container?.volumeMounts?.[0].mountPath).toBe("/secrets/TLS_CERT");

    // No env vars (all are mounted secrets, empty ones skipped entirely)
    expect(container?.env).toEqual([]);
  });

  test("generates deploymentSpec with envFrom referencing existing K8s Secret", () => {
    const mcpServer: McpServer = {
      id: "envfrom-secret-id",
      name: "envfrom-secret-server",
      catalogId: "catalog-envfrom",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      envFrom: [{ type: "secret", name: "github-app-token" }],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toEqual([
      { secretRef: { name: "github-app-token" } },
    ]);
  });

  test("generates deploymentSpec with envFrom referencing existing K8s ConfigMap", () => {
    const mcpServer: McpServer = {
      id: "envfrom-configmap-id",
      name: "envfrom-configmap-server",
      catalogId: "catalog-envfrom-cm",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      envFrom: [{ type: "configMap", name: "mcp-config" }],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toEqual([
      { configMapRef: { name: "mcp-config" } },
    ]);
  });

  test("generates deploymentSpec with envFrom including prefix", () => {
    const mcpServer: McpServer = {
      id: "envfrom-prefix-id",
      name: "envfrom-prefix-server",
      catalogId: "catalog-envfrom-prefix",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      envFrom: [
        { type: "secret", name: "github-token", prefix: "GH_" },
        { type: "configMap", name: "shared-config", prefix: "APP_" },
      ],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toEqual([
      { secretRef: { name: "github-token" }, prefix: "GH_" },
      { configMapRef: { name: "shared-config" }, prefix: "APP_" },
    ]);
  });

  test("does not include envFrom when envFrom array is empty", () => {
    const mcpServer: McpServer = {
      id: "no-envfrom-id",
      name: "no-envfrom-server",
      catalogId: "catalog-no-envfrom",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
      envFrom: [],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toBeUndefined();
  });

  test("does not include envFrom when not specified", () => {
    const mcpServer: McpServer = {
      id: "undefined-envfrom-id",
      name: "undefined-envfrom-server",
      catalogId: "catalog-undefined-envfrom",
      // oxlint-disable-next-line typescript/no-explicit-any -- Mock data for testing
    } as any;

    const k8sDeployment = createMockK8sDeployment(mcpServer);

    const dockerImage = "test:latest";
    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      dockerImage,
      localConfig,
      false,
      8080,
    );

    const container = deploymentSpec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toBeUndefined();
  });
});

describe("K8sDeployment.generateDeploymentSpec - YAML + platform nodeSelector/tolerations", () => {
  const minimalYaml = `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          command: ["node"]
          args: ["server.js"]
`;

  function createK8sDeploymentWithYaml(
    yamlString: string,
    yamlNodeSelector?: Record<string, string>,
    yamlTolerations?: Array<{
      key: string;
      operator: string;
      value?: string;
      effect: string;
    }>,
  ): K8sDeployment {
    // Build YAML with optional nodeSelector/tolerations baked in
    let yaml = yamlString;
    if (yamlNodeSelector || yamlTolerations) {
      const lines = yaml.split("\n");
      const specInsertIndex = lines.findIndex((l) => l.includes("containers:"));
      const insertions: string[] = [];
      if (yamlNodeSelector) {
        insertions.push("      nodeSelector:");
        for (const [k, v] of Object.entries(yamlNodeSelector)) {
          insertions.push(`        ${k}: "${v}"`);
        }
      }
      if (yamlTolerations) {
        insertions.push("      tolerations:");
        for (const tol of yamlTolerations) {
          insertions.push(`        - key: "${tol.key}"`);
          insertions.push(`          operator: "${tol.operator}"`);
          if (tol.value) {
            insertions.push(`          value: "${tol.value}"`);
          }
          insertions.push(`          effect: "${tol.effect}"`);
        }
      }
      lines.splice(specInsertIndex, 0, ...insertions);
      yaml = lines.join("\n");
    }

    const catalogItem = {
      deploymentSpecYaml: yaml,
      localConfig: { command: "node", arguments: ["server.js"] },
    } as unknown as import("@/types").InternalMcpCatalog;

    const mcpServer = {
      id: "yaml-test-id",
      name: "yaml-test-server",
      catalogId: "catalog-yaml",
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: catalogItem,
    });
  }

  test("fills missing TCP probes for custom HTTP YAML and preserves explicit probes", () => {
    const deployment = createK8sDeploymentWithYaml(`
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          readinessProbe:
            tcpSocket:
              port: 9191
            periodSeconds: 7
`);

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      {
        command: "node",
        arguments: ["server.js"],
        transportType: "streamable-http",
        httpPort: 9191,
      },
      true,
      9191,
    );
    const container = spec.spec?.template.spec?.containers[0];

    expect(container?.readinessProbe).toEqual({
      tcpSocket: { port: 9191 },
      periodSeconds: 7,
    });
    expect(container?.startupProbe?.tcpSocket).toEqual({ port: 9191 });
    expect(container?.livenessProbe?.tcpSocket).toEqual({ port: 9191 });
  });

  test("applies platform nodeSelector when YAML has none", () => {
    const k8sDeployment = createK8sDeploymentWithYaml(minimalYaml);

    const platformNodeSelector = {
      "karpenter.sh/nodepool": "general-purpose",
    };

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      platformNodeSelector,
      null,
    );

    expect(spec.spec?.template.spec?.nodeSelector).toEqual({
      "karpenter.sh/nodepool": "general-purpose",
    });
  });

  test("falls back to an isolated generated pod when custom YAML requests restricted fields", () => {
    const deployment = createK8sDeploymentWithYaml(`
apiVersion: apps/v1
kind: Deployment
metadata:
  labels:
    app.kubernetes.io/component: platform
spec:
  template:
    spec:
      serviceAccountName: platform-control-plane
      hostPID: true
      volumes:
        - name: host-root
          hostPath:
            path: /
      containers:
        - name: mcp-server
          image: test:latest
          securityContext:
            privileged: true
`);

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );
    const podSpec = spec.spec?.template.spec;

    expect(podSpec?.serviceAccountName).toBeUndefined();
    expect(podSpec?.hostPID).toBeUndefined();
    expect(podSpec?.volumes).toBeUndefined();
    expect(podSpec?.containers[0]?.securityContext).toBeUndefined();
    expect(spec.metadata?.labels).not.toHaveProperty(
      "app.kubernetes.io/component",
    );
    // The generated pod runs under the runtime's default syscall filter.
    expect(podSpec?.securityContext).toEqual({
      seccompProfile: { type: "RuntimeDefault" },
    });
  });

  test("gives a custom YAML pod the runtime's default seccomp profile and keeps its other pod settings", () => {
    const deployment = createK8sDeploymentWithYaml(`
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      securityContext:
        fsGroup: 2000
      containers:
        - name: mcp-server
          image: test:latest
`);

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );

    expect(spec.spec?.template.spec?.securityContext).toEqual({
      fsGroup: 2000,
      seccompProfile: { type: "RuntimeDefault" },
    });
  });

  test("keeps the seccomp profile a custom YAML pod chooses", () => {
    const deployment = createK8sDeploymentWithYaml(`
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      securityContext:
        seccompProfile:
          type: Localhost
          localhostProfile: profiles/mcp.json
      containers:
        - name: mcp-server
          image: test:latest
`);

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );

    expect(spec.spec?.template.spec?.securityContext?.seccompProfile).toEqual({
      type: "Localhost",
      localhostProfile: "profiles/mcp.json",
    });
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  test("strips reserved hibernation annotations from custom YAML", () => {
    const deployment = createK8sDeploymentWithYaml(`
apiVersion: apps/v1
kind: Deployment
metadata:
  annotations:
    archestra.io/hibernated: "true"
    archestra.io/pre-hibernation-replicas: "9"
    archestra.io/foreign-replica-owner: "true"
    example.com/keep: "yes"
spec:
  template:
    metadata:
      annotations:
        archestra.io/hibernated: "true"
        archestra.io/pre-hibernation-replicas: "9"
        archestra.io/foreign-replica-owner: "true"
        example.com/keep: "yes"
    spec:
      containers:
        - name: mcp-server
          image: test:latest
`);

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      null,
      null,
    );

    for (const annotations of [
      spec.metadata?.annotations,
      spec.spec?.template.metadata?.annotations,
    ]) {
      expect(annotations?.[MCP_HIBERNATED_ANNOTATION]).toBeUndefined();
      expect(
        annotations?.[MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION],
      ).toBeUndefined();
      expect(
        annotations?.[MCP_FOREIGN_REPLICA_OWNER_ANNOTATION],
      ).toBeUndefined();
      expect(annotations?.["example.com/keep"]).toBe("yes");
    }
  });
  // SPDX-SnippetEnd

  test("merges platform nodeSelector with YAML nodeSelector (platform wins on conflict)", () => {
    const k8sDeployment = createK8sDeploymentWithYaml(minimalYaml, {
      "user-key": "user-value",
      "karpenter.sh/nodepool": "user-pool",
    });

    const platformNodeSelector = {
      "karpenter.sh/nodepool": "platform-pool",
      "kubernetes.io/os": "linux",
    };

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      platformNodeSelector,
      null,
    );

    expect(spec.spec?.template.spec?.nodeSelector).toEqual({
      "user-key": "user-value",
      "karpenter.sh/nodepool": "platform-pool",
      "kubernetes.io/os": "linux",
    });
  });

  test("applies platform tolerations when YAML has none", () => {
    const k8sDeployment = createK8sDeploymentWithYaml(minimalYaml);

    const platformTolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ];

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      null,
      platformTolerations,
    );

    expect(spec.spec?.template.spec?.tolerations).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ]);
  });

  test("YAML tolerations override platform tolerations entirely", () => {
    const k8sDeployment = createK8sDeploymentWithYaml(minimalYaml, undefined, [
      { key: "custom", operator: "Exists", effect: "NoExecute" },
    ]);

    const platformTolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ];

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      null,
      platformTolerations,
    );

    // YAML tolerations win — platform tolerations are NOT merged
    expect(spec.spec?.template.spec?.tolerations).toEqual([
      { key: "custom", operator: "Exists", effect: "NoExecute" },
    ]);
  });

  test("applies both platform nodeSelector and tolerations when YAML defines neither", () => {
    const k8sDeployment = createK8sDeploymentWithYaml(minimalYaml);

    const platformNodeSelector = { "karpenter.sh/nodepool": "platform-pool" };
    const platformTolerations: k8s.V1Toleration[] = [
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ];

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
      platformNodeSelector,
      platformTolerations,
    );

    expect(spec.spec?.template.spec?.nodeSelector).toEqual({
      "karpenter.sh/nodepool": "platform-pool",
    });
    expect(spec.spec?.template.spec?.tolerations).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ]);
  });

  test("preserves user-added envFrom entries in deployment YAML", () => {
    const yamlWithEnvFrom = `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          command: ["node"]
          args: ["server.js"]
          envFrom:
            - secretRef:
                name: github-app-token
            - configMapRef:
                name: shared-config
              prefix: APP_
`;

    const k8sDeployment = createK8sDeploymentWithYaml(yamlWithEnvFrom);

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );

    const container = spec.spec?.template.spec?.containers[0];
    expect(container?.envFrom).toEqual([
      { secretRef: { name: "github-app-token" } },
      { configMapRef: { name: "shared-config" }, prefix: "APP_" },
    ]);
  });

  test("preserves user-added secretKeyRef entries referencing external secrets in YAML", () => {
    const yamlWithExternalSecret = `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          command: ["node"]
          args: ["server.js"]
          env:
            - name: GITHUB_TOKEN
              valueFrom:
                secretKeyRef:
                  name: github-app-external-secret
                  key: token
            - name: CUSTOM_VAR
              value: "my-value"
`;

    const k8sDeployment = createK8sDeploymentWithYaml(yamlWithExternalSecret);

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );

    const container = spec.spec?.template.spec?.containers[0];
    const githubToken = container?.env?.find((e) => e.name === "GITHUB_TOKEN");
    const customVar = container?.env?.find((e) => e.name === "CUSTOM_VAR");

    // User-added secretKeyRef referencing external secret should be preserved
    expect(githubToken).toEqual({
      name: "GITHUB_TOKEN",
      valueFrom: {
        secretKeyRef: {
          name: "github-app-external-secret",
          key: "token",
        },
      },
    });

    // User-added plain env var should be preserved
    expect(customVar).toEqual({
      name: "CUSTOM_VAR",
      value: "my-value",
    });
  });

  test("filters archestra-managed secretKeyRef for empty secrets but preserves external ones", () => {
    // YAML contains both an archestra-managed secretKeyRef and a user-added external one
    const yamlWithMixedSecrets = `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          command: ["node"]
          args: ["server.js"]
          env:
            - name: ARCHESTRA_SECRET
              valueFrom:
                secretKeyRef:
                  name: mcp-server-yaml-test-id-secrets
                  key: ARCHESTRA_SECRET
            - name: EXTERNAL_TOKEN
              valueFrom:
                secretKeyRef:
                  name: my-external-secret
                  key: api-token
`;

    const k8sDeployment = createK8sDeploymentWithYaml(yamlWithMixedSecrets);

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      { command: "node", arguments: ["server.js"] },
      false,
      8080,
    );

    const container = spec.spec?.template.spec?.containers[0];

    // Archestra-managed secretKeyRef should be filtered out (no corresponding secret value)
    const archestraSecret = container?.env?.find(
      (e) => e.name === "ARCHESTRA_SECRET",
    );
    expect(archestraSecret).toBeUndefined();

    // External secretKeyRef should be preserved
    const externalToken = container?.env?.find(
      (e) => e.name === "EXTERNAL_TOKEN",
    );
    expect(externalToken).toEqual({
      name: "EXTERNAL_TOKEN",
      valueFrom: {
        secretKeyRef: {
          name: "my-external-secret",
          key: "api-token",
        },
      },
    });
  });

  test("merges localConfig.envFrom with YAML envFrom without duplicates", () => {
    const yamlWithEnvFrom = `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          command: ["node"]
          args: ["server.js"]
          envFrom:
            - secretRef:
                name: existing-yaml-secret
`;

    const catalogItem = {
      deploymentSpecYaml: yamlWithEnvFrom,
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        envFrom: [
          { type: "secret" as const, name: "from-local-config" },
          { type: "secret" as const, name: "existing-yaml-secret" }, // duplicate
        ],
      },
    } as unknown as import("@/types").InternalMcpCatalog;

    const mcpServer = {
      id: "yaml-envfrom-merge-id",
      name: "yaml-envfrom-merge-server",
      catalogId: "catalog-yaml-envfrom",
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: catalogItem,
    });

    const spec = k8sDeployment.generateDeploymentSpec(
      "test:latest",
      {
        command: "node",
        arguments: ["server.js"],
        envFrom: [
          { type: "secret", name: "from-local-config" },
          { type: "secret", name: "existing-yaml-secret" }, // duplicate
        ],
      },
      false,
      8080,
    );

    const container = spec.spec?.template.spec?.containers[0];
    // Should have existing-yaml-secret from YAML + from-local-config from localConfig, no duplicates
    expect(container?.envFrom).toEqual([
      { secretRef: { name: "existing-yaml-secret" } },
      { secretRef: { name: "from-local-config" } },
    ]);
  });

  describe("imagePullPolicy", () => {
    const registryImage = "ghcr.io/my-org/custom-mcp-server:v2.1.0";

    function yamlWith(imagePullPolicy?: string) {
      return `
apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: ${registryImage}
${imagePullPolicy ? `          imagePullPolicy: ${imagePullPolicy}\n` : ""}          command: ["node"]
          args: ["server.js"]
`;
    }

    function pullPolicyOf(deployment: K8sDeployment) {
      return deployment.generateDeploymentSpec(
        registryImage,
        { command: "node", arguments: ["server.js"] },
        false,
        8080,
      ).spec?.template.spec?.containers[0]?.imagePullPolicy;
    }

    // Advanced YAML is the escape hatch for a pod spec the platform would not
    // generate, so silently rewriting a field the operator wrote would make
    // the escape hatch untrustworthy.
    test.each(["Always", "IfNotPresent", "Never"])(
      "keeps the value the YAML author wrote (%s)",
      (yamlPolicy) => {
        const deployment = createK8sDeploymentWithYaml(yamlWith(yamlPolicy));

        expect(pullPolicyOf(deployment)).toBe(yamlPolicy);
      },
    );

    test("fills in the steady-state policy when the YAML omits it", () => {
      const deployment = createK8sDeploymentWithYaml(yamlWith(undefined));

      expect(pullPolicyOf(deployment)).toBe("IfNotPresent");
    });

    // Advanced YAML is copied once from the generated template and then
    // frozen, so without this an admin whose copy says `IfNotPresent` has no
    // way back to a fresh image.
    test("honours a refresh-image request for exactly one generated spec, then defers again", () => {
      const deployment = createK8sDeploymentWithYaml(yamlWith("IfNotPresent"));

      deployment.requestFreshImagePull();
      expect(pullPolicyOf(deployment)).toBe("Always");
      expect(pullPolicyOf(deployment)).toBe("IfNotPresent");
    });

    // A saved YAML always spells out a policy because it starts from the
    // generated template; the catalog setting is the deliberate choice.
    test("the catalog's pull policy setting wins over the YAML", () => {
      const deployment = createK8sDeploymentWithYaml(yamlWith("IfNotPresent"));

      const policy = deployment.generateDeploymentSpec(
        registryImage,
        {
          command: "node",
          arguments: ["server.js"],
          imagePullPolicy: "Always",
        },
        false,
        8080,
      ).spec?.template.spec?.containers[0]?.imagePullPolicy;

      expect(policy).toBe("Always");
    });
  });
});

describe("K8sDeployment.createK8sSecret", () => {
  // Helper function to create a K8sDeployment instance with mocked K8s API
  function createK8sDeploymentWithMockedApi(
    mockK8sApi: Partial<k8s.CoreV1Api>,
    secretData?: Record<string, string>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      environmentValues: secretData,
    });
  }

  test("creates K8s secret successfully", async () => {
    const mockCreateSecret = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
    };

    const secretData = {
      API_KEY: "secret-123",
      DATABASE_URL: "postgresql://localhost:5432/db",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );
    await k8sDeployment.createK8sSecret(secretData);

    expect(mockCreateSecret).toHaveBeenCalledWith({
      namespace: "default",
      body: {
        metadata: {
          name: "mcp-server-test-server-id-secrets",
          labels: {
            app: "mcp-server",
            "mcp-server-id": "test-server-id",
            "mcp-server-name": "test-server",
          },
        },
        type: "Opaque",
        data: {
          API_KEY: Buffer.from("secret-123").toString("base64"),
          DATABASE_URL: Buffer.from("postgresql://localhost:5432/db").toString(
            "base64",
          ),
        },
      },
    });
  });

  test("skips secret creation when no secret data provided", async () => {
    const mockCreateSecret = vi.fn();
    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    await k8sDeployment.createK8sSecret({});

    expect(mockCreateSecret).not.toHaveBeenCalled();
  });

  test("updates existing secret when creation fails with 409 conflict (statusCode)", async () => {
    const conflictError = {
      statusCode: 409,
      message: 'secrets "mcp-server-test-server-id-secrets" already exists',
    };

    const mockCreateSecret = vi.fn().mockRejectedValue(conflictError);
    const mockReplaceSecret = vi.fn().mockResolvedValue({});

    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
      replaceNamespacedSecret: mockReplaceSecret,
    };

    const secretData = {
      API_KEY: "updated-secret-456",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );
    await k8sDeployment.createK8sSecret(secretData);

    expect(mockCreateSecret).toHaveBeenCalledTimes(1);
    expect(mockReplaceSecret).toHaveBeenCalledWith({
      name: "mcp-server-test-server-id-secrets",
      namespace: "default",
      body: {
        metadata: {
          name: "mcp-server-test-server-id-secrets",
          labels: {
            app: "mcp-server",
            "mcp-server-id": "test-server-id",
            "mcp-server-name": "test-server",
          },
        },
        type: "Opaque",
        data: {
          API_KEY: Buffer.from("updated-secret-456").toString("base64"),
        },
      },
    });
  });

  test("updates existing secret when creation fails with 409 conflict (code)", async () => {
    const conflictError = {
      code: 409,
      message: 'secrets "mcp-server-test-server-id-secrets" already exists',
    };

    const mockCreateSecret = vi.fn().mockRejectedValue(conflictError);
    const mockReplaceSecret = vi.fn().mockResolvedValue({});

    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
      replaceNamespacedSecret: mockReplaceSecret,
    };

    const secretData = {
      DATABASE_PASSWORD: "new-password",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );
    await k8sDeployment.createK8sSecret(secretData);

    expect(mockCreateSecret).toHaveBeenCalledTimes(1);
    expect(mockReplaceSecret).toHaveBeenCalledTimes(1);
  });

  test("throws error for non-conflict errors during creation", async () => {
    const networkError = {
      statusCode: 500,
      message: "Internal server error",
    };

    const mockCreateSecret = vi.fn().mockRejectedValue(networkError);
    const mockReplaceSecret = vi.fn();

    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
      replaceNamespacedSecret: mockReplaceSecret,
    };

    const secretData = {
      API_KEY: "secret-123",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );

    await expect(k8sDeployment.createK8sSecret(secretData)).rejects.toEqual(
      networkError,
    );
    expect(mockCreateSecret).toHaveBeenCalledTimes(1);
    expect(mockReplaceSecret).not.toHaveBeenCalled();
  });

  test("throws error when replace operation fails", async () => {
    const conflictError = {
      statusCode: 409,
      message: 'secrets "mcp-server-test-server-id-secrets" already exists',
    };

    const replaceError = {
      statusCode: 403,
      message: "Forbidden",
    };

    const mockCreateSecret = vi.fn().mockRejectedValue(conflictError);
    const mockReplaceSecret = vi.fn().mockRejectedValue(replaceError);

    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
      replaceNamespacedSecret: mockReplaceSecret,
    };

    const secretData = {
      API_KEY: "secret-123",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );

    await expect(k8sDeployment.createK8sSecret(secretData)).rejects.toEqual(
      replaceError,
    );
    expect(mockCreateSecret).toHaveBeenCalledTimes(1);
    expect(mockReplaceSecret).toHaveBeenCalledTimes(1);
  });

  test("handles multiple secret data fields correctly", async () => {
    const mockCreateSecret = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
    };

    const secretData = {
      API_KEY: "key-123",
      DATABASE_URL: "postgres://localhost:5432",
      SECRET_TOKEN: "token-456",
      PASSWORD: "password123",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );
    await k8sDeployment.createK8sSecret(secretData);

    const expectedData = {
      API_KEY: Buffer.from("key-123").toString("base64"),
      DATABASE_URL: Buffer.from("postgres://localhost:5432").toString("base64"),
      SECRET_TOKEN: Buffer.from("token-456").toString("base64"),
      PASSWORD: Buffer.from("password123").toString("base64"),
    };

    expect(mockCreateSecret).toHaveBeenCalledWith({
      namespace: "default",
      body: {
        metadata: {
          name: "mcp-server-test-server-id-secrets",
          labels: {
            app: "mcp-server",
            "mcp-server-id": "test-server-id",
            "mcp-server-name": "test-server",
          },
        },
        type: "Opaque",
        data: expectedData,
      },
    });
  });

  test("handles empty string values in secret data", async () => {
    const mockCreateSecret = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
    };

    const secretData = {
      API_KEY: "",
      DATABASE_URL: "postgres://localhost:5432",
      EMPTY_SECRET: "",
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(
      mockK8sApi,
      secretData,
    );
    await k8sDeployment.createK8sSecret(secretData);

    const expectedData = {
      API_KEY: Buffer.from("").toString("base64"),
      DATABASE_URL: Buffer.from("postgres://localhost:5432").toString("base64"),
      EMPTY_SECRET: Buffer.from("").toString("base64"),
    };

    expect(mockCreateSecret).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          data: expectedData,
        }),
      }),
    );
  });
});

describe("K8sDeployment.constructK8sSecretName", () => {
  test.each([
    {
      testName: "constructs secret name with valid UUID",
      mcpServerId: "123e4567-e89b-12d3-a456-426614174000",
      expected: "mcp-server-123e4567-e89b-12d3-a456-426614174000-secrets",
    },
    {
      testName: "constructs secret name with simple ID",
      mcpServerId: "simple-id",
      expected: "mcp-server-simple-id-secrets",
    },
    {
      testName: "constructs secret name with numeric ID",
      mcpServerId: "12345",
      expected: "mcp-server-12345-secrets",
    },
    {
      testName: "constructs secret name with alphanumeric ID",
      mcpServerId: "abc123def456",
      expected: "mcp-server-abc123def456-secrets",
    },
  ])("$testName", ({ mcpServerId, expected }) => {
    const result = K8sDeployment.constructK8sSecretName(mcpServerId);
    expect(result).toBe(expected);
    expect(result).toMatch(/^mcp-server-.+-secrets$/);
  });
});

describe("K8sDeployment.generateDeploymentSpec - serviceAccountName", () => {
  test("does not set serviceAccountName when not provided in localConfig", () => {
    const mockMcpServer = {
      id: "test-server",
      name: "Test Server",
      catalogId: "test-catalog",
      secretId: null,
      ownerId: null,
      teamId: null,
      serverType: "local",
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });

    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "node",
      arguments: ["server.js"],
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      "test-image:latest",
      localConfig,
      false,
      8080,
    );

    expect(
      deploymentSpec.spec?.template.spec?.serviceAccountName,
    ).toBeUndefined();
  });

  test("uses service account name from localConfig", () => {
    const mockMcpServer = {
      id: "k8s-server",
      name: "Kubernetes MCP",
      catalogId: "k8s-catalog",
      secretId: null,
      ownerId: null,
      teamId: null,
      serverType: "local",
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });

    const localConfig: z.infer<typeof LocalConfigSchema> = {
      command: "docker",
      arguments: ["run", "-i", "--rm", "kubernetes-mcp:latest"],
      serviceAccount: "archestra-platform-mcp-k8s-operator",
    };

    const deploymentSpec = k8sDeployment.generateDeploymentSpec(
      "kubernetes-mcp:latest",
      localConfig,
      false,
      8080,
    );

    // Should use the service account name from localConfig directly
    expect(deploymentSpec.spec?.template.spec?.serviceAccountName).toBe(
      "archestra-platform-mcp-k8s-operator",
    );
  });
});

describe("K8sDeployment.deleteK8sSecret", () => {
  function createK8sDeploymentWithMockedApi(
    mockK8sApi: Partial<k8s.CoreV1Api>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("deletes K8s secret successfully", async () => {
    const mockDeleteSecret = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      deleteNamespacedSecret: mockDeleteSecret,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    await k8sDeployment.deleteK8sSecret();

    expect(mockDeleteSecret).toHaveBeenCalledWith({
      name: "mcp-server-test-server-id-secrets",
      namespace: "default",
    });
  });

  test("handles 404 error gracefully when secret does not exist (statusCode)", async () => {
    const notFoundError = { statusCode: 404, message: "Secret not found" };
    const mockDeleteSecret = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      deleteNamespacedSecret: mockDeleteSecret,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.deleteK8sSecret()).resolves.toBeUndefined();
  });

  test("handles 404 error gracefully when secret does not exist (code)", async () => {
    const notFoundError = { code: 404, message: "Secret not found" };
    const mockDeleteSecret = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      deleteNamespacedSecret: mockDeleteSecret,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.deleteK8sSecret()).resolves.toBeUndefined();
  });

  test("throws error for non-404 errors", async () => {
    const serverError = { statusCode: 500, message: "Internal server error" };
    const mockDeleteSecret = vi.fn().mockRejectedValue(serverError);
    const mockK8sApi = {
      deleteNamespacedSecret: mockDeleteSecret,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    await expect(k8sDeployment.deleteK8sSecret()).rejects.toEqual(serverError);
  });
});

describe("K8sDeployment.deleteK8sService", () => {
  function createK8sDeploymentWithMockedApi(
    mockK8sApi: Partial<k8s.CoreV1Api>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("deletes K8s service successfully", async () => {
    const mockDeleteService = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    await k8sDeployment.deleteK8sService();

    expect(mockDeleteService).toHaveBeenCalledWith({
      name: "mcp-test-server-service",
      namespace: "default",
    });
  });

  test("handles 404 error gracefully when service does not exist (statusCode)", async () => {
    const notFoundError = { statusCode: 404, message: "Service not found" };
    const mockDeleteService = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.deleteK8sService()).resolves.toBeUndefined();
  });

  test("handles 404 error gracefully when service does not exist (code)", async () => {
    const notFoundError = { code: 404, message: "Service not found" };
    const mockDeleteService = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.deleteK8sService()).resolves.toBeUndefined();
  });

  test("throws error for non-404 errors", async () => {
    const serverError = { statusCode: 500, message: "Internal server error" };
    const mockDeleteService = vi.fn().mockRejectedValue(serverError);
    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    await expect(k8sDeployment.deleteK8sService()).rejects.toEqual(serverError);
  });
});

describe("K8sDeployment.createServiceForHttpServer (selector reconciliation)", () => {
  function createK8sDeploymentWithMockedApi(
    mockK8sApi: Partial<k8s.CoreV1Api>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "new-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  type PrivateCreateService = {
    createServiceForHttpServer: (
      httpPort: number,
      nodePort?: number,
    ) => Promise<void>;
  };

  // Regression: a service whose selector still targets a stale mcp-server-id
  // (left over after the server record was recreated with a new id) selects
  // zero pods and gets no endpoints, so every read/connect fails. An existing
  // service must be reconciled to the current id, not skipped.
  test("reconciles an existing service's selector to the current mcp-server-id", async () => {
    const mockRead = vi.fn().mockResolvedValue({}); // service already exists
    const mockPatch = vi.fn().mockResolvedValue({});
    const mockCreate = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      readNamespacedService: mockRead,
      patchNamespacedService: mockPatch,
      createNamespacedService: mockCreate,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    await (
      k8sDeployment as unknown as PrivateCreateService
    ).createServiceForHttpServer(8080);

    expect(mockCreate).not.toHaveBeenCalled();
    expect(mockPatch).toHaveBeenCalledTimes(1);
    const patchArg = mockPatch.mock.calls[0][0] as {
      name: string;
      namespace: string;
      body: {
        metadata: { labels: Record<string, string> };
        spec: { selector: Record<string, string> };
      };
    };
    expect(patchArg.name).toBe("mcp-test-server-service");
    expect(patchArg.namespace).toBe("default");
    expect(patchArg.body.spec.selector["mcp-server-id"]).toBe("new-server-id");
    expect(patchArg.body.metadata.labels["mcp-server-id"]).toBe(
      "new-server-id",
    );
  });

  test("creates the service when it does not yet exist", async () => {
    const notFound = { statusCode: 404, message: "Service not found" };
    const mockRead = vi.fn().mockRejectedValue(notFound);
    const mockPatch = vi.fn().mockResolvedValue({});
    const mockCreate = vi.fn().mockResolvedValue({});
    const mockK8sApi = {
      readNamespacedService: mockRead,
      patchNamespacedService: mockPatch,
      createNamespacedService: mockCreate,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    await (
      k8sDeployment as unknown as PrivateCreateService
    ).createServiceForHttpServer(8080);

    expect(mockPatch).not.toHaveBeenCalled();
    expect(mockCreate).toHaveBeenCalledTimes(1);
    const createArg = mockCreate.mock.calls[0][0] as {
      body: { spec: { selector: Record<string, string> } };
    };
    expect(createArg.body.spec.selector["mcp-server-id"]).toBe("new-server-id");
  });
});

describe("K8sDeployment multitenant selector stability", () => {
  function make(
    // oxlint-disable-next-line typescript/no-explicit-any -- minimal catalog mock for tests
    catalogItem: any,
  ): K8sDeployment {
    const mcpServer = {
      id: "install-abc-123",
      name: "archestra-pm",
      catalogId: "cat9999-0000-0000-0000-000000000000",
      // oxlint-disable-next-line typescript/no-explicit-any -- mock server for tests
    } as any as McpServer;
    return new K8sDeployment({
      mcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem,
    });
  }
  const localConfig: z.infer<typeof LocalConfigSchema> = {
    command: "node",
    arguments: ["server.js"],
  };

  // Multitenant catalogs share ONE catalog-named Deployment + Service across all
  // installs. If the selector used the per-install id, two installs would fight
  // over the shared resource and leave the Service with zero endpoints. The
  // selector must be catalog-stable so every install reconciles to the same one.
  test("multitenant: deployment selector + pod labels use the catalog id (not the per-install id)", () => {
    const catalogItem = { multitenant: true, name: "Archestra PM" };
    const spec = make(catalogItem).generateDeploymentSpec(
      "img:latest",
      localConfig,
      true,
      8080,
    );
    expect(spec.spec?.selector.matchLabels?.["mcp-server-id"]).toBe(
      "cat9999-0000-0000-0000-000000000000",
    );
    expect(spec.spec?.template.metadata?.labels?.["mcp-server-id"]).toBe(
      "cat9999-0000-0000-0000-000000000000",
    );
    // The name is catalog-derived too, so name and selector stay in lockstep.
    expect(spec.metadata?.name).toContain("mcp-mt-cat9999-");
  });

  test("single-tenant (no catalog item): selector keeps the per-install id", () => {
    const spec = make(null).generateDeploymentSpec(
      "img:latest",
      localConfig,
      true,
      8080,
    );
    expect(spec.spec?.selector.matchLabels?.["mcp-server-id"]).toBe(
      "install-abc-123",
    );
  });
});

describe("K8sDeployment.constructHttpServiceName", () => {
  function createK8sDeploymentForServiceName(
    serverName: string,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: serverName,
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("generates service name within 63-character K8s limit for short names", () => {
    const k8sDeployment = createK8sDeploymentForServiceName("test-server");
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    expect(serviceName).toBe("mcp-test-server-service");
    expect(serviceName.length).toBeLessThanOrEqual(63);
  });

  test("truncates long MCP server names to fit within 63-character limit (issue #2613)", () => {
    // Reproduce the exact scenario from issue #2613:
    // MCP name "flux159mcp-server-kubernetes" with a team/user ID suffix
    const k8sDeployment = createK8sDeploymentForServiceName(
      "flux159mcp-server-kubernetes-bna5abjosg7kzhigeqis4yxwlwkeervo",
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    expect(serviceName.length).toBeLessThanOrEqual(63);
    expect(serviceName).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?-service$/);
  });

  test("handles very long names by truncating base before appending suffix", () => {
    const longName = "a".repeat(200);
    const k8sDeployment = createK8sDeploymentForServiceName(longName);
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    expect(serviceName.length).toBeLessThanOrEqual(63);
    expect(serviceName).toMatch(/-service$/);
  });

  test("strips trailing hyphens after truncation", () => {
    // Craft a name that when prefixed with "mcp-" and truncated to 55 chars, ends with a hyphen
    // "mcp-" = 4 chars, so we need 51 chars + hyphen at position 55
    const nameBase = `${"a".repeat(50)}-${"b".repeat(10)}`;
    const k8sDeployment = createK8sDeploymentForServiceName(nameBase);
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    expect(serviceName.length).toBeLessThanOrEqual(63);
    expect(serviceName).not.toMatch(/-{2}/);
    expect(serviceName).toMatch(/^[a-z0-9]/);
    expect(serviceName).toMatch(/[a-z0-9]$/);
  });

  test("replaces dots with hyphens in deployment name", () => {
    const k8sDeployment = createK8sDeploymentForServiceName("server.v2.0");
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    expect(serviceName).toBe("mcp-server-v2-0-service");
    expect(serviceName).not.toContain(".");
  });

  test("handles names that produce only 'mcp' prefix after sanitization", () => {
    const k8sDeployment = createK8sDeploymentForServiceName("@@@");
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const serviceName = (k8sDeployment as any).constructHttpServiceName();

    // "@@@" is sanitized away, leaving deployment name "mcp-"
    // After trailing hyphen removal, base becomes "mcp"
    expect(serviceName).toBe("mcp-service");
    expect(serviceName.length).toBeLessThanOrEqual(63);
    expect(serviceName).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
  });

  test("produces consistent results for the same input", () => {
    const k8sDeployment = createK8sDeploymentForServiceName(
      "flux159mcp-server-kubernetes-bna5abjosg7kzhigeqis4yxwlwkeervo",
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const result1 = (k8sDeployment as any).constructHttpServiceName();
    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
    const result2 = (k8sDeployment as any).constructHttpServiceName();

    expect(result1).toBe(result2);
  });

  test("all generated service names are valid K8s DNS labels", () => {
    const testNames = [
      "short",
      "a".repeat(100),
      "name-with-dots.v1.0",
      "UPPERCASE-NAME",
      "name with spaces",
      "flux159mcp-server-kubernetes-bna5abjosg7kzhigeqis4yxwlwkeervo",
      "special@chars!here",
    ];

    for (const name of testNames) {
      const k8sDeployment = createK8sDeploymentForServiceName(name);
      // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
      const serviceName = (k8sDeployment as any).constructHttpServiceName();

      expect(serviceName.length).toBeLessThanOrEqual(63);
      expect(serviceName).toMatch(/^[a-z0-9]([a-z0-9-]*[a-z0-9])?$/);
    }
  });
});

describe("K8sDeployment.stopDeployment", () => {
  function createK8sDeploymentWithMockedApis(
    mockK8sApi: Partial<k8s.CoreV1Api>,
    mockK8sAppsApi: Partial<k8s.AppsV1Api>,
    mockK8sNetworkingApi: Partial<k8s.NetworkingV1Api> = {
      deleteNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
    },
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: mockK8sAppsApi as k8s.AppsV1Api,
      k8sNetworkingApi: mockK8sNetworkingApi as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("stops deployment successfully", async () => {
    const mockDeleteDeployment = vi.fn().mockResolvedValue({});
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis({}, mockK8sAppsApi);
    await k8sDeployment.stopDeployment();

    expect(mockDeleteDeployment).toHaveBeenCalledWith({
      name: "mcp-test-server",
      namespace: "default",
    });
  });

  test("renewal waits for foreground deletion before admitting a replacement", async () => {
    let deleted = false;
    let release: (() => void) | undefined;
    const gone = new Promise<void>((resolve) => {
      release = resolve;
    });
    const api = {
      readNamespacedDeployment: vi.fn(async () => {
        if (!deleted) return { metadata: { uid: "previous-process" } };
        await gone;
        throw { statusCode: 404 };
      }),
      deleteNamespacedDeployment: vi.fn(async () => {
        deleted = true;
        return {};
      }),
    };
    const deployment = createK8sDeploymentWithMockedApis({}, api);
    let insideMutation = false;
    let completed = false;
    const stopping = deployment
      .stopDeployment({
        uidPrecondition: true,
        awaitDeletion: true,
        assertOwned: async () => {
          expect(insideMutation).toBe(false);
        },
        runFencedMutation: async (mutation) => {
          insideMutation = true;
          try {
            return await mutation();
          } finally {
            insideMutation = false;
          }
        },
      })
      .then(() => {
        completed = true;
      });
    await vi.waitFor(() => expect(deleted).toBe(true));
    expect(completed).toBe(false);
    expect(api.deleteNamespacedDeployment).toHaveBeenCalledWith(
      expect.objectContaining({
        body: {
          preconditions: { uid: "previous-process" },
          propagationPolicy: "Foreground",
        },
      }),
    );
    release?.();
    await stopping;
    expect(completed).toBe(true);
  });

  test("UID-preconditioned stop cannot delete a replacement deployment", async () => {
    const assertOwned = vi.fn().mockResolvedValue(undefined);
    const mockDeleteDeployment = vi.fn().mockResolvedValue({});
    const mockK8sAppsApi = {
      readNamespacedDeployment: vi.fn().mockResolvedValue({
        metadata: { uid: "original-deployment-uid" },
      }),
      deleteNamespacedDeployment: mockDeleteDeployment,
    };
    const k8sDeployment = createK8sDeploymentWithMockedApis({}, mockK8sAppsApi);

    await k8sDeployment.stopDeployment({
      assertOwned,
      uidPrecondition: true,
    });

    expect(assertOwned).toHaveBeenCalledTimes(2);
    expect(mockDeleteDeployment).toHaveBeenCalledWith({
      name: "mcp-test-server",
      namespace: "default",
      body: { preconditions: { uid: "original-deployment-uid" } },
    });
  });

  test("UID-preconditioned stop rechecks lease ownership after reading", async () => {
    const lost = new Error("lease lost");
    const assertOwned = vi
      .fn()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(lost);
    const mockDeleteDeployment = vi.fn();
    const k8sDeployment = createK8sDeploymentWithMockedApis(
      {},
      {
        readNamespacedDeployment: vi.fn().mockResolvedValue({
          metadata: { uid: "stale-deployment-uid" },
        }),
        deleteNamespacedDeployment: mockDeleteDeployment,
      },
    );

    await expect(
      k8sDeployment.stopDeployment({
        assertOwned,
        uidPrecondition: true,
      }),
    ).rejects.toBe(lost);
    expect(mockDeleteDeployment).not.toHaveBeenCalled();
  });

  test("handles 404 error gracefully when deployment does not exist (statusCode)", async () => {
    const notFoundError = { statusCode: 404, message: "Deployment not found" };
    const mockDeleteDeployment = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis({}, mockK8sAppsApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.stopDeployment()).resolves.toBeUndefined();
  });

  test("handles 404 error gracefully when deployment does not exist (code)", async () => {
    const notFoundError = { code: 404, message: "Deployment not found" };
    const mockDeleteDeployment = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis({}, mockK8sAppsApi);

    // Should not throw - 404 is handled gracefully
    await expect(k8sDeployment.stopDeployment()).resolves.toBeUndefined();
  });

  test("throws error for non-404 errors", async () => {
    const serverError = { statusCode: 500, message: "Internal server error" };
    const mockDeleteDeployment = vi.fn().mockRejectedValue(serverError);
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis({}, mockK8sAppsApi);

    await expect(k8sDeployment.stopDeployment()).rejects.toEqual(serverError);
  });
});

describe("K8sDeployment.applyK8sNetworkPolicy", () => {
  type CustomPolicyObject = {
    metadata?: {
      name?: string;
      resourceVersion?: string;
      labels?: Record<string, string>;
      annotations?: Record<string, string>;
      finalizers?: string[];
    };
    spec?: Record<string, unknown>;
  };

  function makeNetworkPolicyTestServer(): McpServer {
    return {
      id: "test-server-id",
      name: "mcp-test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;
  }

  function makeNetworkPolicy(
    overrides: Partial<NonNullable<EffectiveNetworkPolicy["policy"]>> = {},
  ): EffectiveNetworkPolicy {
    return {
      source: "environment",
      policy: {
        egressMode: "restricted",
        domainPreset: "none",
        allowedDomains: [],
        allowedCidrs: [],
        ...overrides,
      },
    };
  }

  function makeNetworkPolicyDeployment(params: {
    networkingApi?: Partial<k8s.NetworkingV1Api>;
    customObjectsApi?: Partial<k8s.CustomObjectsApi>;
    coreApi?: Partial<k8s.CoreV1Api>;
    effectiveNetworkPolicy: EffectiveNetworkPolicy;
    networkPolicyCapabilities: K8sNetworkPolicyCapabilities;
    multitenant?: boolean;
  }): K8sDeployment {
    return new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: (params.coreApi ?? {}) as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: params.networkingApi as k8s.NetworkingV1Api,
      k8sCustomObjectsApi: params.customObjectsApi as k8s.CustomObjectsApi,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: params.multitenant
        ? ({
            multitenant: true,
            name: "test-catalog",
          } as unknown as import("@/types").InternalMcpCatalog)
        : null,
      effectiveNetworkPolicy: params.effectiveNetworkPolicy,
      networkPolicyCapabilities: params.networkPolicyCapabilities,
    });
  }

  function makeStatefulNetworkingApi(
    initialPolicies: k8s.V1NetworkPolicy[] = [],
  ): {
    api: Partial<k8s.NetworkingV1Api>;
    policies: Map<string, k8s.V1NetworkPolicy>;
  } {
    const policies = new Map(
      initialPolicies.map((policy) => [policy.metadata?.name ?? "", policy]),
    );

    const api = {
      createNamespacedNetworkPolicy: vi.fn(
        async ({ body }: { body: k8s.V1NetworkPolicy }) => {
          const name = body.metadata?.name;
          if (!name) throw new Error("NetworkPolicy name is required");
          if (policies.has(name)) throw { statusCode: 409 };
          policies.set(name, structuredClone(body));
          return {};
        },
      ),
      replaceNamespacedNetworkPolicy: vi.fn(
        async ({ name, body }: { name: string; body: k8s.V1NetworkPolicy }) => {
          if (!policies.has(name)) throw { statusCode: 404 };
          policies.set(name, structuredClone(body));
          return {};
        },
      ),
      listNamespacedNetworkPolicy: vi.fn(
        async ({ labelSelector }: { labelSelector?: string }) => ({
          items: [...policies.values()].filter((policy) =>
            hasLabels(policy.metadata?.labels, labelSelector),
          ),
        }),
      ),
      deleteNamespacedNetworkPolicy: vi.fn(
        async ({ name }: { name: string }) => {
          if (!policies.delete(name)) throw { statusCode: 404 };
          return {};
        },
      ),
    };

    return { api, policies };
  }

  function makeStatefulCustomObjectsApi(params: {
    resource: {
      group: string;
      version: string;
      plural: string;
    };
    initialPolicies?: CustomPolicyObject[];
  }): {
    api: Partial<k8s.CustomObjectsApi>;
    policies: Map<string, CustomPolicyObject>;
  } {
    const policies = new Map(
      (params.initialPolicies ?? []).map((policy) => [
        policy.metadata?.name ?? "",
        policy,
      ]),
    );

    const api = {
      createNamespacedCustomObject: vi.fn(
        async ({ body }: { body: CustomPolicyObject }) => {
          const name = body.metadata?.name;
          if (!name) throw new Error("Custom policy name is required");
          if (policies.has(name)) throw { statusCode: 409 };
          policies.set(name, structuredClone(body));
          return {};
        },
      ),
      patchNamespacedCustomObject: vi.fn(
        async ({ name, body }: { name: string; body: CustomPolicyObject }) => {
          const existing = policies.get(name);
          if (!existing) throw { statusCode: 404 };
          policies.set(
            name,
            applyJsonMergePatch(existing, body) as CustomPolicyObject,
          );
          return {};
        },
      ),
      getNamespacedCustomObject: vi.fn(async ({ name }: { name: string }) => {
        const existing = policies.get(name);
        if (!existing) throw { statusCode: 404 };
        return structuredClone(existing);
      }),
      replaceNamespacedCustomObject: vi.fn(
        async ({ name, body }: { name: string; body: CustomPolicyObject }) => {
          if (!policies.has(name)) throw { statusCode: 404 };
          // Full replace: store the body wholesale, so keys absent from it
          // (a stale selector label) are dropped — unlike merge-patch.
          policies.set(name, structuredClone(body));
          return {};
        },
      ),
      listNamespacedCustomObject: vi.fn(
        async ({
          group,
          version,
          plural,
          labelSelector,
        }: {
          group: string;
          version: string;
          plural: string;
          labelSelector?: string;
        }) => {
          if (
            group !== params.resource.group ||
            version !== params.resource.version ||
            plural !== params.resource.plural
          ) {
            return { items: [] };
          }

          return {
            items: [...policies.values()].filter((policy) =>
              hasLabels(policy.metadata?.labels, labelSelector),
            ),
          };
        },
      ),
      deleteNamespacedCustomObject: vi.fn(
        async ({
          group,
          version,
          plural,
          name,
        }: {
          group: string;
          version: string;
          plural: string;
          name: string;
        }) => {
          if (
            group !== params.resource.group ||
            version !== params.resource.version ||
            plural !== params.resource.plural
          ) {
            throw { statusCode: 404 };
          }
          if (!policies.delete(name)) throw { statusCode: 404 };
          return {};
        },
      ),
    };

    return { api, policies };
  }

  /** RFC 7386 JSON merge patch: objects merge recursively, everything else replaces. */
  function applyJsonMergePatch(target: unknown, patch: unknown): unknown {
    if (
      patch === null ||
      typeof patch !== "object" ||
      Array.isArray(patch) ||
      target === null ||
      typeof target !== "object" ||
      Array.isArray(target)
    ) {
      return structuredClone(patch);
    }
    const result: Record<string, unknown> = {
      ...(target as Record<string, unknown>),
    };
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) {
        delete result[key];
      } else {
        result[key] = applyJsonMergePatch(result[key], value);
      }
    }
    return result;
  }

  function hasLabels(
    labels: Record<string, string> | undefined,
    selector: string | undefined,
  ): boolean {
    if (!selector) return true;
    if (!labels) return false;
    return selector.split(",").every((part) => {
      const [key, value] = part.split("=");
      return labels[key] === value;
    });
  }

  test("creates CiliumNetworkPolicy and removes Kubernetes NetworkPolicy when FQDN rules are available", async () => {
    const createNamespacedCustomObject = vi.fn().mockResolvedValue({});
    const deleteNamespacedCustomObject = vi
      .fn()
      .mockRejectedValue({ statusCode: 404 });
    const createNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});
    const deleteNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});

    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy,
        deleteNamespacedNetworkPolicy,
      } as unknown as k8s.NetworkingV1Api,
      k8sCustomObjectsApi: {
        createNamespacedCustomObject,
        deleteNamespacedCustomObject,
      } as unknown as k8s.CustomObjectsApi,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: true,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: false,
        provider: "cilium",
        supportsFqdn: true,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await deployment.applyK8sNetworkPolicy();

    expect(createNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        group: "cilium.io",
        version: "v2",
        namespace: "default",
        plural: "ciliumnetworkpolicies",
      }),
    );
    expect(createNamespacedNetworkPolicy).not.toHaveBeenCalled();
    expect(deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: "mcp-egress-mcp-mcp-test-server",
      namespace: "default",
    });
  });

  test("creates Kubernetes NetworkPolicy for CIDR-only restricted policies", async () => {
    const createNamespacedCustomObject = vi.fn().mockResolvedValue({});
    const deleteNamespacedCustomObject = vi
      .fn()
      .mockRejectedValue({ statusCode: 404 });
    const createNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});

    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy,
        deleteNamespacedNetworkPolicy: vi.fn().mockRejectedValue({
          statusCode: 404,
        }),
      } as unknown as k8s.NetworkingV1Api,
      k8sCustomObjectsApi: {
        createNamespacedCustomObject,
        deleteNamespacedCustomObject,
      } as unknown as k8s.CustomObjectsApi,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: false,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: false,
        provider: "kubernetes",
        supportsFqdn: false,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await deployment.applyK8sNetworkPolicy();

    expect(createNamespacedNetworkPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "default",
        body: expect.objectContaining({
          kind: "NetworkPolicy",
        }),
      }),
    );
    expect(createNamespacedCustomObject).not.toHaveBeenCalled();
  });

  test("throws a clear error when applying without the K8s networking API", async () => {
    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: false,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: false,
        provider: "kubernetes",
        supportsFqdn: false,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await expect(deployment.applyK8sNetworkPolicy()).rejects.toThrow(
      "Cannot apply network policy: K8s networking API not available",
    );
  });

  test("throws a clear error when applying FQDN policy without the K8s custom objects API", async () => {
    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
        deleteNamespacedNetworkPolicy: vi.fn().mockRejectedValue({
          statusCode: 404,
        }),
      } as unknown as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: true,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: false,
        provider: "cilium",
        supportsFqdn: true,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await expect(deployment.applyK8sNetworkPolicy()).rejects.toThrow(
      "Cannot apply network policy: K8s custom objects API not available",
    );
  });

  test("creates GKE FQDNNetworkPolicy alongside Kubernetes NetworkPolicy when GKE FQDN rules are available", async () => {
    const createNamespacedCustomObject = vi.fn().mockResolvedValue({});
    const deleteNamespacedCustomObject = vi
      .fn()
      .mockRejectedValue({ statusCode: 404 });
    const createNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});

    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy,
        deleteNamespacedNetworkPolicy: vi.fn().mockRejectedValue({
          statusCode: 404,
        }),
      } as unknown as k8s.NetworkingV1Api,
      k8sCustomObjectsApi: {
        createNamespacedCustomObject,
        deleteNamespacedCustomObject,
      } as unknown as k8s.CustomObjectsApi,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: false,
        gkeFqdnNetworkPolicy: true,
        awsApplicationNetworkPolicy: false,
        provider: "gke-fqdn",
        supportsFqdn: true,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await deployment.applyK8sNetworkPolicy();

    expect(createNamespacedNetworkPolicy).toHaveBeenCalledWith(
      expect.objectContaining({
        namespace: "default",
        body: expect.objectContaining({
          kind: "NetworkPolicy",
        }),
      }),
    );
    expect(createNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        group: "networking.gke.io",
        version: "v1alpha1",
        namespace: "default",
        plural: "fqdnnetworkpolicies",
      }),
    );
  });

  test("creates AWS ApplicationNetworkPolicy and removes Kubernetes NetworkPolicy when EKS Auto Mode FQDN rules are available", async () => {
    const createNamespacedCustomObject = vi.fn().mockResolvedValue({});
    const deleteNamespacedCustomObject = vi
      .fn()
      .mockRejectedValue({ statusCode: 404 });
    const createNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});
    const deleteNamespacedNetworkPolicy = vi.fn().mockResolvedValue({});

    const deployment = new K8sDeployment({
      mcpServer: makeNetworkPolicyTestServer(),
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sNetworkingApi: {
        createNamespacedNetworkPolicy,
        deleteNamespacedNetworkPolicy,
      } as unknown as k8s.NetworkingV1Api,
      k8sCustomObjectsApi: {
        createNamespacedCustomObject,
        deleteNamespacedCustomObject,
      } as unknown as k8s.CustomObjectsApi,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: {
        kubernetesNetworkPolicy: true,
        ciliumNetworkPolicy: false,
        gkeFqdnNetworkPolicy: false,
        awsApplicationNetworkPolicy: true,
        provider: "aws-application-network-policy",
        supportsFqdn: true,
        supportsHttpMethods: false,
        message: null,
        enforcementSource: "api-discovery",
        enforcementStatus: "unknown",
        probe: "absent",
        probedAt: null,
      },
    });

    await deployment.applyK8sNetworkPolicy();

    expect(createNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        group: "networking.k8s.aws",
        version: "v1alpha1",
        namespace: "default",
        plural: "applicationnetworkpolicies",
        body: expect.objectContaining({
          kind: "ApplicationNetworkPolicy",
        }),
      }),
    );
    expect(createNamespacedNetworkPolicy).not.toHaveBeenCalled();
    expect(deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: "mcp-egress-mcp-mcp-test-server",
      namespace: "default",
    });
  });

  test("updates an existing Kubernetes NetworkPolicy and cleans up stale duplicate managed policies", async () => {
    const policyName = "mcp-egress-mcp-mcp-test-server";
    const { api, policies } = makeStatefulNetworkingApi();
    const capabilities: K8sNetworkPolicyCapabilities = {
      kubernetesNetworkPolicy: true,
      ciliumNetworkPolicy: false,
      gkeFqdnNetworkPolicy: false,
      awsApplicationNetworkPolicy: false,
      provider: "kubernetes" as const,
      supportsFqdn: false,
      supportsHttpMethods: false,
      message: null,
      enforcementSource: "api-discovery",
      enforcementStatus: "unknown",
      probe: "absent",
      probedAt: null,
    };

    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    const stalePolicy = structuredClone(policies.get(policyName));
    expect(stalePolicy).toBeDefined();
    if (!stalePolicy?.metadata) throw new Error("expected policy metadata");
    stalePolicy.metadata.name = "mcp-egress-generated-stale";
    policies.set(stalePolicy.metadata.name, stalePolicy);

    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["198.51.100.0/24"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([policyName]);
    expect(api.replaceNamespacedNetworkPolicy).toHaveBeenCalledTimes(1);
    expect(api.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: "mcp-egress-generated-stale",
      namespace: "default",
    });
    expect(
      policies.get(policyName)?.metadata?.annotations?.[
        "archestra.io/network-policy-allowed-cidrs"
      ],
    ).toBe("198.51.100.0/24");
  });

  test("updates an existing AWS ApplicationNetworkPolicy in place and cleans up stale duplicate managed policies", async () => {
    const policyName = "mcp-egress-mcp-mcp-test-server";
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies } = makeStatefulCustomObjectsApi({
      resource: {
        group: "networking.k8s.aws",
        version: "v1alpha1",
        plural: "applicationnetworkpolicies",
      },
    });
    const coreApi = {
      readNamespacedService: vi.fn(async () => ({
        spec: { clusterIP: "172.20.0.10", clusterIPs: ["172.20.0.10"] },
      })),
    };
    const capabilities: K8sNetworkPolicyCapabilities = {
      kubernetesNetworkPolicy: true,
      ciliumNetworkPolicy: false,
      gkeFqdnNetworkPolicy: false,
      awsApplicationNetworkPolicy: true,
      provider: "aws-application-network-policy" as const,
      supportsFqdn: true,
      supportsHttpMethods: false,
      message: null,
      enforcementSource: "api-discovery",
      enforcementStatus: "unknown",
      probe: "absent",
      probedAt: null,
    };

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      coreApi: coreApi as unknown as Partial<k8s.CoreV1Api>,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    // Simulate a policy generated by an older release (no DNS bootstrap rule,
    // one domainNames entry per rule, plus a controller-owned finalizer).
    const existingPolicy = policies.get(policyName);
    expect(existingPolicy).toBeDefined();
    if (!existingPolicy?.metadata) throw new Error("expected policy metadata");
    existingPolicy.metadata.finalizers = ["networking.k8s.aws/anp-resources"];
    (existingPolicy as { spec?: Record<string, unknown> }).spec = {
      podSelector: existingPolicy.spec?.podSelector,
      policyTypes: ["Egress"],
      egress: [{ to: [{ domainNames: ["api.example.com"] }] }],
    };

    const stalePolicy = structuredClone(policies.get(policyName));
    expect(stalePolicy).toBeDefined();
    if (!stalePolicy?.metadata) throw new Error("expected policy metadata");
    stalePolicy.metadata.name = "mcp-egress-generated-stale";
    policies.set(stalePolicy.metadata.name, stalePolicy);

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      coreApi: coreApi as unknown as Partial<k8s.CoreV1Api>,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com", "cdn.example.com"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([policyName]);
    expect(
      customObjectsApi.replaceNamespacedCustomObject,
    ).toHaveBeenCalledTimes(1);
    expect(customObjectsApi.patchNamespacedCustomObject).not.toHaveBeenCalled();
    expect(customObjectsApi.deleteNamespacedCustomObject).toHaveBeenCalledWith({
      group: "networking.k8s.aws",
      version: "v1alpha1",
      namespace: "default",
      plural: "applicationnetworkpolicies",
      name: "mcp-egress-generated-stale",
    });

    const updatedPolicy = policies.get(policyName);
    expect(updatedPolicy?.metadata?.annotations).toMatchObject({
      "archestra.io/network-policy-allowed-domains":
        "api.example.com,cdn.example.com",
      "archestra.io/network-policy-cluster-dns": "172.20.0.10",
    });
    // The improper egress rules are rewritten with the DNS bootstrap rule and
    // a single consolidated domainNames list, without touching the finalizer.
    expect(
      (updatedPolicy as { spec?: { egress?: unknown } }).spec?.egress,
    ).toEqual([
      {
        to: [{ ipBlock: { cidr: "172.20.0.10/32" } }],
        ports: [
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ],
      },
      { to: [{ domainNames: ["api.example.com", "cdn.example.com"] }] },
    ]);
    expect(updatedPolicy?.metadata?.finalizers).toEqual([
      "networking.k8s.aws/anp-resources",
    ]);
  });

  test("updates an existing CiliumNetworkPolicy and cleans up stale duplicate managed policies", async () => {
    const policyName = "mcp-egress-mcp-mcp-test-server";
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies } = makeStatefulCustomObjectsApi({
      resource: {
        group: "cilium.io",
        version: "v2",
        plural: "ciliumnetworkpolicies",
      },
    });
    const capabilities: K8sNetworkPolicyCapabilities = {
      kubernetesNetworkPolicy: true,
      ciliumNetworkPolicy: true,
      gkeFqdnNetworkPolicy: false,
      awsApplicationNetworkPolicy: false,
      provider: "cilium" as const,
      supportsFqdn: true,
      supportsHttpMethods: false,
      message: null,
      enforcementSource: "api-discovery",
      enforcementStatus: "unknown",
      probe: "absent",
      probedAt: null,
    };

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    const stalePolicy = structuredClone(policies.get(policyName));
    expect(stalePolicy).toBeDefined();
    if (!stalePolicy?.metadata) throw new Error("expected policy metadata");
    stalePolicy.metadata.name = "mcp-egress-generated-stale";
    policies.set(stalePolicy.metadata.name, stalePolicy);

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com", "*.example.org"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([policyName]);
    expect(
      customObjectsApi.replaceNamespacedCustomObject,
    ).toHaveBeenCalledTimes(1);
    expect(customObjectsApi.patchNamespacedCustomObject).not.toHaveBeenCalled();
    expect(customObjectsApi.deleteNamespacedCustomObject).toHaveBeenCalledWith({
      group: "cilium.io",
      version: "v2",
      namespace: "default",
      plural: "ciliumnetworkpolicies",
      name: "mcp-egress-generated-stale",
    });
    expect(
      policies.get(policyName)?.metadata?.annotations?.[
        "archestra.io/network-policy-allowed-domains"
      ],
    ).toBe("api.example.com,*.example.org");
  });

  test("updates GKE FQDNNetworkPolicy while keeping the desired Kubernetes NetworkPolicy and cleaning stale duplicates", async () => {
    const policyName = "mcp-egress-mcp-mcp-test-server";
    const { api: networkingApi, policies: kubernetesPolicies } =
      makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: gkePolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "networking.gke.io",
          version: "v1alpha1",
          plural: "fqdnnetworkpolicies",
        },
      });
    const capabilities: K8sNetworkPolicyCapabilities = {
      kubernetesNetworkPolicy: true,
      ciliumNetworkPolicy: false,
      gkeFqdnNetworkPolicy: true,
      awsApplicationNetworkPolicy: false,
      provider: "gke-fqdn" as const,
      supportsFqdn: true,
      supportsHttpMethods: false,
      message: null,
      enforcementSource: "api-discovery",
      enforcementStatus: "unknown",
      probe: "absent",
      probedAt: null,
    };

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com"],
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    const staleKubernetesPolicy = structuredClone(
      kubernetesPolicies.get(policyName),
    );
    expect(staleKubernetesPolicy).toBeDefined();
    if (!staleKubernetesPolicy?.metadata) {
      throw new Error("expected Kubernetes policy metadata");
    }
    staleKubernetesPolicy.metadata.name = "mcp-egress-generated-stale-k8s";
    kubernetesPolicies.set(
      staleKubernetesPolicy.metadata.name,
      staleKubernetesPolicy,
    );

    const staleGkePolicy = structuredClone(gkePolicies.get(policyName));
    expect(staleGkePolicy).toBeDefined();
    if (!staleGkePolicy?.metadata) {
      throw new Error("expected GKE policy metadata");
    }
    staleGkePolicy.metadata.name = "mcp-egress-generated-stale-gke";
    gkePolicies.set(staleGkePolicy.metadata.name, staleGkePolicy);

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedDomains: ["api.example.com", "cdn.example.com"],
        allowedCidrs: ["198.51.100.0/24"],
      }),
      networkPolicyCapabilities: capabilities,
    }).applyK8sNetworkPolicy();

    expect([...kubernetesPolicies.keys()]).toEqual([policyName]);
    expect([...gkePolicies.keys()]).toEqual([policyName]);
    expect(networkingApi.replaceNamespacedNetworkPolicy).toHaveBeenCalledTimes(
      1,
    );
    expect(
      customObjectsApi.replaceNamespacedCustomObject,
    ).toHaveBeenCalledTimes(1);
    expect(customObjectsApi.patchNamespacedCustomObject).not.toHaveBeenCalled();
    expect(networkingApi.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: "mcp-egress-generated-stale-k8s",
      namespace: "default",
    });
    expect(customObjectsApi.deleteNamespacedCustomObject).toHaveBeenCalledWith({
      group: "networking.gke.io",
      version: "v1alpha1",
      namespace: "default",
      plural: "fqdnnetworkpolicies",
      name: "mcp-egress-generated-stale-gke",
    });
    expect(
      gkePolicies.get(policyName)?.metadata?.annotations?.[
        "archestra.io/network-policy-allowed-domains"
      ],
    ).toBe("api.example.com,cdn.example.com");
  });

  test("deleting managed network policy also cleans up stale duplicate managed policies", async () => {
    const policyName = "mcp-egress-mcp-mcp-test-server";
    const { api: networkingApi, policies } = makeStatefulNetworkingApi();
    const capabilities: K8sNetworkPolicyCapabilities = {
      kubernetesNetworkPolicy: true,
      ciliumNetworkPolicy: false,
      gkeFqdnNetworkPolicy: false,
      awsApplicationNetworkPolicy: false,
      provider: "kubernetes" as const,
      supportsFqdn: false,
      supportsHttpMethods: false,
      message: null,
      enforcementSource: "api-discovery",
      enforcementStatus: "unknown",
      probe: "absent",
      probedAt: null,
    };

    const deployment = makeNetworkPolicyDeployment({
      networkingApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: capabilities,
    });
    await deployment.applyK8sNetworkPolicy();

    const stalePolicy = structuredClone(policies.get(policyName));
    expect(stalePolicy).toBeDefined();
    if (!stalePolicy?.metadata) throw new Error("expected policy metadata");
    stalePolicy.metadata.name = "mcp-egress-generated-stale";
    policies.set(stalePolicy.metadata.name, stalePolicy);

    await deployment.deleteK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([]);
    expect(networkingApi.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: policyName,
      namespace: "default",
    });
    expect(networkingApi.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: "mcp-egress-generated-stale",
      namespace: "default",
    });
  });

  const PLAIN_CAPS: K8sNetworkPolicyCapabilities = {
    kubernetesNetworkPolicy: true,
    ciliumNetworkPolicy: false,
    gkeFqdnNetworkPolicy: false,
    awsApplicationNetworkPolicy: false,
    provider: "kubernetes" as const,
    supportsFqdn: false,
    supportsHttpMethods: false,
    message: null,
    enforcementSource: "api-discovery",
    enforcementStatus: "unknown",
    probe: "absent",
    probedAt: null,
  };
  const AWS_CAPS: K8sNetworkPolicyCapabilities = {
    kubernetesNetworkPolicy: true,
    ciliumNetworkPolicy: false,
    gkeFqdnNetworkPolicy: false,
    awsApplicationNetworkPolicy: true,
    provider: "aws-application-network-policy" as const,
    supportsFqdn: true,
    supportsHttpMethods: false,
    message: null,
    enforcementSource: "api-discovery",
    enforcementStatus: "unknown",
    probe: "absent",
    probedAt: null,
  };
  const CILIUM_CAPS: K8sNetworkPolicyCapabilities = {
    kubernetesNetworkPolicy: true,
    ciliumNetworkPolicy: true,
    gkeFqdnNetworkPolicy: false,
    awsApplicationNetworkPolicy: false,
    provider: "cilium" as const,
    supportsFqdn: true,
    supportsHttpMethods: false,
    message: null,
    enforcementSource: "api-discovery",
    enforcementStatus: "unknown",
    probe: "absent",
    probedAt: null,
  };
  const POLICY_NAME = "mcp-egress-mcp-mcp-test-server";
  const DNS_PORTS = [
    { protocol: "UDP", port: 53 },
    { protocol: "TCP", port: 53 },
  ];
  const FLOOR_PUBLIC_EGRESS = [
    {
      to: [
        {
          ipBlock: {
            cidr: "0.0.0.0/0",
            except: [
              "10.0.0.0/8",
              "172.16.0.0/12",
              "192.168.0.0/16",
              "169.254.0.0/16",
              "100.64.0.0/10",
              "127.0.0.0/8",
              "0.0.0.0/8",
              "168.63.129.16/32",
            ],
          },
        },
      ],
    },
    {
      to: [
        {
          ipBlock: {
            cidr: "::/0",
            except: ["::1/128", "fc00::/7", "fe80::/10", "64:ff9b::/96"],
          },
        },
      ],
    },
  ];
  // Plain NetworkPolicy floor: DNS to the kube-dns pods by label (DNAT-proof),
  // not the resolver ClusterIP.
  const PLAIN_FLOOR_EGRESS = [
    {
      to: [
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
      ],
      ports: DNS_PORTS,
    },
    ...FLOOR_PUBLIC_EGRESS,
  ];
  // Without a known resolver, AWS keeps the public floor without adding DNS
  // access to private destinations.
  const AWS_FLOOR_EGRESS = FLOOR_PUBLIC_EGRESS;

  test("applies the SSRF floor as a plain NetworkPolicy for an unrestricted policy", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    const policy = policies.get(POLICY_NAME);
    expect(policy?.spec?.policyTypes).toEqual(["Egress"]);
    expect(policy?.spec?.egress).toEqual(PLAIN_FLOOR_EGRESS);
  });

  test("applies explicit CIDR exceptions on top of the unrestricted floor", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({
        egressMode: "unrestricted",
        allowedCidrs: ["10.20.0.0/16"],
      }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    const egress = policies.get(POLICY_NAME)?.spec?.egress ?? [];
    const publicRule = egress.find(
      (rule) => rule.to?.[0]?.ipBlock?.cidr === "0.0.0.0/0",
    );
    expect(publicRule?.to?.[0]?.ipBlock?.except).toContain("10.0.0.0/8");
    expect(egress).toContainEqual({
      to: [{ ipBlock: { cidr: "10.20.0.0/16" } }],
    });
  });

  test("per-pod policy selector keys on app + mcp-server-id only, never the per-install name", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    const selector = policies.get(POLICY_NAME)?.spec?.podSelector?.matchLabels;
    expect(selector).toEqual({
      app: "mcp-server",
      "mcp-server-id": "test-server-id",
    });
    // mcp-server-name is per-install; including it in the AND-semantics selector
    // makes a multitenant policy select zero pods.
    expect(selector).not.toHaveProperty("mcp-server-name");
  });

  test("multitenant per-pod policy selects on the catalog-stable id, matching the shared pod", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
      multitenant: true,
    }).applyK8sNetworkPolicy();

    const selector = [...policies.values()][0]?.spec?.podSelector?.matchLabels;
    expect(selector).toEqual({
      app: "mcp-server",
      "mcp-server-id": "test-catalog-id",
    });
    expect(selector).not.toHaveProperty("mcp-server-name");
  });

  test("applies the SSRF floor for a built-in (null) policy — the case the union bug silently opened", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    expect(policies.get(POLICY_NAME)?.spec?.egress).toEqual(PLAIN_FLOOR_EGRESS);
  });

  test("emits the floor as an ApplicationNetworkPolicy on AWS and removes the plain NetworkPolicy", async () => {
    const { api: networkingApi, policies: kubernetesPolicies } =
      makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: anpPolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "networking.k8s.aws",
          version: "v1alpha1",
          plural: "applicationnetworkpolicies",
        },
      });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    const anp = anpPolicies.get(POLICY_NAME);
    expect((anp as { kind?: string })?.kind).toBe("ApplicationNetworkPolicy");
    expect(anp?.spec?.egress).toEqual(AWS_FLOOR_EGRESS);
    expect(networkingApi.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: POLICY_NAME,
      namespace: "default",
    });
    expect([...kubernetesPolicies.keys()]).not.toContain(POLICY_NAME);
  });

  test("full-replaces a custom policy on conflict, stripping a stale selector label a merge-patch would keep", async () => {
    const staleAnp: CustomPolicyObject = {
      metadata: {
        name: POLICY_NAME,
        resourceVersion: "42",
        finalizers: ["some-controller/finalizer"],
      },
      spec: {
        podSelector: {
          matchLabels: {
            app: "mcp-server",
            "mcp-server-id": "test-server-id",
            // A stale per-install label the full replace must strip.
            "mcp-server-name": "stale-name",
          },
        },
        policyTypes: ["Egress"],
        egress: [],
      },
    };
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies } = makeStatefulCustomObjectsApi({
      resource: {
        group: "networking.k8s.aws",
        version: "v1alpha1",
        plural: "applicationnetworkpolicies",
      },
      initialPolicies: [staleAnp],
    });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    const selector = (
      policies.get(POLICY_NAME)?.spec as
        | { podSelector?: { matchLabels?: Record<string, string> } }
        | undefined
    )?.podSelector?.matchLabels;
    // The full replace dropped the stale mcp-server-name a merge-patch would keep.
    expect(selector).toEqual({
      app: "mcp-server",
      "mcp-server-id": "test-server-id",
    });
    expect(customObjectsApi.patchNamespacedCustomObject).not.toHaveBeenCalled();
    // The replace carried the live resourceVersion + finalizers.
    expect(customObjectsApi.replaceNamespacedCustomObject).toHaveBeenCalledWith(
      expect.objectContaining({
        body: expect.objectContaining({
          metadata: expect.objectContaining({
            resourceVersion: "42",
            finalizers: ["some-controller/finalizer"],
          }),
        }),
      }),
    );
  });

  test("retries the custom-policy replace on a resourceVersion conflict (409) between GET and PUT", async () => {
    const existingAnp: CustomPolicyObject = {
      metadata: { name: POLICY_NAME, resourceVersion: "1" },
      spec: {
        podSelector: {
          matchLabels: { app: "mcp-server", "mcp-server-id": "test-server-id" },
        },
        policyTypes: ["Egress"],
        egress: [],
      },
    };
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies } = makeStatefulCustomObjectsApi({
      resource: {
        group: "networking.k8s.aws",
        version: "v1alpha1",
        plural: "applicationnetworkpolicies",
      },
      initialPolicies: [existingAnp],
    });
    // First PUT loses the resourceVersion race (a controller bumped it); the
    // retry re-reads and succeeds.
    (
      customObjectsApi.replaceNamespacedCustomObject as ReturnType<typeof vi.fn>
    ).mockRejectedValueOnce({ statusCode: 409 });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    // Re-read then re-PUT on the conflict — 2 GETs, 2 replaces, no throw.
    expect(customObjectsApi.getNamespacedCustomObject).toHaveBeenCalledTimes(2);
    expect(
      customObjectsApi.replaceNamespacedCustomObject,
    ).toHaveBeenCalledTimes(2);
    expect(policies.get(POLICY_NAME)?.spec).toBeDefined();
  });

  test("emits a restricted CIDR-only allow-list as an ApplicationNetworkPolicy on AWS", async () => {
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: anpPolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "networking.k8s.aws",
          version: "v1alpha1",
          plural: "applicationnetworkpolicies",
        },
      });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    const anp = anpPolicies.get(POLICY_NAME);
    expect((anp as { kind?: string })?.kind).toBe("ApplicationNetworkPolicy");
    const egress = (anp?.spec?.egress ?? []) as Array<{
      to?: Array<{ ipBlock?: { cidr?: string } }>;
    }>;
    expect(
      egress.some((rule) =>
        rule.to?.some((peer) => peer.ipBlock?.cidr === "203.0.113.0/24"),
      ),
    ).toBe(true);
  });

  test("emits off as a deny-all ApplicationNetworkPolicy on AWS, not an unenforced plain NetworkPolicy", async () => {
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: anpPolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "networking.k8s.aws",
          version: "v1alpha1",
          plural: "applicationnetworkpolicies",
        },
      });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "off" }),
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    const anp = anpPolicies.get(POLICY_NAME);
    expect((anp as { kind?: string })?.kind).toBe("ApplicationNetworkPolicy");
    expect(anp?.spec?.egress).toEqual([]);
    expect(networkingApi.deleteNamespacedNetworkPolicy).toHaveBeenCalledWith({
      name: POLICY_NAME,
      namespace: "default",
    });
  });

  test("emits the unrestricted floor as a plain NetworkPolicy on Cilium, not a CiliumNetworkPolicy", async () => {
    const { api: networkingApi, policies } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: ciliumPolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "cilium.io",
          version: "v2",
          plural: "ciliumnetworkpolicies",
        },
      });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: CILIUM_CAPS,
    }).applyK8sNetworkPolicy();

    expect(policies.get(POLICY_NAME)?.spec?.egress).toEqual(PLAIN_FLOOR_EGRESS);
    expect(ciliumPolicies.has(POLICY_NAME)).toBe(false);
  });

  test("emits the floor as an ApplicationNetworkPolicy for a built-in (null) policy on AWS", async () => {
    const { api: networkingApi } = makeStatefulNetworkingApi();
    const { api: customObjectsApi, policies: anpPolicies } =
      makeStatefulCustomObjectsApi({
        resource: {
          group: "networking.k8s.aws",
          version: "v1alpha1",
          plural: "applicationnetworkpolicies",
        },
      });

    await makeNetworkPolicyDeployment({
      networkingApi,
      customObjectsApi,
      effectiveNetworkPolicy: { source: "built_in", policy: null },
      networkPolicyCapabilities: AWS_CAPS,
    }).applyK8sNetworkPolicy();

    const anp = anpPolicies.get(POLICY_NAME);
    expect((anp as { kind?: string })?.kind).toBe("ApplicationNetworkPolicy");
    expect(anp?.spec?.egress).toEqual(AWS_FLOOR_EGRESS);
  });

  test("reconciles in place when relaxing from a restricted policy to the unrestricted floor", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({
        allowedCidrs: ["203.0.113.0/24"],
      }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();
    expect(policies.get(POLICY_NAME)?.spec?.egress).not.toEqual(
      PLAIN_FLOOR_EGRESS,
    );

    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([POLICY_NAME]);
    expect(policies.get(POLICY_NAME)?.spec?.egress).toEqual(PLAIN_FLOOR_EGRESS);
  });

  test("reconciles in place when tightening from the unrestricted floor to off (deny-all)", async () => {
    const { api, policies } = makeStatefulNetworkingApi();
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();
    expect(policies.get(POLICY_NAME)?.spec?.egress).toEqual(PLAIN_FLOOR_EGRESS);

    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "off" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    expect([...policies.keys()]).toEqual([POLICY_NAME]);
    expect(policies.get(POLICY_NAME)?.spec?.egress).toEqual([]);
  });

  test("the namespace default-deny baseline survives per-pod policy cleanup", async () => {
    const baseline = buildEgressBaselineNetworkPolicy({
      name: "mcp-server-egress-baseline",
      labels: {
        "app.kubernetes.io/managed-by": "archestra",
        "archestra.io/resource": "mcp-egress-baseline",
      },
    });
    const { api, policies } = makeStatefulNetworkingApi([baseline]);

    // Applying a per-pod floor runs cleanupStaleManagedNetworkPolicies over the
    // namespace; the baseline's distinct resource label and broad app-only
    // selector must keep it out of that sweep.
    await makeNetworkPolicyDeployment({
      networkingApi: api,
      effectiveNetworkPolicy: makeNetworkPolicy({ egressMode: "unrestricted" }),
      networkPolicyCapabilities: PLAIN_CAPS,
    }).applyK8sNetworkPolicy();

    expect(policies.get("mcp-server-egress-baseline")).toBeDefined();
    expect(api.deleteNamespacedNetworkPolicy).not.toHaveBeenCalledWith(
      expect.objectContaining({ name: "mcp-server-egress-baseline" }),
    );
  });
});

describe("K8sDeployment.removeDeployment", () => {
  function createK8sDeploymentWithMockedApis(
    mockK8sApi: Partial<k8s.CoreV1Api>,
    mockK8sAppsApi: Partial<k8s.AppsV1Api>,
    mockK8sNetworkingApi: Partial<k8s.NetworkingV1Api> = {
      deleteNamespacedNetworkPolicy: vi.fn().mockResolvedValue({}),
    },
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: mockK8sAppsApi as k8s.AppsV1Api,
      k8sNetworkingApi: mockK8sNetworkingApi as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("removes deployment, service, and secret", async () => {
    const mockDeleteDeployment = vi.fn().mockResolvedValue({});
    const mockDeleteService = vi.fn().mockResolvedValue({});
    const mockDeleteSecret = vi.fn().mockResolvedValue({});
    const mockListSecret = vi.fn().mockResolvedValue({ items: [] });

    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
      deleteNamespacedSecret: mockDeleteSecret,
      listNamespacedSecret: mockListSecret,
    };
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis(
      mockK8sApi,
      mockK8sAppsApi,
    );
    await k8sDeployment.removeDeployment();

    // Should call all three delete operations
    expect(mockDeleteDeployment).toHaveBeenCalledWith({
      name: "mcp-test-server",
      namespace: "default",
    });
    expect(mockDeleteService).toHaveBeenCalledWith({
      name: "mcp-test-server-service",
      namespace: "default",
    });
    expect(mockDeleteSecret).toHaveBeenCalledWith({
      name: "mcp-server-test-server-id-secrets",
      namespace: "default",
    });
  });

  test("handles missing resources gracefully during removal", async () => {
    const notFoundError = { statusCode: 404, message: "Not found" };
    const mockDeleteDeployment = vi.fn().mockResolvedValue({});
    const mockDeleteService = vi.fn().mockRejectedValue(notFoundError);
    const mockDeleteSecret = vi.fn().mockRejectedValue(notFoundError);
    const mockListSecret = vi.fn().mockResolvedValue({ items: [] });

    const mockK8sApi = {
      deleteNamespacedService: mockDeleteService,
      deleteNamespacedSecret: mockDeleteSecret,
      listNamespacedSecret: mockListSecret,
    };
    const mockK8sAppsApi = {
      deleteNamespacedDeployment: mockDeleteDeployment,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApis(
      mockK8sApi,
      mockK8sAppsApi,
    );

    // Should not throw - 404s are handled gracefully
    await expect(k8sDeployment.removeDeployment()).resolves.toBeUndefined();
  });
});

describe("K8sDeployment.statusSummary", () => {
  function createK8sDeploymentInstance(): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "test-namespace",
      catalogItem: null,
    });
  }

  test("returns correct status summary for not_created state", () => {
    const k8sDeployment = createK8sDeploymentInstance();

    const summary = k8sDeployment.statusSummary;

    expect(summary.state).toBe("not_created");
    expect(summary.message).toBe("Deployment not created");
    expect(summary.error).toBeNull();
    expect(summary.serverName).toBe("test-server");
    expect(summary.deploymentName).toBe("mcp-test-server");
    expect(summary.namespace).toBe("test-namespace");
  });
});

describe("K8sDeployment.containerName", () => {
  test("returns the deployment name", () => {
    const mockMcpServer = {
      id: "test-server-id",
      name: "my-server",
      catalogId: "test-catalog-id",
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });

    expect(k8sDeployment.containerName).toBe("mcp-my-server");
  });
});

describe("K8sDeployment.k8sNamespace", () => {
  test("returns the configured namespace", () => {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "custom-namespace",
      catalogItem: null,
    });

    expect(k8sDeployment.k8sNamespace).toBe("custom-namespace");
  });
});

describe("K8sDeployment.k8sDeploymentName", () => {
  test("returns the deployment name", () => {
    const mockMcpServer = {
      id: "test-server-id",
      name: "my-mcp-server",
      catalogId: "test-catalog-id",
    } as McpServer;

    const k8sDeployment = new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });

    expect(k8sDeployment.k8sDeploymentName).toBe("mcp-my-mcp-server");
  });
});

describe("K8sDeployment.generateDeploymentSpec platform credentials", () => {
  const PLATFORM_POD = {
    spec: {
      serviceAccountName: "archestra-platform",
      containers: [
        {
          name: "archestra-platform",
          env: [
            {
              name: "ARCHESTRA_AUTH_SECRET",
              valueFrom: {
                secretKeyRef: { name: "archestra-platform-auth", key: "a" },
              },
            },
          ],
        },
      ],
    },
  };

  beforeEach(async () => {
    resetPlatformNodeSelectorCache();
    vi.stubEnv("POD_NAME", "archestra-platform-0");
    // The Kubernetes API is the boundary: serve the platform pod.
    await fetchPlatformCredentials(
      {
        readNamespacedPod: vi.fn().mockResolvedValue(PLATFORM_POD),
      } as unknown as k8s.CoreV1Api,
      "archestra",
    );
  });

  afterEach(() => {
    resetPlatformNodeSelectorCache();
  });

  function deploymentFor(
    catalogItem: Partial<InternalMcpCatalog>,
    environmentValues?: Record<string, string>,
  ) {
    return new K8sDeployment({
      mcpServer: {
        id: "guarded-server-id",
        name: "guarded-server",
        catalogId: "guarded-catalog",
      } as McpServer,
      k8sApi: {} as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "archestra",
      catalogItem: catalogItem as InternalMcpCatalog,
      environmentValues,
    });
  }

  test("retries the platform pod read after a failure instead of caching it", async () => {
    resetPlatformNodeSelectorCache();
    const readNamespacedPod = vi
      .fn()
      .mockRejectedValueOnce(new Error("apiserver unavailable"))
      .mockResolvedValueOnce(PLATFORM_POD);
    const k8sApi = { readNamespacedPod } as unknown as k8s.CoreV1Api;

    expect(await fetchPlatformCredentials(k8sApi, "archestra")).toBeNull();
    const credentials = await fetchPlatformCredentials(k8sApi, "archestra");

    expect(readNamespacedPod).toHaveBeenCalledTimes(2);
    expect(credentials?.secrets.has("archestra-platform-auth")).toBe(true);
  });

  test("refuses a stored spec that runs as the platform service account", () => {
    const localConfig = {
      command: "node",
      serviceAccount: "archestra-platform",
    };
    const deployment = deploymentFor({ localConfig });

    expect(() =>
      deployment.generateDeploymentSpec(
        "test:latest",
        localConfig,
        false,
        8080,
      ),
    ).toThrow(McpServerDeploymentFailedError);
  });

  test("catches a platform Secret chosen through an install-time value", () => {
    // At save time the name is a placeholder; only the resolved spec shows it.
    const localConfig = {
      command: "node",
      environment: [
        {
          key: "SECRET_NAME",
          type: "plain_text" as const,
          promptOnInstallation: true,
          required: false,
          description: "",
        },
      ],
    };
    const deployment = deploymentFor(
      {
        localConfig,
        deploymentSpecYaml: `apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
          envFrom:
            - secretRef:
                name: \${env.SECRET_NAME}
`,
      },
      { SECRET_NAME: "archestra-platform-auth" },
    );

    expect(() =>
      deployment.generateDeploymentSpec(
        "test:latest",
        localConfig,
        false,
        8080,
      ),
    ).toThrow(/Secret "archestra-platform-auth"/);
  });

  test("deploys a spec that mounts only the server's own Secret", () => {
    const localConfig = { command: "node" };
    const deployment = deploymentFor({
      localConfig,
      deploymentSpecYaml: `apiVersion: apps/v1
kind: Deployment
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: test:latest
      volumes:
        - name: own
          secret:
            secretName: \${archestra.secret_name}
`,
    });

    const spec = deployment.generateDeploymentSpec(
      "test:latest",
      localConfig,
      false,
      8080,
    );
    expect(spec.spec?.template.spec?.volumes).toEqual([
      {
        name: "own",
        secret: { secretName: "mcp-server-guarded-server-id-secrets" },
      },
    ]);
  });
});

// Shared pod-lookup + caching tests (uses nodeSelector fetcher as representative)
describe("createPlatformPodSpecFetcher (shared pod-lookup logic)", () => {
  test.beforeEach(() => {
    resetPlatformNodeSelectorCache();
  });

  test("looks up pod by POD_NAME env var", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-abc123";

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        nodeSelector: {
          "karpenter.sh/nodepool": "general-purpose",
          "kubernetes.io/os": "linux",
        },
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "default");

    expect(result).toEqual({
      "karpenter.sh/nodepool": "general-purpose",
      "kubernetes.io/os": "linux",
    });

    expect(mockReadPod).toHaveBeenCalledWith({
      name: "archestra-platform-abc123",
      namespace: "default",
    });

    process.env.POD_NAME = originalPodName;
  });

  test("ignores HOSTNAME when not running in-cluster (only uses POD_NAME)", async () => {
    const originalConfig =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;
    const originalPodName = process.env.POD_NAME;
    const originalHostname = process.env.HOSTNAME;

    try {
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster = false;
      delete process.env.POD_NAME;
      process.env.HOSTNAME = "b960428dea4c"; // Docker container ID

      const mockListPods = vi.fn().mockResolvedValue({
        items: [], // No pods found via label selector
      });

      const mockK8sApi = {
        listNamespacedPod: mockListPods,
      } as unknown as k8s.CoreV1Api;

      const result = await fetchPlatformPodNodeSelector(mockK8sApi, "test-ns");

      // Should fall back to label selector (not try to read pod by HOSTNAME)
      expect(result).toBeNull();
      expect(mockListPods).toHaveBeenCalledWith({
        namespace: "test-ns",
        labelSelector: "app.kubernetes.io/name=archestra-platform",
      });
    } finally {
      process.env.POD_NAME = originalPodName;
      process.env.HOSTNAME = originalHostname;
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
        originalConfig;
    }
  });

  test("uses HOSTNAME as fallback when running in-cluster", async () => {
    const originalConfig =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;
    const originalPodName = process.env.POD_NAME;
    const originalHostname = process.env.HOSTNAME;

    try {
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster = true;
      delete process.env.POD_NAME;
      process.env.HOSTNAME = "archestra-platform-xyz789";

      const mockReadPod = vi.fn().mockResolvedValue({
        spec: {
          nodeSelector: {
            "node.kubernetes.io/instance-type": "m5.large",
          },
        },
      });

      const mockK8sApi = {
        readNamespacedPod: mockReadPod,
      } as unknown as k8s.CoreV1Api;

      const result = await fetchPlatformPodNodeSelector(mockK8sApi, "test-ns");

      expect(result).toEqual({
        "node.kubernetes.io/instance-type": "m5.large",
      });
      expect(mockReadPod).toHaveBeenCalledWith({
        name: "archestra-platform-xyz789",
        namespace: "test-ns",
      });
    } finally {
      process.env.POD_NAME = originalPodName;
      process.env.HOSTNAME = originalHostname;
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
        originalConfig;
    }
  });

  test("returns null when pod has no matching spec field", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-no-selector";

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        containers: [{ name: "archestra" }],
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "default");

    expect(result).toBeNull();

    process.env.POD_NAME = originalPodName;
  });

  test("falls back to label selector when POD_NAME/HOSTNAME not set", async () => {
    const originalPodName = process.env.POD_NAME;
    const originalHostname = process.env.HOSTNAME;
    delete process.env.POD_NAME;
    delete process.env.HOSTNAME;

    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "archestra-platform-abc" },
          status: { phase: "Running" },
          spec: {
            nodeSelector: {
              "karpenter.sh/nodepool": "platform-pool",
            },
          },
        },
      ],
    });

    const mockK8sApi = {
      listNamespacedPod: mockListPods,
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "archestra");

    expect(result).toEqual({
      "karpenter.sh/nodepool": "platform-pool",
    });

    expect(mockListPods).toHaveBeenCalledWith({
      namespace: "archestra",
      labelSelector: "app.kubernetes.io/name=archestra-platform",
    });

    process.env.POD_NAME = originalPodName;
    process.env.HOSTNAME = originalHostname;
  });

  test("returns null when no platform pods found via label selector", async () => {
    const originalPodName = process.env.POD_NAME;
    const originalHostname = process.env.HOSTNAME;
    delete process.env.POD_NAME;
    delete process.env.HOSTNAME;

    const mockListPods = vi.fn().mockResolvedValue({
      items: [],
    });

    const mockK8sApi = {
      listNamespacedPod: mockListPods,
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "default");

    expect(result).toBeNull();

    process.env.POD_NAME = originalPodName;
    process.env.HOSTNAME = originalHostname;
  });

  test("caches result after first call (only one API call)", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-cached";

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        nodeSelector: {
          cached: "value",
        },
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    const result1 = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(result1).toEqual({ cached: "value" });
    expect(mockReadPod).toHaveBeenCalledTimes(1);

    const result2 = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(result2).toEqual({ cached: "value" });
    expect(mockReadPod).toHaveBeenCalledTimes(1);

    process.env.POD_NAME = originalPodName;
  });

  test("returns null and caches on API error", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-error";

    const mockReadPod = vi
      .fn()
      .mockRejectedValue(new Error("API connection failed"));

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(result).toBeNull();

    const result2 = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(result2).toBeNull();
    expect(mockReadPod).toHaveBeenCalledTimes(1);

    process.env.POD_NAME = originalPodName;
  });

  test("getCached returns null before any fetch", () => {
    expect(getCachedPlatformNodeSelector()).toBeNull();
  });

  test("getCached returns value after fetch", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "test-pod";

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        nodeSelector: {
          "test-key": "test-value",
        },
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    await fetchPlatformPodNodeSelector(mockK8sApi, "default");

    expect(getCachedPlatformNodeSelector()).toEqual({
      "test-key": "test-value",
    });

    process.env.POD_NAME = originalPodName;
  });

  test("resetCache clears cached value", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "test-pod";

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        nodeSelector: {
          "before-reset": "value",
        },
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(getCachedPlatformNodeSelector()).toEqual({
      "before-reset": "value",
    });

    resetPlatformNodeSelectorCache();

    expect(getCachedPlatformNodeSelector()).toBeNull();

    process.env.POD_NAME = originalPodName;
  });

  test("both fetchers share a single pod API call", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-shared";

    // Reset both caches to ensure clean state
    resetPlatformNodeSelectorCache();
    resetPlatformTolerationsCache();

    const mockReadPod = vi.fn().mockResolvedValue({
      spec: {
        nodeSelector: { "karpenter.sh/nodepool": "shared-pool" },
        tolerations: [
          {
            key: "dedicated",
            operator: "Equal",
            value: "platform",
            effect: "NoSchedule",
          },
        ],
      },
    });

    const mockK8sApi = {
      readNamespacedPod: mockReadPod,
    } as unknown as k8s.CoreV1Api;

    // Fetch nodeSelector first — triggers the shared pod lookup
    const ns = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(ns).toEqual({ "karpenter.sh/nodepool": "shared-pool" });
    expect(mockReadPod).toHaveBeenCalledTimes(1);

    // Fetch tolerations — should reuse the cached pod spec, no additional API call
    const tol = await fetchPlatformPodTolerations(mockK8sApi, "default");
    expect(tol).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ]);
    expect(mockReadPod).toHaveBeenCalledTimes(1); // Still only one call

    process.env.POD_NAME = originalPodName;
  });
});

// Extractor-specific tests for nodeSelector
describe("fetchPlatformPodNodeSelector (extractor)", () => {
  test.beforeEach(() => {
    resetPlatformNodeSelectorCache();
  });

  test("extracts spec.nodeSelector", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "test-pod";

    const mockK8sApi = {
      readNamespacedPod: vi.fn().mockResolvedValue({
        spec: {
          nodeSelector: { "karpenter.sh/nodepool": "general-purpose" },
          tolerations: [{ key: "other", operator: "Exists" }],
        },
      }),
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodNodeSelector(mockK8sApi, "default");
    expect(result).toEqual({ "karpenter.sh/nodepool": "general-purpose" });

    process.env.POD_NAME = originalPodName;
  });
});

// Extractor-specific tests for tolerations
describe("fetchPlatformPodTolerations (extractor)", () => {
  test.beforeEach(() => {
    resetPlatformTolerationsCache();
  });

  test("extracts spec.tolerations", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "test-pod";

    const mockK8sApi = {
      readNamespacedPod: vi.fn().mockResolvedValue({
        spec: {
          nodeSelector: { "karpenter.sh/nodepool": "general-purpose" },
          tolerations: [
            {
              key: "dedicated",
              operator: "Equal",
              value: "platform",
              effect: "NoSchedule",
            },
          ],
        },
      }),
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodTolerations(mockK8sApi, "default");
    expect(result).toEqual([
      {
        key: "dedicated",
        operator: "Equal",
        value: "platform",
        effect: "NoSchedule",
      },
    ]);

    process.env.POD_NAME = originalPodName;
  });

  test("returns null when pod has empty tolerations array", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-empty-tol";

    const mockK8sApi = {
      readNamespacedPod: vi.fn().mockResolvedValue({
        spec: { tolerations: [] },
      }),
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodTolerations(mockK8sApi, "default");
    expect(result).toBeNull();

    process.env.POD_NAME = originalPodName;
  });

  test("returns null when pod has no tolerations", async () => {
    const originalPodName = process.env.POD_NAME;
    process.env.POD_NAME = "archestra-platform-no-tol";

    const mockK8sApi = {
      readNamespacedPod: vi.fn().mockResolvedValue({
        spec: { containers: [{ name: "archestra" }] },
      }),
    } as unknown as k8s.CoreV1Api;

    const result = await fetchPlatformPodTolerations(mockK8sApi, "default");
    expect(result).toBeNull();

    process.env.POD_NAME = originalPodName;
  });
});

describe("K8sDeployment.getRecentLogs", () => {
  function createK8sDeploymentWithMockedApi(
    mockK8sApi: Partial<k8s.CoreV1Api>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: "test-catalog-id",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("returns 'Pod not found or not running' when no pod exists", async () => {
    const mockListPods = vi.fn().mockResolvedValue({ items: [] });
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    const logs = await k8sDeployment.getRecentLogs();

    expect(logs).toBe("Pod not found or not running");
  });

  test("returns 'Pod not found or not running' when pod is not in Running phase", async () => {
    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "test-pod" },
          status: { phase: "Pending" },
        },
      ],
    });
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    const logs = await k8sDeployment.getRecentLogs();

    expect(logs).toBe("Pod not found or not running");
  });

  test("returns logs from running pod", async () => {
    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "test-pod-abc123" },
          status: { phase: "Running" },
        },
      ],
    });
    const mockReadLogs = vi.fn().mockResolvedValue("Log line 1\nLog line 2\n");
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
      readNamespacedPodLog: mockReadLogs,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    const logs = await k8sDeployment.getRecentLogs(50);

    expect(logs).toBe("Log line 1\nLog line 2\n");
    expect(mockReadLogs).toHaveBeenCalledWith({
      name: "test-pod-abc123",
      namespace: "default",
      tailLines: 50,
    });
  });

  test("returns 'Pod not found' when readNamespacedPodLog returns 404 (statusCode)", async () => {
    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "test-pod-abc123" },
          status: { phase: "Running" },
        },
      ],
    });
    const notFoundError = { statusCode: 404, message: "Pod not found" };
    const mockReadLogs = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
      readNamespacedPodLog: mockReadLogs,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    const logs = await k8sDeployment.getRecentLogs();

    expect(logs).toBe("Pod not found");
  });

  test("returns 'Pod not found' when readNamespacedPodLog returns 404 (code)", async () => {
    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "test-pod-abc123" },
          status: { phase: "Running" },
        },
      ],
    });
    const notFoundError = { code: 404, message: "Pod not found" };
    const mockReadLogs = vi.fn().mockRejectedValue(notFoundError);
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
      readNamespacedPodLog: mockReadLogs,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);
    const logs = await k8sDeployment.getRecentLogs();

    expect(logs).toBe("Pod not found");
  });

  test("throws error for non-404 errors", async () => {
    const mockListPods = vi.fn().mockResolvedValue({
      items: [
        {
          metadata: { name: "test-pod-abc123" },
          status: { phase: "Running" },
        },
      ],
    });
    const serverError = { statusCode: 500, message: "Internal server error" };
    const mockReadLogs = vi.fn().mockRejectedValue(serverError);
    const mockK8sApi = {
      listNamespacedPod: mockListPods,
      readNamespacedPodLog: mockReadLogs,
    };

    const k8sDeployment = createK8sDeploymentWithMockedApi(mockK8sApi);

    await expect(k8sDeployment.getRecentLogs()).rejects.toEqual(serverError);
  });
});

describe("K8sDeployment.createDockerRegistrySecrets", () => {
  function createDeploymentWithMockedK8sApi(
    mcpServerId: string,
    mockCreateSecret: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({}),
    mockReplaceSecret: ReturnType<typeof vi.fn> = vi.fn().mockResolvedValue({}),
    teamId?: string | null,
  ): K8sDeployment {
    const mcpServer = {
      id: mcpServerId,
      name: "test-server",
      catalogId: "catalog-id",
      teamId: teamId ?? null,
    } as McpServer;

    const mockK8sApi = {
      createNamespacedSecret: mockCreateSecret,
      replaceNamespacedSecret: mockReplaceSecret,
    } as unknown as k8s.CoreV1Api;

    return new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as k8s.Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("returns empty array when imagePullSecrets is undefined", async () => {
    const deployment = createDeploymentWithMockedK8sApi("srv-1");
    const result = await deployment.createDockerRegistrySecrets({}, undefined);
    expect(result).toEqual([]);
  });

  test("skips existing-source entries", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-2", mockCreate);
    const result = await deployment.createDockerRegistrySecrets({}, [
      { source: "existing", name: "my-secret" },
    ]);
    expect(result).toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("creates secret with server and username in name", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-3", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      { "__regcred_password:quay.io:myuser": "secret123" },
      [
        {
          source: "credentials",
          server: "quay.io",
          username: "myuser",
          email: "a@b.com",
        },
      ],
    );
    expect(result).toHaveLength(1);
    expect(result[0]).toBe("mcp-server-srv-3-regcred-quay.io-myuser");
    expect(mockCreate).toHaveBeenCalledOnce();

    // Verify the secret body
    const body = mockCreate.mock.calls[0][0].body;
    expect(body.type).toBe("kubernetes.io/dockerconfigjson");
    expect(body.metadata.name).toBe("mcp-server-srv-3-regcred-quay.io-myuser");

    // Verify dockerconfigjson content
    const decoded = JSON.parse(
      Buffer.from(body.data[".dockerconfigjson"], "base64").toString(),
    );
    expect(decoded.auths["quay.io"].username).toBe("myuser");
    expect(decoded.auths["quay.io"].password).toBe("secret123");
    expect(decoded.auths["quay.io"].email).toBe("a@b.com");
  });

  test("creates unique secrets for same server with different usernames", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-4", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      {
        "__regcred_password:ghcr.io:alice": "pass-alice",
        "__regcred_password:ghcr.io:bob": "pass-bob",
      },
      [
        {
          source: "credentials",
          server: "ghcr.io",
          username: "alice",
        },
        {
          source: "credentials",
          server: "ghcr.io",
          username: "bob",
        },
      ],
    );
    expect(result).toHaveLength(2);
    expect(result[0]).toBe("mcp-server-srv-4-regcred-ghcr.io-alice");
    expect(result[1]).toBe("mcp-server-srv-4-regcred-ghcr.io-bob");
    expect(mockCreate).toHaveBeenCalledTimes(2);
  });

  test("skips entry when password is missing from secret data", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-5", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      {}, // No passwords in secret data
      [
        {
          source: "credentials",
          server: "quay.io",
          username: "myuser",
        },
      ],
    );
    expect(result).toEqual([]);
    expect(mockCreate).not.toHaveBeenCalled();
  });

  test("lowercases and sanitizes server and username in secret name", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-6", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      { "__regcred_password:Quay.IO:MyUser@Corp": "pass" },
      [
        {
          source: "credentials",
          server: "Quay.IO",
          username: "MyUser@Corp",
        },
      ],
    );
    expect(result).toHaveLength(1);
    // Quay.IO → quay.io (lowercase, periods preserved by RFC 1123)
    // MyUser@Corp → myusercorp (lowercase, @ stripped)
    expect(result[0]).toBe("mcp-server-srv-6-regcred-quay.io-myusercorp");
  });

  test("secret name is DNS-1123 compliant (no trailing non-alphanumeric)", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-7", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      { "__regcred_password:registry.example.com:user-": "pass" },
      [
        {
          source: "credentials",
          server: "registry.example.com",
          username: "user-",
        },
      ],
    );
    expect(result).toHaveLength(1);
    // Verify no trailing non-alphanumeric characters
    expect(result[0]).toMatch(/[a-z0-9]$/);
  });

  test("replaces secret on 409 conflict (upsert)", async () => {
    const mockCreate = vi.fn().mockRejectedValue({ statusCode: 409 });
    const mockReplace = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi(
      "srv-8",
      mockCreate,
      mockReplace,
    );
    const result = await deployment.createDockerRegistrySecrets(
      { "__regcred_password:quay.io:user": "pass" },
      [
        {
          source: "credentials",
          server: "quay.io",
          username: "user",
        },
      ],
    );
    expect(result).toHaveLength(1);
    expect(mockCreate).toHaveBeenCalledOnce();
    expect(mockReplace).toHaveBeenCalledOnce();
  });

  test("handles mixed existing and credentials entries", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi("srv-9", mockCreate);
    const result = await deployment.createDockerRegistrySecrets(
      { "__regcred_password:docker.io:ci-bot": "docker-pass" },
      [
        { source: "existing", name: "pre-existing-secret" },
        {
          source: "credentials",
          server: "docker.io",
          username: "ci-bot",
          email: "ci@example.com",
        },
        { source: "existing", name: "another-secret" },
      ],
    );
    // Only the credentials entry should produce a secret
    expect(result).toHaveLength(1);
    expect(result[0]).toContain("docker.io");
    expect(mockCreate).toHaveBeenCalledOnce();
  });

  test("includes team-id label when mcpServer.teamId is set", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi(
      "srv-team",
      mockCreate,
      vi.fn().mockResolvedValue({}),
      "team-abc-123",
    );
    await deployment.createDockerRegistrySecrets(
      { "__regcred_password:quay.io:user": "pass" },
      [
        {
          source: "credentials",
          server: "quay.io",
          username: "user",
          email: "a@b.com",
        },
      ],
    );
    expect(mockCreate).toHaveBeenCalledOnce();
    const body = mockCreate.mock.calls[0][0].body;
    expect(body.metadata.labels["team-id"]).toBe("team-abc-123");
  });

  test("omits team-id label when mcpServer.teamId is null", async () => {
    const mockCreate = vi.fn().mockResolvedValue({});
    const deployment = createDeploymentWithMockedK8sApi(
      "srv-no-team",
      mockCreate,
      vi.fn().mockResolvedValue({}),
      null,
    );
    await deployment.createDockerRegistrySecrets(
      { "__regcred_password:quay.io:user": "pass" },
      [
        {
          source: "credentials",
          server: "quay.io",
          username: "user",
          email: "a@b.com",
        },
      ],
    );
    expect(mockCreate).toHaveBeenCalledOnce();
    const body = mockCreate.mock.calls[0][0].body;
    expect(body.metadata.labels["team-id"]).toBeUndefined();
  });
});

describe("K8sDeployment.collectImagePullSecretNames", () => {
  test("returns empty array when no secrets provided", () => {
    expect(K8sDeployment.collectImagePullSecretNames(undefined, [])).toEqual(
      [],
    );
  });

  test("collects existing secret names", () => {
    const result = K8sDeployment.collectImagePullSecretNames(
      [
        { source: "existing", name: "secret-a" },
        { source: "existing", name: "secret-b" },
      ],
      [],
    );
    expect(result).toEqual([{ name: "secret-a" }, { name: "secret-b" }]);
  });

  test("skips credentials entries (they come from generatedRegcredNames)", () => {
    const result = K8sDeployment.collectImagePullSecretNames(
      [
        { source: "existing", name: "existing-one" },
        {
          source: "credentials",
          server: "quay.io",
          username: "user",
        },
      ],
      [],
    );
    expect(result).toEqual([{ name: "existing-one" }]);
  });

  test("merges existing names with generated regcred names", () => {
    const result = K8sDeployment.collectImagePullSecretNames(
      [{ source: "existing", name: "pre-existing" }],
      ["mcp-server-x-regcred-quay.io-user"],
    );
    expect(result).toEqual([
      { name: "pre-existing" },
      { name: "mcp-server-x-regcred-quay.io-user" },
    ]);
  });

  test("returns only generated names when no existing entries", () => {
    const result = K8sDeployment.collectImagePullSecretNames(
      [
        {
          source: "credentials",
          server: "ghcr.io",
          username: "bot",
        },
      ],
      ["generated-secret-1", "generated-secret-2"],
    );
    expect(result).toEqual([
      { name: "generated-secret-1" },
      { name: "generated-secret-2" },
    ]);
  });
});

describe("K8sDeployment.ensureHttpServerConfigured cluster domain", () => {
  function createDeploymentForClusterDomainTest(
    clusterDomain: string,
  ): K8sDeployment {
    const mcpServer = {
      id: "http-server-id",
      name: "http-server",
      catalogId: "catalog-http",
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as McpServer;

    const mockReadService = vi.fn().mockRejectedValue({ statusCode: 404 });
    const mockCreateService = vi.fn().mockResolvedValue({});

    const mockK8sApi = {
      readNamespacedService: mockReadService,
      createNamespacedService: mockCreateService,
    } as unknown as k8s.CoreV1Api;

    const deployment = new K8sDeployment({
      mcpServer: mcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: {} as k8s.AppsV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as k8s.Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });

    // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private property for testing
    (deployment as any).catalogItem = {
      id: "catalog-http",
      localConfig: {
        command: "node",
        arguments: ["server.js"],
        transportType: "streamable-http",
        httpPort: 8080,
        httpPath: "/mcp",
      },
    };

    config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster = true;
    config.orchestrator.kubernetes.clusterDomain = clusterDomain;

    return deployment;
  }

  test("uses cluster.local by default", async () => {
    const originalLoadFromCluster =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;
    const originalClusterDomain = config.orchestrator.kubernetes.clusterDomain;

    try {
      const deployment = createDeploymentForClusterDomainTest("cluster.local");

      // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
      await (deployment as any).ensureHttpServerConfigured();

      expect(deployment.httpEndpointUrl).toBe(
        "http://mcp-http-server-service.default.svc.cluster.local:8080/mcp",
      );
    } finally {
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
        originalLoadFromCluster;
      config.orchestrator.kubernetes.clusterDomain = originalClusterDomain;
    }
  });

  test("uses custom cluster domain when ARCHESTRA_ORCHESTRATOR_K8S_CLUSTER_DOMAIN is set", async () => {
    const originalLoadFromCluster =
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster;
    const originalClusterDomain = config.orchestrator.kubernetes.clusterDomain;

    try {
      const deployment =
        createDeploymentForClusterDomainTest("my-custom.domain");

      // oxlint-disable-next-line typescript/no-explicit-any -- Accessing private method for testing
      await (deployment as any).ensureHttpServerConfigured();

      expect(deployment.httpEndpointUrl).toBe(
        "http://mcp-http-server-service.default.svc.my-custom.domain:8080/mcp",
      );
    } finally {
      config.orchestrator.kubernetes.loadKubeconfigFromCurrentCluster =
        originalLoadFromCluster;
      config.orchestrator.kubernetes.clusterDomain = originalClusterDomain;
    }
  });
});

describe("K8sDeployment.streamLogs", () => {
  function makeRunningPod(name = "mcp-test-pod"): k8s.V1Pod {
    return {
      metadata: { name },
      status: {
        phase: "Running",
        containerStatuses: [
          {
            name: "mcp-server",
            ready: true,
            restartCount: 0,
            state: { running: { startedAt: new Date() } },
            image: "test",
            imageID: "test",
            started: true,
            ready_: true,
          } as unknown as k8s.V1ContainerStatus,
        ],
      },
    } as k8s.V1Pod;
  }

  function makePendingPod(name = "mcp-test-pod"): k8s.V1Pod {
    return {
      metadata: { name },
      status: {
        phase: "Pending",
        containerStatuses: [],
      },
    } as k8s.V1Pod;
  }

  function collectStream(stream: NodeJS.WritableStream): {
    text: () => string;
  } {
    const chunks: string[] = [];
    const original = stream.write.bind(stream);
    (stream as unknown as { write: typeof stream.write }).write = ((
      chunk: string | Buffer,
    ) => {
      chunks.push(typeof chunk === "string" ? chunk : chunk.toString());
      return original(chunk);
    }) as typeof stream.write;
    return { text: () => chunks.join("") };
  }

  test("when pod is Pending, writes events snapshot then upgrades to live logs once Ready", async () => {
    const deployment = createK8sDeploymentInstance();
    const ac = new AbortController();

    const pendingPod = makePendingPod();
    const runningPod = makeRunningPod();
    vi.spyOn(
      deployment as unknown as {
        findAnyPodForDeployment: () => Promise<k8s.V1Pod | undefined>;
      },
      "findAnyPodForDeployment",
    )
      // initial check (in streamLogs) - Pending
      .mockResolvedValueOnce(pendingPod)
      // first poll - still Pending
      .mockResolvedValueOnce(pendingPod)
      // second poll - now Running
      .mockResolvedValueOnce(runningPod);

    vi.spyOn(
      deployment as unknown as { getDeploymentEvents: () => Promise<string> },
      "getDeploymentEvents",
    ).mockResolvedValue("Normal Scheduled  test event\n");

    // Capture the stream the production code passes to k8sLog.log so we can
    // verify it gets called with a Running pod. We end the stream to model
    // a pod going away (e.g. reinstall) and immediately abort so the
    // "wait for replacement pod" recovery loop tears down cleanly.
    const k8sLogMock = vi.fn(
      async (
        _ns: string,
        _pod: string,
        _container: string,
        out: NodeJS.WritableStream,
      ) => {
        out.write("real container log line\n");
        out.end();
        ac.abort();
        return { abort: () => {} };
      },
    );
    (deployment as unknown as { k8sLog: { log: typeof k8sLogMock } }).k8sLog = {
      log: k8sLogMock,
    };

    const out = new PassThrough();
    const captured = collectStream(out);

    vi.useFakeTimers();
    try {
      const done = deployment.streamLogs(out, 100, ac.signal);
      await vi.advanceTimersByTimeAsync(2000);
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    const text = captured.text();
    expect(text).toContain("--- Kubernetes Events ---");
    expect(text).toContain("test event");
    expect(text).toContain("is now Running, switching to live logs");
    expect(text).toContain("real container log line");
    expect(k8sLogMock).toHaveBeenCalledTimes(1);
    expect(k8sLogMock.mock.calls[0]?.[1]).toBe("mcp-test-pod");
  });

  test("when the running pod's log stream ends without abort, waits for a replacement pod and resumes streaming", async () => {
    const deployment = createK8sDeploymentInstance();
    const ac = new AbortController();

    const firstPod = makeRunningPod("mcp-old-pod");
    const replacementPod = makeRunningPod("mcp-new-pod");
    vi.spyOn(
      deployment as unknown as {
        findAnyPodForDeployment: () => Promise<k8s.V1Pod | undefined>;
      },
      "findAnyPodForDeployment",
    )
      // initial check - first pod is Running
      .mockResolvedValueOnce(firstPod)
      // poll fires after the first log stream ends - replacement is up
      .mockResolvedValueOnce(replacementPod);

    vi.spyOn(
      deployment as unknown as { getDeploymentEvents: () => Promise<string> },
      "getDeploymentEvents",
    ).mockResolvedValue("");

    let invocation = 0;
    const k8sLogMock = vi.fn(
      async (
        _ns: string,
        podName: string,
        _container: string,
        out: NodeJS.WritableStream,
      ) => {
        invocation++;
        out.write(`logs from ${podName}\n`);
        if (invocation === 1) {
          // simulate the pod being deleted under us (reinstall, eviction)
          out.end();
        } else {
          out.end();
          ac.abort();
        }
        return { abort: () => {} };
      },
    );
    (deployment as unknown as { k8sLog: { log: typeof k8sLogMock } }).k8sLog = {
      log: k8sLogMock,
    };

    const out = new PassThrough();
    const captured = collectStream(out);

    vi.useFakeTimers();
    try {
      const done = deployment.streamLogs(out, 100, ac.signal);
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    const text = captured.text();
    expect(text).toContain("logs from mcp-old-pod");
    expect(text).toContain("waiting for replacement pod");
    expect(text).toContain("logs from mcp-new-pod");
    expect(k8sLogMock).toHaveBeenCalledTimes(2);
    expect(k8sLogMock.mock.calls[0]?.[1]).toBe("mcp-old-pod");
    expect(k8sLogMock.mock.calls[1]?.[1]).toBe("mcp-new-pod");
  });

  test("aborting while polling stops the wait and does not call k8sLog.log", async () => {
    const deployment = createK8sDeploymentInstance();

    vi.spyOn(
      deployment as unknown as {
        findAnyPodForDeployment: () => Promise<k8s.V1Pod | undefined>;
      },
      "findAnyPodForDeployment",
    ).mockResolvedValue(makePendingPod());

    vi.spyOn(
      deployment as unknown as { getDeploymentEvents: () => Promise<string> },
      "getDeploymentEvents",
    ).mockResolvedValue("");

    const k8sLogMock = vi.fn();
    (deployment as unknown as { k8sLog: { log: typeof k8sLogMock } }).k8sLog = {
      log: k8sLogMock,
    };

    const out = new PassThrough();
    const ac = new AbortController();

    vi.useFakeTimers();
    try {
      const done = deployment.streamLogs(out, 100, ac.signal);
      // Let the events snapshot write, then abort before the next poll fires.
      await vi.advanceTimersByTimeAsync(500);
      ac.abort();
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect(k8sLogMock).not.toHaveBeenCalled();
  });

  test("ready-poll does not accumulate abort listeners on the signal across iterations", async () => {
    const deployment = createK8sDeploymentInstance();
    const ac = new AbortController();

    // Pod never becomes Ready, so every 2s iteration takes the timeout path.
    vi.spyOn(
      deployment as unknown as {
        findAnyPodForDeployment: () => Promise<k8s.V1Pod | undefined>;
      },
      "findAnyPodForDeployment",
    ).mockResolvedValue(makePendingPod());

    const out = new PassThrough();

    vi.useFakeTimers();
    try {
      const done = (
        deployment as unknown as {
          pollAndStreamLogsWhenReady(
            stream: NodeJS.WritableStream,
            lines: number,
            abortSignal?: AbortSignal,
          ): Promise<void>;
        }
      ).pollAndStreamLogsWhenReady(out, 100, ac.signal);

      const listenerCounts: number[] = [];
      for (let i = 0; i < 5; i++) {
        await vi.advanceTimersByTimeAsync(2000);
        listenerCounts.push(getEventListeners(ac.signal, "abort").length);
      }
      // Only the in-flight iteration may hold a listener; finished
      // iterations must have removed theirs.
      expect(Math.max(...listenerCounts)).toBeLessThanOrEqual(1);

      ac.abort();
      await vi.advanceTimersByTimeAsync(2000);
      await done;
    } finally {
      vi.useRealTimers();
    }

    expect(getEventListeners(ac.signal, "abort")).toHaveLength(0);
  });
});

describe("K8sDeployment pod lookup fallbacks", () => {
  test("findPodForDeployment fallback lists only app=mcp-server pods", async () => {
    const deployment = createK8sDeploymentInstance();
    const deploymentName = (deployment as unknown as { deploymentName: string })
      .deploymentName;

    const listNamespacedPod = vi
      .fn()
      // lookup by mcp-server-id label finds no running pod
      .mockResolvedValueOnce({ items: [] })
      // multi-tenant fallback list
      .mockResolvedValueOnce({
        items: [
          {
            metadata: { name: `${deploymentName}-abc12` },
            status: { phase: "Running" },
          },
        ],
      });
    (deployment as unknown as { k8sApi: k8s.CoreV1Api }).k8sApi = {
      listNamespacedPod,
    } as unknown as k8s.CoreV1Api;

    await expect(deployment.hasRunningPod()).resolves.toBe(true);

    expect(listNamespacedPod).toHaveBeenNthCalledWith(2, {
      namespace: "default",
      labelSelector: "app=mcp-server",
    });
  });

  test("stdio attaches to whichever pod is running at the time", async () => {
    const deployment = createK8sDeploymentInstance();
    const running = (name: string) => ({
      items: [{ metadata: { name }, status: { phase: "Running" } }],
    });
    const attach = vi.fn().mockResolvedValue({});
    Object.assign(deployment as unknown as Record<string, unknown>, {
      k8sApi: {
        listNamespacedPod: vi
          .fn()
          .mockResolvedValueOnce(running("pod-1"))
          .mockResolvedValueOnce(running("pod-2"))
          .mockResolvedValue({ items: [] }),
      },
      k8sAttach: { attach },
    });
    const io = { stdin: new PassThrough(), stdout: new PassThrough() };

    await (await deployment.getStdioTarget())?.open(io);
    await (await deployment.getStdioTarget())?.open(io);

    expect(attach.mock.calls.map((call) => call[1])).toEqual([
      "pod-1",
      "pod-2",
    ]);
    await expect(deployment.getStdioTarget()).resolves.toBeUndefined();
  });

  test("findAnyPodForDeployment fallback lists only app=mcp-server pods", async () => {
    const deployment = createK8sDeploymentInstance();
    const deploymentName = (deployment as unknown as { deploymentName: string })
      .deploymentName;

    const ownPod = {
      metadata: { name: `${deploymentName}-xyz99` },
      status: { phase: "Pending" },
    };
    const listNamespacedPod = vi
      .fn()
      .mockResolvedValueOnce({ items: [] })
      .mockResolvedValueOnce({ items: [ownPod] });
    (deployment as unknown as { k8sApi: k8s.CoreV1Api }).k8sApi = {
      listNamespacedPod,
    } as unknown as k8s.CoreV1Api;

    const pod = await (
      deployment as unknown as {
        findAnyPodForDeployment(): Promise<k8s.V1Pod | undefined>;
      }
    ).findAnyPodForDeployment();

    expect(pod?.metadata?.name).toBe(`${deploymentName}-xyz99`);
    expect(listNamespacedPod).toHaveBeenNthCalledWith(2, {
      namespace: "default",
      labelSelector: "app=mcp-server",
    });
  });
});

describe("K8sDeployment image pull failure handling", () => {
  function makeDeploymentWithMockedApis(params: {
    listNamespacedPod: ReturnType<typeof vi.fn>;
    readNamespacedDeployment?: ReturnType<typeof vi.fn>;
  }): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      // null catalogId so getCatalogItem() short-circuits without a DB lookup
      catalogId: null,
    } as unknown as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {
        listNamespacedPod: params.listNamespacedPod,
      } as unknown as k8s.CoreV1Api,
      k8sAppsApi: {
        readNamespacedDeployment: params.readNamespacedDeployment ?? vi.fn(),
      } as unknown as k8s.AppsV1Api,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  function makeWaitingPod(reason: string, message: string): k8s.V1Pod {
    return {
      metadata: {
        name: "test-server-abc123",
        creationTimestamp: new Date(),
      },
      status: {
        phase: "Pending",
        containerStatuses: [
          {
            name: "mcp-server",
            ready: false,
            restartCount: 0,
            state: { waiting: { reason, message } },
          },
        ],
      },
    } as k8s.V1Pod;
  }

  const runningPod = {
    metadata: {
      name: "test-server-abc123",
      creationTimestamp: new Date(),
    },
    status: {
      phase: "Running",
      conditions: [{ type: "Ready", status: "True" }],
      containerStatuses: [
        {
          name: "mcp-server",
          ready: true,
          restartCount: 0,
          state: { running: {} },
        },
      ],
    },
  } as k8s.V1Pod;

  const imagePullPod = makeWaitingPod(
    "ImagePullBackOff",
    'Back-off pulling image "ghcr.io/example/mcp:latest"',
  );

  describe("refreshState", () => {
    test("keeps state pending on transient image pull errors", async () => {
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [imagePullPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ status: { availableReplicas: 0 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });
      // @ts-expect-error - accessing private property for testing
      deployment.state = "pending";

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("pending");
      expect(deployment.statusSummary.error).toContain(
        "Back-off pulling image",
      );
    });

    test("recovers to running once the kubelet pull succeeds", async () => {
      const listNamespacedPod = vi
        .fn()
        // first refresh: findAnyPodForDeployment + failure check see the pull error
        .mockResolvedValueOnce({ items: [imagePullPod] })
        .mockResolvedValueOnce({ items: [imagePullPod] })
        // second refresh: pod is running
        .mockResolvedValue({ items: [runningPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({ status: { availableReplicas: 0 } })
        .mockResolvedValue({ status: { availableReplicas: 1 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });
      // @ts-expect-error - accessing private property for testing
      deployment.state = "pending";

      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("pending");

      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("running");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("still marks terminal container failures as failed", async () => {
      const crashLoopPod = makeWaitingPod(
        "CrashLoopBackOff",
        "back-off 5m0s restarting failed container",
      );
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [crashLoopPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ status: { availableReplicas: 0 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });
      // @ts-expect-error - accessing private property for testing
      deployment.state = "running";

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("failed");
      expect(deployment.statusSummary.error).toContain(
        "restarting failed container",
      );
    });
  });

  describe("waitForDeploymentReady", () => {
    test("keeps waiting through image pull errors and succeeds once the pull completes", async () => {
      const listNamespacedPod = vi
        .fn()
        // attempt 1: failure scan sees the pull error (must not fail fast)
        .mockResolvedValueOnce({ items: [imagePullPod] })
        // attempt 2: pod is running
        .mockResolvedValue({ items: [runningPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({ status: { availableReplicas: 0 } })
        .mockResolvedValue({ status: { availableReplicas: 1 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });

      await expect(
        deployment.waitForDeploymentReady(5, 1),
      ).resolves.toBeUndefined();
      expect(deployment.statusSummary.state).toBe("running");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("waits for the Kubernetes Pod Ready condition, not only Running phase", async () => {
      const runningButUnready = {
        ...runningPod,
        status: {
          ...runningPod.status,
          conditions: [{ type: "Ready", status: "False" }],
        },
      } as k8s.V1Pod;
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValueOnce({ items: [runningButUnready] })
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment: vi.fn(),
      });

      await expect(
        deployment.waitForDeploymentReady(3, 1),
      ).resolves.toBeUndefined();
      expect(listNamespacedPod).toHaveBeenCalledTimes(2);
    });

    test("fails fast on terminal container states", async () => {
      const crashLoopPod = makeWaitingPod(
        "CrashLoopBackOff",
        "back-off 5m0s restarting failed container",
      );
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [crashLoopPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ status: { availableReplicas: 0 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });

      await expect(deployment.waitForDeploymentReady(5, 1)).rejects.toThrow(
        /CrashLoopBackOff/,
      );
      expect(deployment.statusSummary.state).toBe("failed");
    });

    test("includes the last image pull error when timing out", async () => {
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [imagePullPod] });
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ status: { availableReplicas: 0 } });

      const deployment = makeDeploymentWithMockedApis({
        listNamespacedPod,
        readNamespacedDeployment,
      });

      await expect(deployment.waitForDeploymentReady(2, 1)).rejects.toThrow(
        /did not become ready after 2 attempts.*ImagePullBackOff/,
      );
    });
  });
});

describe("K8sDeployment selector self-heal (multitenant drift)", () => {
  const notFound = { statusCode: 404, message: "not found" };

  function makeDeployment(params: {
    readNamespacedPod?: ReturnType<typeof vi.fn>;
    readNamespacedRole?: ReturnType<typeof vi.fn>;
    readNamespacedDeployment: ReturnType<typeof vi.fn>;
    deleteNamespacedDeployment?: ReturnType<typeof vi.fn>;
    createNamespacedDeployment?: ReturnType<typeof vi.fn>;
    egress?: McpServerEgress | null;
  }): K8sDeployment {
    const mockMcpServer = {
      id: "current-install-id",
      name: "test-server",
      // null catalogId so getCatalogItem() short-circuits without a DB lookup;
      // the recreate path then fails fast on missing local config, which is all
      // we need — the assertion is that the drifted deployment was deleted first.
      catalogId: null,
    } as unknown as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {
        readNamespacedPod: params.readNamespacedPod ?? vi.fn(),
        deleteNamespacedSecret: vi.fn().mockRejectedValue(notFound),
      } as unknown as k8s.CoreV1Api,
      k8sRbacApi: {
        readNamespacedRole:
          params.readNamespacedRole ?? vi.fn().mockRejectedValue(notFound),
      } as unknown as k8s.RbacAuthorizationV1Api,
      k8sAppsApi: {
        readNamespacedDeployment: params.readNamespacedDeployment,
        deleteNamespacedDeployment:
          params.deleteNamespacedDeployment ?? vi.fn().mockResolvedValue({}),
        createNamespacedDeployment:
          params.createNamespacedDeployment ?? vi.fn().mockResolvedValue({}),
      } as unknown as k8s.AppsV1Api,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
      egress: params.egress,
    });
  }

  // A server whose credential gained hosts (or one from before the sidecar)
  // gets placeholders in its Secret, which only a pod with the sidecar can
  // use; one whose credential lost them must stop routing through it.
  test.for([
    {
      name: "without the sidecar its credentials now need",
      initContainers: undefined,
      egress: {
        image: "runtime-egress:test",
        bundle: {
          taskId: "current-install-id",
          replacements: [],
          hosts: [["p", "v", ["api.github.com"], ["authorization"]]],
        },
      } satisfies McpServerEgress,
    },
    {
      name: "with a sidecar its credentials no longer need",
      initContainers: [
        { name: "runtime-egress", image: "runtime-egress:test" },
      ],
      egress: null,
    },
  ])(
    "recreates a running deployment $name",
    async ({ initContainers, egress }) => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({
          metadata: { uid: "deployment-uid" },
          spec: {
            selector: {
              matchLabels: { "mcp-server-id": "current-install-id" },
            },
            template: { spec: { initContainers, containers: [] } },
          },
          status: { availableReplicas: 1 },
        })
        .mockRejectedValue(notFound);
      const deleteNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        readNamespacedPod: vi.fn().mockRejectedValue(notFound),
        readNamespacedDeployment,
        deleteNamespacedDeployment,
        egress,
      });

      // The recreate fails fast in this mock (no catalog/local config).
      await expect(deployment.startOrCreateDeployment()).rejects.toThrow();

      expect(deleteNamespacedDeployment).toHaveBeenCalledWith(
        expect.objectContaining({
          name: deployment.k8sDeploymentName,
          body: { preconditions: { uid: "deployment-uid" } },
        }),
      );
    },
  );

  // Regression: a Deployment created before the catalog-stable selector fix
  // (#6340) keeps its old per-install `mcp-server-id` pod label while the shared
  // Service's selector is reconciled to the catalog-stable id. The two diverge,
  // the Service selects zero pods, and every connect/read fails ("fetch failed").
  // A Deployment selector is immutable, so the only fix is delete + recreate.
  test("recreates a deployment whose mcp-server-id selector drifted from the target", async () => {
    const readNamespacedPod = vi.fn().mockRejectedValue(notFound); // no legacy bare pod
    // 1st read: the deployment exists with a STALE selector (a different
    // install's id). After deletion every read returns 404, which drains
    // waitForDeploymentAbsent and sends the recreate down the create path.
    const readNamespacedDeployment = vi
      .fn()
      .mockResolvedValueOnce({
        metadata: { uid: "stale-deployment-uid" },
        spec: {
          selector: { matchLabels: { "mcp-server-id": "stale-install-id" } },
        },
        status: { availableReplicas: 1 },
      })
      .mockRejectedValue(notFound);
    const deleteNamespacedDeployment = vi.fn().mockResolvedValue({});

    const deployment = makeDeployment({
      readNamespacedPod,
      readNamespacedDeployment,
      deleteNamespacedDeployment,
    });

    // The recreate fails fast in this mock (no catalog/local config) — expected.
    await expect(deployment.startOrCreateDeployment()).rejects.toThrow();

    expect(deleteNamespacedDeployment).toHaveBeenCalledTimes(1);
    expect(deleteNamespacedDeployment).toHaveBeenCalledWith(
      expect.objectContaining({ name: deployment.k8sDeploymentName }),
    );
  });

  test("recreates an existing deployment that reads a platform Secret instead of adopting it", async () => {
    resetPlatformNodeSelectorCache();
    vi.stubEnv("POD_NAME", "archestra-platform-0");
    // One API serves both the legacy bare-pod probe (absent) and the
    // platform's own pod.
    const readNamespacedPod = vi.fn(({ name }: { name: string }) =>
      name === "archestra-platform-0"
        ? Promise.resolve({
            spec: {
              containers: [
                {
                  name: "archestra-platform",
                  envFrom: [{ secretRef: { name: "archestra-platform-env" } }],
                },
              ],
            },
          })
        : Promise.reject(notFound),
    );
    const readNamespacedDeployment = vi
      .fn()
      .mockResolvedValueOnce({
        metadata: { uid: "pre-guard-deployment-uid" },
        spec: {
          selector: { matchLabels: { "mcp-server-id": "current-install-id" } },
          template: {
            spec: {
              containers: [
                {
                  name: "mcp-server",
                  envFrom: [{ secretRef: { name: "archestra-platform-env" } }],
                },
              ],
            },
          },
        },
        status: { availableReplicas: 1 },
      })
      .mockRejectedValue(notFound);
    const deleteNamespacedDeployment = vi.fn().mockResolvedValue({});

    const deployment = makeDeployment({
      readNamespacedPod,
      readNamespacedDeployment,
      deleteNamespacedDeployment,
    });

    try {
      // The recreate fails fast in this mock (no catalog/local config).
      await expect(deployment.startOrCreateDeployment()).rejects.toThrow();
      expect(deleteNamespacedDeployment).toHaveBeenCalledTimes(1);
      expect(deleteNamespacedDeployment).toHaveBeenCalledWith(
        expect.objectContaining({ name: deployment.k8sDeploymentName }),
      );
    } finally {
      resetPlatformNodeSelectorCache();
      vi.unstubAllEnvs();
    }
  });

  // Regression: the pod's egress policy MUST be applied before the deployment is
  // created. A pod that starts before its per-pod policy lands is selected only
  // by the namespace deny-all baseline (no DNS, no egress) and crashloops on
  // startup connectivity.
  test("applies the per-pod egress policy before creating the deployment", async () => {
    const createNamespacedDeployment = vi.fn().mockResolvedValue({});
    const deployment = makeDeployment({
      readNamespacedPod: vi.fn().mockRejectedValue(notFound), // no legacy bare pod
      readNamespacedDeployment: vi.fn().mockRejectedValue(notFound), // 404 → create path
      createNamespacedDeployment,
    });

    // Stub everything the create path touches except the two calls we're ordering.
    vi.spyOn(
      deployment as unknown as { getCatalogItem: () => unknown },
      "getCatalogItem",
    ).mockResolvedValue({ localConfig: { dockerImage: "img" } });
    vi.spyOn(
      deployment as unknown as { needsHttpPort: () => unknown },
      "needsHttpPort",
    ).mockResolvedValue(false);
    vi.spyOn(
      deployment as unknown as { generateDeploymentSpec: () => unknown },
      "generateDeploymentSpec",
    ).mockReturnValue({});
    vi.spyOn(
      deployment as unknown as { ensureHttpServerConfigured: () => unknown },
      "ensureHttpServerConfigured",
    ).mockResolvedValue(undefined);
    const applySpy = vi
      .spyOn(deployment, "applyK8sNetworkPolicy")
      .mockResolvedValue(undefined);

    await deployment.startOrCreateDeployment();

    expect(applySpy).toHaveBeenCalled();
    expect(createNamespacedDeployment).toHaveBeenCalled();
    expect(applySpy.mock.invocationCallOrder[0]).toBeLessThan(
      createNamespacedDeployment.mock.invocationCallOrder[0],
    );
  });

  test("attaches the Helm manager Role to a created deployment", async () => {
    const previousOwner = config.orchestrator.kubernetes.runtimeOwnerRoleName;
    config.orchestrator.kubernetes.runtimeOwnerRoleName = "runtime-owner";
    const createNamespacedDeployment = vi.fn().mockResolvedValue({});
    const deployment = makeDeployment({
      readNamespacedPod: vi.fn().mockRejectedValue(notFound),
      readNamespacedRole: vi.fn().mockResolvedValue({
        metadata: { name: "runtime-owner", uid: "owner-uid" },
      }),
      readNamespacedDeployment: vi.fn().mockRejectedValue(notFound),
      createNamespacedDeployment,
    });
    vi.spyOn(
      deployment as unknown as { getCatalogItem: () => unknown },
      "getCatalogItem",
    ).mockResolvedValue({ localConfig: { dockerImage: "img" } });
    vi.spyOn(
      deployment as unknown as { needsHttpPort: () => unknown },
      "needsHttpPort",
    ).mockResolvedValue(false);
    vi.spyOn(deployment, "generateDeploymentSpec").mockReturnValue({
      metadata: { name: "mcp-test-server" },
    } as k8s.V1Deployment);
    vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(undefined);
    vi.spyOn(
      deployment as unknown as { ensureHttpServerConfigured: () => unknown },
      "ensureHttpServerConfigured",
    ).mockResolvedValue(undefined);

    try {
      await deployment.startOrCreateDeployment();
    } finally {
      config.orchestrator.kubernetes.runtimeOwnerRoleName = previousOwner;
    }

    expect(createNamespacedDeployment).toHaveBeenCalledWith({
      namespace: "default",
      body: expect.objectContaining({
        metadata: expect.objectContaining({
          ownerReferences: [
            expect.objectContaining({
              apiVersion: "rbac.authorization.k8s.io/v1",
              kind: "Role",
              name: "runtime-owner",
              uid: "owner-uid",
            }),
          ],
        }),
      }),
    });
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // Gaining the sidecar must not wake a server that idle hibernation put to
  // sleep: the replacement starts asleep, and the next call wakes it.
  test("recreates a hibernated deployment that needs the sidecar asleep", async () => {
    const readNamespacedDeployment = vi
      .fn()
      .mockResolvedValueOnce({
        metadata: {
          uid: "deployment-uid",
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
          },
        },
        spec: {
          replicas: 0,
          selector: { matchLabels: { "mcp-server-id": "current-install-id" } },
          template: { spec: { containers: [] } },
        },
        status: {},
      })
      .mockRejectedValue(notFound);
    const deleteNamespacedDeployment = vi.fn().mockResolvedValue({});
    const createNamespacedDeployment = vi
      .fn()
      .mockRejectedValueOnce(new Error("admission webhook unavailable"))
      .mockResolvedValue({});
    const deployment = makeDeployment({
      readNamespacedPod: vi.fn().mockRejectedValue(notFound),
      readNamespacedDeployment,
      deleteNamespacedDeployment,
      createNamespacedDeployment,
      egress: {
        image: "runtime-egress:test",
        bundle: {
          taskId: "current-install-id",
          replacements: [],
          hosts: [["p", "v", ["api.github.com"], ["authorization"]]],
        },
      },
    });
    vi.spyOn(
      deployment as unknown as { getCatalogItem: () => unknown },
      "getCatalogItem",
    ).mockResolvedValue({ localConfig: { dockerImage: "img" } });
    vi.spyOn(
      deployment as unknown as { needsHttpPort: () => unknown },
      "needsHttpPort",
    ).mockResolvedValue(false);
    vi.spyOn(deployment, "generateDeploymentSpec").mockReturnValue({
      metadata: { name: "mcp-test-server" },
      spec: { replicas: 1 },
    } as k8s.V1Deployment);
    vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(undefined);
    vi.spyOn(
      deployment as unknown as { writeEgressSecret: () => unknown },
      "writeEgressSecret",
    ).mockResolvedValue(undefined);
    vi.spyOn(
      deployment as unknown as { ensureHttpServerConfigured: () => unknown },
      "ensureHttpServerConfigured",
    ).mockResolvedValue(undefined);

    // The old Deployment is gone when the first create fails; the retry
    // still creates the replacement asleep.
    await expect(deployment.startOrCreateDeployment()).rejects.toThrow(
      "admission webhook unavailable",
    );
    await deployment.startOrCreateDeployment();

    expect(deleteNamespacedDeployment).toHaveBeenCalledOnce();
    expect(createNamespacedDeployment).toHaveBeenCalledTimes(2);
    expect(createNamespacedDeployment).toHaveBeenLastCalledWith({
      namespace: "default",
      body: expect.objectContaining({
        metadata: expect.objectContaining({
          annotations: expect.objectContaining({
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
          }),
        }),
        spec: expect.objectContaining({ replicas: 0 }),
      }),
    });
    expect(deployment.statusSummary.state).toBe("hibernated");
  });
  // SPDX-SnippetEnd

  // Other backend processes read the transport from the Deployment, not from
  // their own copy of the catalog row, so creation has to record it.
  test.each([
    { needsHttp: false, transport: "stdio" },
    { needsHttp: true, transport: "streamable-http" },
  ])(
    "records the $transport transport on a created deployment",
    async ({ needsHttp, transport }) => {
      const createNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        readNamespacedPod: vi.fn().mockRejectedValue(notFound),
        readNamespacedDeployment: vi.fn().mockRejectedValue(notFound),
        createNamespacedDeployment,
      });
      vi.spyOn(
        deployment as unknown as { getCatalogItem: () => unknown },
        "getCatalogItem",
      ).mockResolvedValue({ localConfig: { dockerImage: "img" } });
      vi.spyOn(
        deployment as unknown as { needsHttpPort: () => unknown },
        "needsHttpPort",
      ).mockResolvedValue(needsHttp);
      vi.spyOn(deployment, "generateDeploymentSpec").mockReturnValue({
        metadata: { name: "mcp-test-server", annotations: { kept: "yes" } },
      } as k8s.V1Deployment);
      vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(
        undefined,
      );
      vi.spyOn(
        deployment as unknown as { ensureHttpServerConfigured: () => unknown },
        "ensureHttpServerConfigured",
      ).mockResolvedValue(undefined);

      await deployment.startOrCreateDeployment();

      expect(createNamespacedDeployment).toHaveBeenCalledWith({
        namespace: "default",
        body: expect.objectContaining({
          metadata: expect.objectContaining({
            annotations: {
              kept: "yes",
              "archestra.ai/mcp-transport": transport,
            },
          }),
        }),
      });
      expect(await deployment.usesStreamableHttp()).toBe(needsHttp);
    },
  );

  // A concurrent reconcile (another orchestrator replica) can create the Deployment
  // between our 404 read and our create call. The resulting 409 must re-enter the
  // reconcile (re-read + validate the now-existing deployment), not blindly assume
  // success — a stale-selector deployment left by an older replica must still be
  // self-healed, and a healthy one must not be marked failed.
  test("on a 409 (concurrent create), re-reconciles the now-existing deployment", async () => {
    const conflict = { statusCode: 409, message: "already exists" };
    // Initial read: absent (→ create path). Create conflicts (409). The re-entry
    // then reads the now-present deployment and reconciles it (here: not-ready).
    const readNamespacedDeployment = vi
      .fn()
      .mockRejectedValueOnce(notFound)
      .mockResolvedValue({ status: {} });
    const createNamespacedDeployment = vi.fn().mockRejectedValue(conflict);
    const deployment = makeDeployment({
      readNamespacedPod: vi.fn().mockRejectedValue(notFound), // no legacy bare pod
      readNamespacedDeployment,
      createNamespacedDeployment,
    });
    vi.spyOn(
      deployment as unknown as { getCatalogItem: () => unknown },
      "getCatalogItem",
    ).mockResolvedValue({ localConfig: { dockerImage: "img" } });
    vi.spyOn(
      deployment as unknown as { needsHttpPort: () => unknown },
      "needsHttpPort",
    ).mockResolvedValue(false);
    vi.spyOn(
      deployment as unknown as { generateDeploymentSpec: () => unknown },
      "generateDeploymentSpec",
    ).mockReturnValue({});
    vi.spyOn(
      deployment as unknown as {
        checkPodContainerStatusesForFailure: () => unknown;
      },
      "checkPodContainerStatusesForFailure",
    ).mockResolvedValue({ hasFailed: false, isTransientImagePull: false });
    vi.spyOn(
      deployment as unknown as { ensureHttpServerConfigured: () => unknown },
      "ensureHttpServerConfigured",
    ).mockResolvedValue(undefined);
    const applySpy = vi
      .spyOn(deployment, "applyK8sNetworkPolicy")
      .mockResolvedValue(undefined);

    await expect(deployment.startOrCreateDeployment()).resolves.toBeUndefined();
    // Re-read on conflict (not a blind "continue"), and no create-retry loop.
    expect(readNamespacedDeployment.mock.calls.length).toBeGreaterThanOrEqual(
      2,
    );
    expect(createNamespacedDeployment).toHaveBeenCalledTimes(1);
    expect(applySpy).toHaveBeenCalled();
  });

  // Regression: the reconcile path for an existing-but-not-ready deployment must
  // also (re)apply the egress policy before HTTP config, so a slow or failing
  // Service setup can't leave an already-created pod on the deny-all baseline.
  test("reapplies the egress policy before HTTP config on a not-ready deployment, even when HTTP config fails", async () => {
    const deployment = makeDeployment({
      readNamespacedPod: vi.fn().mockRejectedValue(notFound), // no legacy bare pod
      readNamespacedDeployment: vi.fn().mockResolvedValue({ status: {} }), // exists, not ready
    });
    vi.spyOn(
      deployment as unknown as {
        checkPodContainerStatusesForFailure: () => unknown;
      },
      "checkPodContainerStatusesForFailure",
    ).mockResolvedValue({ hasFailed: false, isTransientImagePull: false });
    const applySpy = vi
      .spyOn(deployment, "applyK8sNetworkPolicy")
      .mockResolvedValue(undefined);
    const httpSpy = vi
      .spyOn(
        deployment as unknown as { ensureHttpServerConfigured: () => unknown },
        "ensureHttpServerConfigured",
      )
      .mockRejectedValue(new Error("Service setup failed"));

    await expect(deployment.startOrCreateDeployment()).rejects.toThrow(
      "Service setup failed",
    );

    // The policy was (re)applied before — and independently of — the HTTP failure.
    expect(applySpy).toHaveBeenCalled();
    expect(applySpy.mock.invocationCallOrder[0]).toBeLessThan(
      httpSpy.mock.invocationCallOrder[0],
    );
  });

  describe("waitForDeploymentAbsent", () => {
    test("resolves once the deployment returns 404", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({}) // still present
        .mockRejectedValue(notFound); // then gone
      const deployment = makeDeployment({ readNamespacedDeployment });

      await expect(
        // @ts-expect-error - exercising a private method directly
        deployment.waitForDeploymentAbsent(5, 1),
      ).resolves.toBeUndefined();
    });

    test("throws if the deployment never disappears", async () => {
      const readNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({ readNamespacedDeployment });

      await expect(
        // @ts-expect-error - exercising a private method directly
        deployment.waitForDeploymentAbsent(2, 1),
      ).rejects.toThrow(/was not deleted after 2 attempts/);
    });
  });
});

describe("K8sDeployment transient API-server errors (429/5xx)", () => {
  function createDeployment(
    mockK8sApi: Partial<k8s.CoreV1Api>,
    mockK8sAppsApi: Partial<k8s.AppsV1Api>,
  ): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      // No catalogId: startOrCreateDeployment must not depend on a catalog
      // row existing for these state-machine tests.
      catalogId: null,
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi as k8s.CoreV1Api,
      k8sAppsApi: mockK8sAppsApi as k8s.AppsV1Api,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  // Shaped like the client's ApiException: an Error carrying `code` and the
  // API server's Priority & Fairness response headers.
  const throttledError = Object.assign(
    new Error(
      'HTTP-Code: 429 Message: Unknown API Status Code! Body: "Too many requests, please try again later.\\n"',
    ),
    { code: 429, headers: { "retry-after": "0.001" } },
  );

  test("a throttled reconcile leaves state pending (retryable), not failed", async () => {
    const readDeployment = vi.fn().mockRejectedValue(throttledError);
    const deployment = createDeployment(
      { readNamespacedPod: vi.fn().mockRejectedValue({ statusCode: 404 }) },
      { readNamespacedDeployment: readDeployment },
    );

    await expect(deployment.startOrCreateDeployment()).rejects.toEqual(
      throttledError,
    );

    // The initial read is retried before giving up...
    expect(readDeployment).toHaveBeenCalledTimes(3);
    // ...and a still-throttled reconcile must not latch a terminal "failed":
    // the pod may be perfectly healthy — status polling re-reads the truth.
    expect(deployment.statusSummary.state).toBe("pending");
    expect(deployment.statusSummary.error).toContain("Too many requests");
  });

  test("a non-transient reconcile error still fails the deployment", async () => {
    const forbidden = { code: 403, message: "forbidden" };
    const deployment = createDeployment(
      { readNamespacedPod: vi.fn().mockRejectedValue({ statusCode: 404 }) },
      { readNamespacedDeployment: vi.fn().mockRejectedValue(forbidden) },
    );

    await expect(deployment.startOrCreateDeployment()).rejects.toEqual(
      forbidden,
    );
    expect(deployment.statusSummary.state).toBe("failed");
  });
});

describe("K8sDeployment.refreshState failed-state recovery", () => {
  const crashLoopPod: k8s.V1Pod = {
    metadata: {
      name: "mcp-test-server-abc12",
      creationTimestamp: new Date(),
    },
    status: {
      phase: "Running",
      containerStatuses: [
        {
          name: "mcp-server",
          restartCount: 3,
          state: {
            waiting: {
              reason: "CrashLoopBackOff",
              message: "back-off 5m0s restarting failed container",
            },
          },
        } as k8s.V1ContainerStatus,
      ],
    },
  };

  const healthyPod: k8s.V1Pod = {
    metadata: {
      name: "mcp-test-server-abc12",
      creationTimestamp: new Date(),
    },
    status: {
      phase: "Running",
      containerStatuses: [
        {
          name: "mcp-server",
          restartCount: 3,
          state: { running: { startedAt: new Date() } },
        } as k8s.V1ContainerStatus,
      ],
    },
  };

  function createDeployment(scenario: { healthy: boolean }): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      catalogId: null,
      secretId: null,
      ownerId: null,
      reinstallRequired: false,
      localInstallationStatus: "idle",
      localInstallationError: null,
      createdAt: new Date(),
      updatedAt: new Date(),
    } as unknown as McpServer;

    const mockK8sApi = {
      listNamespacedPod: vi.fn().mockImplementation(async () => ({
        items: [scenario.healthy ? healthyPod : crashLoopPod],
      })),
    } as unknown as k8s.CoreV1Api;

    const mockK8sAppsApi = {
      readNamespacedDeployment: vi.fn().mockImplementation(async () => ({
        status: { availableReplicas: scenario.healthy ? 1 : 0 },
      })),
    } as unknown as k8s.AppsV1Api;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: mockK8sApi,
      k8sAppsApi: mockK8sAppsApi,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  test("a failed deployment that is verifiably available again flips back to running", async () => {
    const scenario = { healthy: false };
    const deployment = createDeployment(scenario);

    // Drive the deployment into "failed" through the public refresh path:
    // a crashlooping pod with no available replicas.
    // @ts-expect-error - seeding an active state so refreshState evaluates it
    deployment.state = "running";
    await deployment.refreshState();
    expect(deployment.statusSummary.state).toBe("failed");
    expect(deployment.statusSummary.error).toContain("back-off");

    // The pod recovers (e.g. the failure was transient); the next poll must
    // self-heal instead of leaving the server red until a manual restart.
    scenario.healthy = true;
    await deployment.refreshState();
    expect(deployment.statusSummary.state).toBe("running");
    expect(deployment.statusSummary.error).toBeNull();
  });

  test("a genuinely broken deployment stays failed across refreshes", async () => {
    const scenario = { healthy: false };
    const deployment = createDeployment(scenario);

    // @ts-expect-error - seeding an active state so refreshState evaluates it
    deployment.state = "running";
    await deployment.refreshState();
    expect(deployment.statusSummary.state).toBe("failed");

    await deployment.refreshState();
    expect(deployment.statusSummary.state).toBe("failed");
    expect(deployment.statusSummary.error).toContain("back-off");
  });
});

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
describe("K8sDeployment idle hibernation", () => {
  const notFound = { statusCode: 404, message: "not found" };

  // Adoption behaves differently when the operator kill switch is set, so
  // reset it after the tests that flip it.
  afterEach(() => {
    config.orchestrator.mcpIdleHibernation.hardDisabled = false;
  });

  function makeDeployment(overrides?: {
    readNamespacedPod?: ReturnType<typeof vi.fn>;
    listNamespacedPod?: ReturnType<typeof vi.fn>;
    listNamespacedEvent?: ReturnType<typeof vi.fn>;
    readNamespacedDeployment?: ReturnType<typeof vi.fn>;
    patchNamespacedDeployment?: ReturnType<typeof vi.fn>;
    createNamespacedDeployment?: ReturnType<typeof vi.fn>;
    deleteNamespacedDeployment?: ReturnType<typeof vi.fn>;
  }): K8sDeployment {
    const mockMcpServer = {
      id: "test-server-id",
      name: "test-server",
      // null catalogId so getCatalogItem() short-circuits without a DB lookup
      catalogId: null,
    } as unknown as McpServer;

    return new K8sDeployment({
      mcpServer: mockMcpServer,
      k8sApi: {
        readNamespacedPod:
          overrides?.readNamespacedPod ?? vi.fn().mockRejectedValue(notFound),
        listNamespacedPod:
          overrides?.listNamespacedPod ??
          vi.fn().mockResolvedValue({ items: [] }),
        listNamespacedEvent:
          overrides?.listNamespacedEvent ??
          vi.fn().mockResolvedValue({ items: [] }),
      } as unknown as k8s.CoreV1Api,
      k8sAppsApi: {
        readNamespacedDeployment:
          overrides?.readNamespacedDeployment ?? vi.fn(),
        patchNamespacedDeployment:
          overrides?.patchNamespacedDeployment ?? vi.fn().mockResolvedValue({}),
        createNamespacedDeployment:
          overrides?.createNamespacedDeployment ??
          vi.fn().mockResolvedValue({}),
        deleteNamespacedDeployment:
          overrides?.deleteNamespacedDeployment ??
          vi.fn().mockResolvedValue({}),
      } as unknown as k8s.AppsV1Api,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: null,
    });
  }

  function seedState(
    deployment: K8sDeployment,
    state: "pending" | "running" | "failed" | "hibernated" | "waking",
  ): void {
    // @ts-expect-error - seeding a private property for testing
    deployment.state = state;
  }

  /** A read of a deployment carrying the hibernation annotation. */
  function annotatedDeploymentRead(replicas: number) {
    return {
      metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
      spec: { replicas },
      status: { availableReplicas: 0 },
    };
  }

  /**
   * Recover the Content-Type header a patch call's options set: the client's
   * `setHeaderOptions` packs it into a middleware whose `pre` stamps the
   * header onto the outgoing request, so replay that against a recorder.
   */
  function getPatchContentType(options: unknown): string | undefined {
    let contentType: string | undefined;
    const fakeRequest = {
      setHeaderParam: (key: string, value: string) => {
        if (key === "Content-Type") contentType = value;
      },
    };
    const middleware =
      (options as { middleware?: Array<{ pre: (req: unknown) => unknown }> })
        ?.middleware ?? [];
    for (const m of middleware) m.pre(fakeRequest);
    return contentType;
  }

  /**
   * What a real API server returns from the hibernate patch: the STORED
   * object, carrying the annotations it just accepted. The lifecycle writes
   * check their own post-condition against this response — an admission
   * webhook that strips our ownership marker while honouring the spec would
   * otherwise leave a deployment at zero replicas that nothing may ever wake —
   * so a fake that returns `{}` is not a stand-in for the real thing.
   */
  const hibernatedResponse = {
    metadata: {
      annotations: {
        [MCP_HIBERNATED_ANNOTATION]: "true",
        [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "1",
      },
    },
    spec: { replicas: 0 },
  } as unknown as k8s.V1Deployment;
  const runningPod = {
    metadata: { name: "test-server-abc123", creationTimestamp: new Date() },
    status: {
      phase: "Running",
      conditions: [{ type: "Ready", status: "True" }],
      containerStatuses: [
        {
          name: "mcp-server",
          ready: true,
          restartCount: 0,
          state: { running: {} },
        },
      ],
    },
  } as k8s.V1Pod;

  describe("hibernate", () => {
    test("sends a single merge patch scaling to 0 with both annotations, and flips state to hibernated", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ spec: { replicas: 1 } });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await deployment.hibernate();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      const [request, options] = patchNamespacedDeployment.mock.calls[0];
      expect(request).toEqual({
        name: deployment.k8sDeploymentName,
        namespace: "default",
        body: {
          metadata: {
            annotations: {
              [MCP_HIBERNATED_ANNOTATION]: "true",
              [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "1",
            },
          },
          spec: { replicas: 0 },
        },
      });
      expect(getPatchContentType(options)).toBe("application/merge-patch+json");
      expect(deployment.statusSummary.state).toBe("hibernated");
      expect(deployment.statusSummary.message).toBe("Hibernated (idle)");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("records the CURRENT replica count in the pre-hibernation annotation", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue({ spec: { replicas: 3 } });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await deployment.hibernate();

      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(
        request.body.metadata.annotations[
          MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION
        ],
      ).toBe("3");
    });

    test("clears cached pod telemetry so statusSummary stops reporting a dead pod", async () => {
      const runningRead = {
        metadata: { annotations: {} },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      };
      const readNamespacedDeployment = vi.fn().mockResolvedValue(runningRead);
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
        patchNamespacedDeployment: vi
          .fn()
          .mockResolvedValue(hibernatedResponse),
      });
      seedState(deployment, "running");
      // Populate the pod telemetry cache through the public refresh path.
      await deployment.refreshState();
      expect(deployment.statusSummary.podName).toBe("test-server-abc123");

      await deployment.hibernate();

      expect(deployment.statusSummary.podName).toBeUndefined();
      expect(deployment.statusSummary.podAge).toBeUndefined();
      expect(deployment.statusSummary.restartCount).toBe(0);
    });

    test("propagates k8s errors and refreshes the cached state from cluster truth", async () => {
      const patchError = { code: 403, message: "forbidden" };
      const patchNamespacedDeployment = vi.fn().mockRejectedValue(patchError);
      // The error-path refresh reads the cluster: this deployment is still
      // untouched (no annotation, replicas 1, available) — so the cached
      // state converges back to what actually holds: "running".
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).rejects.toEqual(patchError);
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("a patch failure that actually committed converges the cached state to hibernated", async () => {
      const patchError = { code: 504, message: "gateway timeout" };
      const patchNamespacedDeployment = vi.fn().mockRejectedValue(patchError);
      // First read (record replicas): still up. Refresh read (error path):
      // the patch actually landed — annotation present, replicas 0.
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({ spec: { replicas: 1 } })
        .mockResolvedValue(annotatedDeploymentRead(0));
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).rejects.toEqual(patchError);
      expect(deployment.statusSummary.state).toBe("hibernated");
    });

    test("an already-hibernated deployment is a legal no-op, not a second patch", async () => {
      // Another replica (or an earlier sweep) got there first. Patching again
      // would record a pre-hibernation count of 0 — and a later wake would
      // "restore" a deployment that used to run three replicas to one.
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).resolves.toEqual({
        hibernated: false,
        reason: "already-hibernated",
      });

      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
      // Still reported as asleep: that is what the cluster says.
      expect(deployment.statusSummary.state).toBe("hibernated");
    });

    test("a zero-replica deployment WITHOUT our annotation is left alone entirely", async () => {
      // An operator scaled it down. Claiming it would let a later wake undo a
      // deliberate human decision.
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).resolves.toEqual({
        hibernated: false,
        reason: "not-ours",
      });

      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("the scale-to-zero carries the read's resourceVersion as a compare-and-swap", async () => {
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
          },
        },
        spec: { replicas: 0 },
      });
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {}, resourceVersion: "4711" },
        spec: { replicas: 2 },
        status: { availableReplicas: 2 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).resolves.toEqual({
        hibernated: true,
      });

      // The precondition is what makes this safe across replicas: the API
      // server rejects the patch outright if anything wrote in between.
      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body.metadata.resourceVersion).toBe("4711");
    });

    test("refuses to sleep a deployment that is mid-wake, and issues no patch", async () => {
      // Our own marker with replicas UP is the state the machine calls
      // "waking". Scaling it down here kills the pod the wake just started,
      // and tells the caller it may tear down pooled connections for a server
      // that is coming up to serve. A resourceVersion CAS cannot catch this:
      // nothing changed between the read and the write, so the CAS PASSES.
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          resourceVersion: "7",
        },
        spec: { replicas: 1 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      const result = await deployment.hibernate();

      expect(result).toEqual({ hibernated: false, reason: "waking" });
      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
    });

    test("a cluster that strips our ownership marker is not reported as hibernated", async () => {
      // An admission policy that drops unknown annotations while honouring the
      // spec leaves the deployment at zero replicas with nothing claiming it —
      // indistinguishable from an operator's own scale-to-zero, which nothing
      // is ever allowed to wake. Trusting our own patch would mint that orphan
      // once per idle window, silently.
      const strippedResponse = {
        metadata: { annotations: {} },
        spec: { replicas: 0 },
      } as unknown as k8s.V1Deployment;
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(strippedResponse);
      const readNamespacedDeployment = vi
        .fn()
        // the pre-write read, then the confirming re-read
        .mockResolvedValueOnce({
          metadata: { annotations: {}, resourceVersion: "3" },
          spec: { replicas: 1 },
        })
        .mockResolvedValue(strippedResponse);
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      const result = await deployment.hibernate();

      expect(result.hibernated).toBe(false);
      expect(deployment.statusSummary.state).not.toBe("hibernated");
      expect(deployment.statusSummary.error).toContain("Archestra-owned");
    });

    test("an unreadable confirmation is not acceptance: the hibernate fails closed and restores", async () => {
      // The response shows the marker stripped; the confirming re-read then
      // fails transiently. Treating that as success would record a hibernate
      // while the cluster may hold an unannotated zero-replica Deployment —
      // the orphan the wake path refuses to claim, dead until a human
      // intervenes. It must fail closed and run the guarded restore.
      const strippedResponse = {
        metadata: { annotations: {} },
        spec: { replicas: 0 },
      } as unknown as k8s.V1Deployment;
      const patchNamespacedDeployment = vi
        .fn()
        // the hibernate patch: admission stripped the marker
        .mockResolvedValueOnce(strippedResponse)
        // the restore patch: replicas put back
        .mockResolvedValue({
          metadata: { annotations: {} },
          spec: { replicas: 1 },
        });
      const readNamespacedDeployment = vi
        .fn()
        // the pre-write read
        .mockResolvedValueOnce({
          metadata: { annotations: {}, resourceVersion: "3" },
          spec: { replicas: 1 },
        })
        // the confirming re-read: unreadable
        .mockRejectedValueOnce({ statusCode: 500, message: "etcd timeout" })
        // the restore's own read: the orphan the hibernate may have minted
        .mockResolvedValue({
          metadata: { annotations: {}, resourceVersion: "4" },
          spec: { replicas: 0 },
          status: { availableReplicas: 0 },
        });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      const result = await deployment.hibernate();

      expect(result).toEqual({ hibernated: false, reason: "conflict" });
      expect(deployment.statusSummary.state).not.toBe("hibernated");
      expect(deployment.statusSummary.error).toContain(
        "could not be confirmed",
      );
      // The guarded restore put the replicas back.
      const restorePatches = patchNamespacedDeployment.mock.calls.filter(
        ([request]) => request?.body?.spec?.replicas === 1,
      );
      expect(restorePatches).toHaveLength(1);
    });

    test("an attempt superseded by a newer transition never lands its patch", async () => {
      // withDeadline releases the caller at 120s while the work keeps running.
      // That abandoned attempt must not still write on top of whatever
      // happened since, which is exactly what the generation counter is for.
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(hibernatedResponse);
      let releaseRead!: () => void;
      const readInFlight = new Promise<void>((resolve) => {
        releaseRead = resolve;
      });
      const readNamespacedDeployment = vi
        .fn()
        // the hibernate's read, held open
        .mockImplementationOnce(async () => {
          await readInFlight;
          return {
            metadata: { annotations: {}, resourceVersion: "3" },
            spec: { replicas: 1 },
          };
        })
        // everything after it sees a hibernated deployment, so the wake below
        // is a legal transition and bumps the generation
        .mockResolvedValue({
          metadata: {
            annotations: {
              [MCP_HIBERNATED_ANNOTATION]: "true",
              [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
            },
            resourceVersion: "4",
          },
          spec: { replicas: 0 },
        });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      const hibernating = deployment.hibernate();
      await deployment.beginWake();
      releaseRead();
      const result = await hibernating;

      expect(result.hibernated).toBe(false);
      // The wake's own scale-up is expected; a scale-to-zero from the
      // superseded attempt is not.
      const scaledToZero = patchNamespacedDeployment.mock.calls.filter(
        ([request]) => request?.body?.spec?.replicas === 0,
      );
      expect(scaledToZero).toEqual([]);
    });

    test("a lost compare-and-swap (409) abandons the hibernate silently", async () => {
      // Never hibernate on doubt: the replica count we read is now stale, so
      // there is nothing safe to record. The next sweep re-evaluates.
      const patchNamespacedDeployment = vi
        .fn()
        .mockRejectedValue({ statusCode: 409, message: "conflict" });
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {}, resourceVersion: "9" },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "running");

      await expect(deployment.hibernate()).resolves.toEqual({
        hibernated: false,
        reason: "conflict",
      });

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      expect(deployment.statusSummary.state).toBe("running");
    });
  });

  describe("beginWake / completeWake", () => {
    /**
     * What a real API server returns from either wake write: the STORED
     * object. Chosen to satisfy both post-conditions at once — replicas up for
     * the scale-up, marker gone for the finish — so a fake returning `{}`
     * cannot pass for a cluster that accepted the write.
     */
    const wakeWriteResponse = {
      metadata: { annotations: {} },
      spec: { replicas: 3 },
      status: { availableReplicas: 3, readyReplicas: 3 },
    } as unknown as k8s.V1Deployment;

    test("beginWake merge-patches replicas only (default 1), leaving the annotations in place", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(wakeWriteResponse);
      // No pre-hibernation-replicas annotation recorded (e.g. hibernated by
      // an older build) — restore the default of 1.
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      const [request, options] = patchNamespacedDeployment.mock.calls[0];
      // Exact body match: replicas only — no metadata/annotations key at all,
      // so the merge patch cannot touch the hibernation annotations.
      expect(request).toEqual({
        name: deployment.k8sDeploymentName,
        namespace: "default",
        body: { spec: { replicas: 1 } },
      });
      expect(getPatchContentType(options)).toBe("application/merge-patch+json");
      // Not "pending": a scale-up from idle is its own calm state, so the UI
      // never shows a bare "0/1" that reads as an outage.
      expect(deployment.statusSummary.state).toBe("waking");
      expect(deployment.statusSummary.message).toBe("Waking (from idle)");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("beginWake restores the recorded pre-hibernation replica count", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(wakeWriteResponse);
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "3",
          },
        },
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body).toEqual({ spec: { replicas: 3 } });
    });

    test("beginWake clamps a garbage or sub-1 recorded count to 1", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(wakeWriteResponse);
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "0",
          },
        },
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body).toEqual({ spec: { replicas: 1 } });
    });

    test("completeWake deletes BOTH annotations via merge-patch nulls and flips state to running", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(wakeWriteResponse);
      // The shape a wake is actually in when completeWake lands: beginWake
      // scaled it up, the annotations are still on it, the readiness wait
      // confirmed it. completeWake now REQUIRES that shape — landing this
      // write on a deployment something re-slept in the meantime is what
      // erased the ownership marker and orphaned the deployment for good.
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: "true",
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "1",
          },
          resourceVersion: "11",
        },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 1 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "waking");

      await deployment.completeWake();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      const [request, options] = patchNamespacedDeployment.mock.calls[0];
      expect(request).toEqual({
        name: deployment.k8sDeploymentName,
        namespace: "default",
        body: {
          metadata: {
            // The compare-and-swap this write used to go out without.
            resourceVersion: "11",
            annotations: {
              [MCP_HIBERNATED_ANNOTATION]: null,
              [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: null,
            },
          },
        },
      });
      expect(getPatchContentType(options)).toBe("application/merge-patch+json");
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("completeWake converges without recursion when availability precedes readiness", async () => {
      const patchNamespacedDeployment = vi.fn();
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          resourceVersion: "12",
        },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 0 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "waking");

      await expect(deployment.completeWake()).resolves.toBe("waking");
      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
    });

    test("beginWake carries the read's resourceVersion as a compare-and-swap", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(wakeWriteResponse);
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: {
          annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          resourceVersion: "1234",
        },
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body).toEqual({
        metadata: { resourceVersion: "1234" },
        spec: { replicas: 1 },
      });
    });

    test("a lost wake race retries once when the deployment is still hibernated", async () => {
      // Unlike a hibernate, a wake is safe to insist on: the deployment is
      // still asleep and somebody has to bring it back. Only the stale
      // precondition needs refreshing.
      const patchNamespacedDeployment = vi
        .fn()
        .mockRejectedValueOnce({ statusCode: 409, message: "conflict" })
        .mockResolvedValue(wakeWriteResponse);
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({
          metadata: {
            annotations: {
              [MCP_HIBERNATED_ANNOTATION]: "true",
              [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
            },
            resourceVersion: "1",
          },
          spec: { replicas: 0 },
          status: { availableReplicas: 0 },
        })
        .mockResolvedValue({
          metadata: {
            annotations: {
              [MCP_HIBERNATED_ANNOTATION]: "true",
              [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: "2",
            },
            resourceVersion: "2",
          },
          spec: { replicas: 0 },
          status: { availableReplicas: 0 },
        });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(2);
      expect(patchNamespacedDeployment.mock.calls[1][0].body).toEqual({
        metadata: { resourceVersion: "2" },
        spec: { replicas: 2 },
      });
      expect(deployment.statusSummary.state).toBe("waking");
    });

    test("a lost wake race whose re-read is no longer hibernated converges instead of scaling twice", async () => {
      // Another replica already woke it. Scaling it a second time would fight
      // them; the readiness wait the caller runs next rides along with the
      // wake that is already in progress.
      const patchNamespacedDeployment = vi
        .fn()
        .mockRejectedValueOnce({ statusCode: 409, message: "conflict" })
        .mockResolvedValue({});
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce({
          metadata: {
            annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
            resourceVersion: "1",
          },
          spec: { replicas: 0 },
          status: { availableReplicas: 0 },
        })
        .mockResolvedValue({
          metadata: { annotations: {}, resourceVersion: "3" },
          spec: { replicas: 1 },
          status: { availableReplicas: 1 },
        });
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      // Converged on cluster truth rather than guessing.
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("beginWake and completeWake propagate k8s errors", async () => {
      const patchError = { code: 500, message: "boom" };
      const patchNamespacedDeployment = vi.fn().mockRejectedValue(patchError);
      const asleep = {
        metadata: {
          annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          resourceVersion: "1",
        },
        spec: { replicas: 0 },
      };
      const readyButAnnotated = {
        metadata: {
          annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          resourceVersion: "2",
        },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 1 },
      };
      // Each failed patch is followed by a confirming read. Keep that read in
      // the old shape so an ambiguous error is not mistaken for a committed
      // transition.
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce(asleep)
        .mockResolvedValueOnce(asleep)
        .mockResolvedValueOnce(readyButAnnotated)
        .mockResolvedValue(readyButAnnotated);
      const deployment = makeDeployment({
        patchNamespacedDeployment,
        readNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await expect(deployment.beginWake()).rejects.toEqual(patchError);
      await expect(deployment.completeWake()).rejects.toEqual(patchError);
    });
  });

  describe("refreshState", () => {
    test("replicas 0 with the annotation refreshes to hibernated, not pending", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const deployment = makeDeployment({ readNamespacedDeployment });
      seedState(deployment, "running");

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("hibernated");
      expect(deployment.statusSummary.message).toBe("Hibernated (idle)");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("a hibernated deployment is still refreshed (not skipped by the state guard)", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const deployment = makeDeployment({ readNamespacedDeployment });
      seedState(deployment, "hibernated");

      await deployment.refreshState();

      expect(readNamespacedDeployment).toHaveBeenCalled();
      expect(deployment.statusSummary.state).toBe("hibernated");
    });

    test("pod telemetry is cleared once the hibernated deployment's pod is gone", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      // First refresh still finds the Terminating pod (repopulating the
      // caches hibernate() cleared); the second finds nothing.
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              metadata: {
                name: "test-server-pod-abc",
                creationTimestamp: "2026-08-06T10:00:00Z",
              },
              status: {
                phase: "Running",
                containerStatuses: [{ name: "mcp-server", restartCount: 2 }],
              },
            },
          ],
        })
        .mockResolvedValue({ items: [] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "hibernated");

      await deployment.refreshState();
      expect(deployment.statusSummary.podName).toBe("test-server-pod-abc");

      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("hibernated");
      expect(deployment.statusSummary.podName).toBeUndefined();
      expect(deployment.statusSummary.podAge).toBeUndefined();
      expect(deployment.statusSummary.restartCount).toBe(0);
    });

    test("a FAILED pod lookup leaves the telemetry alone instead of reporting no pod", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValueOnce({
          items: [
            {
              metadata: {
                name: "test-server-pod-abc",
                creationTimestamp: "2026-08-06T10:00:00Z",
              },
              status: {
                phase: "Running",
                containerStatuses: [{ name: "mcp-server", restartCount: 2 }],
              },
            },
          ],
        })
        .mockRejectedValue({ statusCode: 429, message: "too many requests" });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "hibernated");

      await deployment.refreshState();
      expect(deployment.statusSummary.podName).toBe("test-server-pod-abc");

      // A throttled API server says nothing about the pod. Clearing here would
      // erase a live pod's identity, age and restart count on every 429.
      await deployment.refreshState();
      expect(deployment.statusSummary.podName).toBe("test-server-pod-abc");
      expect(deployment.statusSummary.restartCount).toBe(2);
      // ...and the state evaluation still runs on the deployment read.
      expect(deployment.statusSummary.state).toBe("hibernated");
    });

    test("removing the annotation externally releases the deployment instead of pinning it hibernated", async () => {
      // An operator cleared our annotation but the deployment is still at 0.
      // Nothing here is ours anymore, and no branch could ever clear the
      // cached state again — it read "Hibernated" in the UI forever.
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({ readNamespacedDeployment });
      seedState(deployment, "hibernated");

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("pending");
    });

    test("a refresh in flight when a hibernate lands does not overwrite it", async () => {
      // The refresh's pod lookup resolves only once the test says so, so the
      // hibernate lands in the middle of it — the ordering that had a stale
      // "running" reading overwrite "hibernated", leaving the manager routing
      // tool calls to a pod that had already been scaled away.
      let releasePodList!: () => void;
      const podListInFlight = new Promise<void>((resolve) => {
        releasePodList = resolve;
      });
      const listNamespacedPod = vi
        .fn()
        .mockImplementationOnce(async () => {
          await podListInFlight;
          return { items: [runningPod] };
        })
        .mockResolvedValue({ items: [] });
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
        patchNamespacedDeployment: vi
          .fn()
          .mockResolvedValue(hibernatedResponse),
      });
      seedState(deployment, "running");

      const refresh = deployment.refreshState();
      await deployment.hibernate();
      releasePodList();
      await refresh;

      expect(deployment.statusSummary.state).toBe("hibernated");
      // The same stale reading must not resurrect the dead pod's telemetry.
      expect(deployment.statusSummary.podName).toBeUndefined();
    });

    test("replicas >= 1 with the annotation but NOT yet available refreshes to waking", async () => {
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({ readNamespacedDeployment });
      seedState(deployment, "hibernated");

      await deployment.refreshState();

      // The annotation is only removed once the deployment is verifiably up,
      // so until then the deployment is "waking" — an expected, calm state,
      // not a half-broken "pending".
      expect(deployment.statusSummary.state).toBe("waking");
      expect(deployment.statusSummary.message).toBe("Waking (from idle)");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("a waking deployment is still refreshed (not skipped by the state guard) and converges to running", async () => {
      // The wake finished: replicas up, available, annotation already removed
      // by completeWake.
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "waking");

      await deployment.refreshState();

      expect(readNamespacedDeployment).toHaveBeenCalled();
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("SELF-HEAL: an available deployment still carrying the annotation completes the wake on refresh", async () => {
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: {} },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 1 },
      });
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 1 },
      });
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
        patchNamespacedDeployment,
      });
      // A wake whose completeWake patch failed (or whose process crashed)
      // left annotation + replicas >= 1; the watcher-triggered refresh must
      // finish the job instead of wedging the state at "pending" forever.
      seedState(deployment, "pending");

      await deployment.refreshState();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      const [request] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body).toEqual({
        metadata: {
          annotations: {
            [MCP_HIBERNATED_ANNOTATION]: null,
            [MCP_PRE_HIBERNATION_REPLICAS_ANNOTATION]: null,
          },
        },
      });
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("SELF-HEAL patch failure stays pending so the next refresh retries", async () => {
      const patchNamespacedDeployment = vi
        .fn()
        .mockRejectedValue({ code: 500, message: "boom" });
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
        status: { availableReplicas: 1, readyReplicas: 1 },
      });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        patchNamespacedDeployment,
      });
      seedState(deployment, "pending");

      await expect(deployment.refreshState()).resolves.toBeUndefined();

      expect(deployment.statusSummary.state).toBe("pending");
    });

    test("a demand-path refresh propagates cluster read failures", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: vi
          .fn()
          .mockRejectedValue(new Error("api unavailable")),
      });
      seedState(deployment, "running");

      await expect(
        deployment.refreshState({ throwOnError: true }),
      ).rejects.toThrow("api unavailable");
      expect(deployment.statusSummary.state).toBe("running");
    });

    test("replicas 0 WITHOUT the annotation keeps the existing debounced downgrade behavior", async () => {
      // Externally scaled to zero — not ours. The pre-hibernation behavior
      // applies: a running deployment only downgrades to pending after
      // several consecutive misses (RUNNING_MISS_THRESHOLD = 3).
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        spec: { replicas: 0 },
        status: { availableReplicas: 0 },
      });
      const deployment = makeDeployment({ readNamespacedDeployment });
      seedState(deployment, "running");

      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("running");
      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("running");
      await deployment.refreshState();
      expect(deployment.statusSummary.state).toBe("pending");
    });
  });

  describe("startOrCreateDeployment adoption", () => {
    test("adopts an existing zero-replica annotated deployment as hibernated without recreating or scaling it", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
      });
      const createNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deleteNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        readNamespacedDeployment,
        patchNamespacedDeployment,
        createNamespacedDeployment,
        deleteNamespacedDeployment,
      });
      const applySpy = vi
        .spyOn(deployment, "applyK8sNetworkPolicy")
        .mockResolvedValue(undefined);
      const httpSpy = vi
        .spyOn(
          deployment as unknown as {
            ensureHttpServerConfigured: () => unknown;
          },
          "ensureHttpServerConfigured",
        )
        .mockResolvedValue(undefined);
      const runFencedMutation: ClusterLeaseGuard["runFencedMutation"] = vi.fn(
        async (fn) => fn({} as never),
      );

      await expect(
        deployment.startOrCreateDeployment(undefined, { runFencedMutation }),
      ).resolves.toBeUndefined();

      expect(deployment.statusSummary.state).toBe("hibernated");
      // Adopted as-is: not recreated, not deleted, and never scaled up.
      expect(createNamespacedDeployment).not.toHaveBeenCalled();
      expect(deleteNamespacedDeployment).not.toHaveBeenCalled();
      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
      // The egress policy and HTTP Service stay reconciled while asleep, so a
      // wake only needs to scale up.
      expect(applySpy).toHaveBeenCalled();
      expect(httpSpy).toHaveBeenCalled();
      expect(runFencedMutation).toHaveBeenCalledTimes(2);
    });

    test("scales a hibernated deployment back up when idle hibernation has been turned off", async () => {
      config.orchestrator.mcpIdleHibernation.hardDisabled = true;
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(0));
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
      });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        patchNamespacedDeployment,
      });
      vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(
        undefined,
      );
      vi.spyOn(
        deployment as unknown as { ensureHttpServerConfigured: () => unknown },
        "ensureHttpServerConfigured",
      ).mockResolvedValue(undefined);

      await deployment.startOrCreateDeployment();

      // Setting the window back to 0 means "always on". Adopting the sleeping
      // deployment as-is would strand it: no sweeper runs, so only a tool call
      // would ever bring it back.
      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      expect(patchNamespacedDeployment.mock.calls[0][0].body).toEqual({
        spec: { replicas: 1 },
      });
      expect(deployment.statusSummary.state).toBe("waking");
    });

    test("adopts an annotated deployment already scaled back up as waking, not as a cold pending start", async () => {
      // A restart mid-wake: replicas are back but the annotation is only
      // dropped once the deployment is verifiably up.
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(annotatedDeploymentRead(1));
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
      });
      const createNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        readNamespacedDeployment,
        patchNamespacedDeployment,
        createNamespacedDeployment,
      });
      vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(
        undefined,
      );
      vi.spyOn(
        deployment as unknown as {
          ensureHttpServerConfigured: () => unknown;
        },
        "ensureHttpServerConfigured",
      ).mockResolvedValue(undefined);

      await expect(
        deployment.startOrCreateDeployment(),
      ).resolves.toBeUndefined();

      expect(deployment.statusSummary.state).toBe("waking");
      expect(createNamespacedDeployment).not.toHaveBeenCalled();
    });
  });

  describe("waitForDeploymentReady during a wake", () => {
    test("a waking deployment (annotation still present) passes readiness once available with a Running pod", async () => {
      const readNamespacedDeployment = vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
        status: { availableReplicas: 1 },
      });
      const listNamespacedPod = vi
        .fn()
        .mockResolvedValue({ items: [runningPod] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
      });
      seedState(deployment, "waking");

      await expect(
        deployment.waitForDeploymentReady(5, 1),
      ).resolves.toBeUndefined();
      // Readiness itself ignores the annotation; the manager removes it via
      // completeWake after this returns.
      expect(deployment.statusSummary.state).toBe("running");
      expect(deployment.statusSummary.error).toBeNull();
    });

    const notReadyDeploymentRead = () =>
      vi.fn().mockResolvedValue({
        metadata: { annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" } },
        spec: { replicas: 1 },
        status: { availableReplicas: 0 },
      });

    /** A pod the scheduler has refused, with the wording it gave. */
    function unschedulablePod(message: string, ageMs = 60 * 1000): k8s.V1Pod {
      return {
        metadata: {
          name: "test-server-abc123",
          creationTimestamp: new Date(Date.now() - ageMs),
        },
        status: {
          phase: "Pending",
          conditions: [
            { type: "PodScheduled", status: "False", message },
          ] as k8s.V1PodCondition[],
        },
      } as k8s.V1Pod;
    }

    /** A pod that got a node and is now stuck pulling its image. */
    const pullingPod = {
      metadata: { name: "test-server-abc123", creationTimestamp: new Date() },
      status: {
        phase: "Pending",
        conditions: [
          { type: "PodScheduled", status: "True" },
        ] as k8s.V1PodCondition[],
        containerStatuses: [
          {
            name: "mcp-server",
            ready: false,
            restartCount: 0,
            state: {
              waiting: {
                reason: "ImagePullBackOff",
                message: 'Back-off pulling image "ghcr.io/example/mcp:latest"',
              },
            },
          },
        ],
      },
    } as k8s.V1Pod;

    function warningEvent(message: string) {
      return {
        type: "Warning",
        message,
        lastTimestamp: new Date(),
        involvedObject: { name: "mcp-test-server-7d9f" },
      };
    }

    test("rides out resource pressure and ends on a retryable capacity error", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [
            unschedulablePod("0/3 nodes are available: 3 Insufficient cpu."),
          ],
        }),
      });
      seedState(deployment, "waking");

      await expect(
        deployment.waitForDeploymentReady(3, 1, {
          waitOutUnschedulablePods: true,
        }),
      ).rejects.toThrow(/cannot schedule.*Insufficient cpu/);
      // Branding a full-but-healthy cluster "failed" would stop the agent
      // from retrying at the one moment retrying is exactly right.
      expect(deployment.statusSummary.state).not.toBe("failed");
    });

    // Nothing about these clears itself, so waiting them out is an infinite
    // retry loop rather than patience.
    test.each([
      "0/3 nodes are available: 3 node(s) didn't match Pod's node affinity/selector.",
      "0/3 nodes are available: 3 node(s) had untolerated taint {dedicated: gpu}.",
      "0/2 nodes are available: 2 pod has unbound immediate PersistentVolumeClaims.",
    ])("still fails a wake fast on: %s", async (message) => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedPod: vi
          .fn()
          .mockResolvedValue({ items: [unschedulablePod(message)] }),
      });
      seedState(deployment, "waking");

      await expect(
        deployment.waitForDeploymentReady(3, 1, {
          waitOutUnschedulablePods: true,
        }),
      ).rejects.toThrow(/failed: Pod scheduling failed/);
      expect(deployment.statusSummary.state).toBe("failed");
    });

    test("an exhausted namespace quota surfaces as capacity, not as a failed deployment", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedEvent: vi.fn().mockResolvedValue({
          items: [
            warningEvent(
              'pods "mcp-test-server-7d9f" is forbidden: exceeded quota: mcp-quota, requested: pods=1, used: pods=10, limited: pods=10',
            ),
          ],
        }),
      });
      seedState(deployment, "waking");

      await expect(
        deployment.waitForDeploymentReady(6, 1, {
          waitOutUnschedulablePods: true,
        }),
      ).rejects.toThrow(/cannot schedule.*exceeded quota/);
      expect(deployment.statusSummary.state).not.toBe("failed");
    });

    test("a non-capacity warning event still ends the wake as failed", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedEvent: vi.fn().mockResolvedValue({
          items: [
            warningEvent(
              'error looking up service account default/missing-sa: serviceaccount "missing-sa" not found',
            ),
          ],
        }),
      });
      seedState(deployment, "waking");

      await expect(
        deployment.waitForDeploymentReady(6, 1, {
          waitOutUnschedulablePods: true,
        }),
      ).rejects.toThrow(/failed: Invalid ServiceAccount/);
      expect(deployment.statusSummary.state).toBe("failed");
    });

    test("a wake that waits for a node and then fails to pull reports the pull error", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedPod: vi
          .fn()
          .mockResolvedValueOnce({
            items: [
              unschedulablePod("0/3 nodes are available: 3 Insufficient cpu."),
            ],
          })
          .mockResolvedValue({ items: [pullingPod] }),
      });
      seedState(deployment, "waking");

      // Capacity pressure is over the moment the pod lands on a node; keeping
      // it latched would hide the pull failure that actually ended the wait.
      await expect(
        deployment.waitForDeploymentReady(3, 1, {
          waitOutUnschedulablePods: true,
        }),
      ).rejects.toThrow(/did not become ready.*ImagePullBackOff/);
    });

    test("a capacity timeout still reports a pull error seen in the same wait", async () => {
      // A rollout can hold both at once: the outgoing pod is stuck pulling
      // while its replacement finds no room. Reporting only the capacity half
      // sends the operator looking for nodes when the image is also broken.
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [
            pullingPod,
            unschedulablePod("0/3 nodes are available: 3 Insufficient cpu."),
          ],
        }),
      });
      seedState(deployment, "waking");

      const error: unknown = await deployment
        .waitForDeploymentReady(3, 1, { waitOutUnschedulablePods: true })
        .then(() => null)
        .catch((thrown: unknown) => thrown);

      expect(error).toBeInstanceOf(McpServerUnschedulableError);
      const unschedulable = error as McpServerUnschedulableError;
      expect(unschedulable.message).toMatch(/Insufficient cpu/);
      expect(unschedulable.message).toMatch(/ImagePullBackOff/);
      // Callers quote this verbatim as the scheduler's own words, so the pull
      // error must not leak into it.
      expect(unschedulable.schedulerMessage).not.toMatch(/ImagePullBackOff/);
    });

    test("without the wake option, resource pressure keeps failing fast", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: notReadyDeploymentRead(),
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [
            unschedulablePod("0/3 nodes are available: 3 Insufficient cpu."),
          ],
        }),
      });

      await expect(
        deployment.waitForDeploymentReady(3, 1, {
          waitOutUnschedulablePods: false,
        }),
      ).rejects.toThrow(/failed: Pod scheduling failed/);
      expect(deployment.statusSummary.state).toBe("failed");
    });
  });

  describe("assessWakeImageCache", () => {
    const image = "ghcr.io/my-org/custom-mcp-server:v2.1.0";

    function deploymentRead(container: Partial<k8s.V1Container>) {
      return {
        spec: { template: { spec: { containers: [container] } } },
      };
    }

    test("reports the image the wake will run and the policy that decides whether the registry is needed", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValue(
          deploymentRead({ image, imagePullPolicy: "Always" }),
        );
      const listNamespacedPod = vi.fn().mockResolvedValue({ items: [] });
      const deployment = makeDeployment({
        readNamespacedDeployment,
        listNamespacedPod,
      });

      await expect(deployment.assessWakeImageCache()).resolves.toEqual({
        image,
        pullPolicy: "Always",
      });
    });

    // The platform's Role is namespace-scoped, so a cluster-scoped node read
    // is a 403 on every real install — the assessment must not depend on one.
    test("reads nothing outside its own namespace", async () => {
      const listNode = vi.fn();
      const deployment = makeDeployment({
        readNamespacedDeployment: vi
          .fn()
          .mockResolvedValue(
            deploymentRead({ image, imagePullPolicy: "IfNotPresent" }),
          ),
      });
      // @ts-expect-error - a node read would have to come through this client
      deployment.k8sApi.listNode = listNode;

      await expect(deployment.assessWakeImageCache()).resolves.not.toBeNull();
      expect(listNode).not.toHaveBeenCalled();
    });

    test("falls back to the cache-tolerant policy when the container omits one", async () => {
      const deployment = makeDeployment({
        readNamespacedDeployment: vi
          .fn()
          .mockResolvedValue(deploymentRead({ image })),
      });

      await expect(deployment.assessWakeImageCache()).resolves.toMatchObject({
        pullPolicy: "IfNotPresent",
      });
    });

    test.each([
      {
        name: "the deployment does not exist",
        makeOverrides: () => ({
          readNamespacedDeployment: vi.fn().mockRejectedValue(notFound),
        }),
      },
      {
        name: "the deployment read fails",
        makeOverrides: () => ({
          readNamespacedDeployment: vi
            .fn()
            .mockRejectedValue(new Error("apiserver unavailable")),
        }),
      },
      {
        name: "the deployment has no container image",
        makeOverrides: () => ({
          readNamespacedDeployment: vi
            .fn()
            .mockResolvedValue(deploymentRead({ name: "mcp-server" })),
        }),
      },
    ])(
      "returns null instead of throwing when $name",
      async ({ makeOverrides }) => {
        const deployment = makeDeployment(makeOverrides());

        await expect(deployment.assessWakeImageCache()).resolves.toBeNull();
      },
    );
  });
});
// SPDX-SnippetEnd

describe("K8sDeployment default base image follow", () => {
  const notFound = { statusCode: 404, message: "not found" };
  const baseImage = config.orchestrator.mcpServerBaseImage;
  const oldBaseImage = "registry.example.com/mcp-server-base:0.0.1-removed";
  const dockerImagePlaceholder = ["$", "{archestra.docker_image}"].join("");

  // Verbatim containerd wording (as carried into the back-off message).
  function missingImageMessage(image: string): string {
    return `Back-off pulling image "${image}": ErrImagePull: rpc error: code = NotFound desc = failed to pull and unpack image "${image}": failed to resolve reference "${image}": ${image}: not found`;
  }

  const defaultCatalog = {
    id: "test-catalog-id",
    localConfig: {},
    deploymentSpecYaml: null,
    multitenant: false,
  } as unknown as InternalMcpCatalog;

  function makeDeployment(params: {
    catalogItem: InternalMcpCatalog;
    readNamespacedDeployment: ReturnType<typeof vi.fn>;
    patchNamespacedDeployment: ReturnType<typeof vi.fn>;
    listNamespacedPod?: ReturnType<typeof vi.fn>;
    createNamespacedDeployment?: ReturnType<typeof vi.fn>;
  }): K8sDeployment {
    const deployment = new K8sDeployment({
      mcpServer: {
        id: "test-server-id",
        name: "test-server",
        catalogId: null,
      } as unknown as McpServer,
      k8sApi: {
        readNamespacedPod: vi.fn().mockRejectedValue(notFound),
        listNamespacedPod:
          params.listNamespacedPod ?? vi.fn().mockResolvedValue({ items: [] }),
        listNamespacedEvent: vi.fn().mockResolvedValue({ items: [] }),
      } as unknown as k8s.CoreV1Api,
      k8sAppsApi: {
        readNamespacedDeployment: params.readNamespacedDeployment,
        patchNamespacedDeployment: params.patchNamespacedDeployment,
        createNamespacedDeployment:
          params.createNamespacedDeployment ?? vi.fn().mockResolvedValue({}),
        deleteNamespacedDeployment: vi.fn().mockResolvedValue({}),
      } as unknown as k8s.AppsV1Api,
      k8sNetworkingApi: {} as k8s.NetworkingV1Api,
      k8sAttach: {} as Attach,
      k8sLog: {} as Log,
      k8sExec: {} as Exec,
      namespace: "default",
      catalogItem: params.catalogItem,
    });
    vi.spyOn(deployment, "applyK8sNetworkPolicy").mockResolvedValue(undefined);
    vi.spyOn(
      deployment as unknown as { ensureHttpServerConfigured: () => unknown },
      "ensureHttpServerConfigured",
    ).mockResolvedValue(undefined);
    return deployment;
  }

  function deploymentOn(params: {
    containers: Array<{ name: string; image: string }>;
    replicas?: number;
    annotations?: Record<string, string>;
  }): k8s.V1Deployment {
    return {
      metadata: { annotations: params.annotations },
      spec: {
        replicas: params.replicas ?? 1,
        template: {
          spec: {
            containers: params.containers.map((container) => ({
              ...container,
              imagePullPolicy: "IfNotPresent",
            })),
          },
        },
      },
      status: { availableReplicas: 0 },
    } as k8s.V1Deployment;
  }

  function podPulling(image: string, message: string): k8s.V1Pod {
    return {
      metadata: { name: "test-server-abc123", creationTimestamp: new Date() },
      spec: { containers: [{ name: "mcp-server", image }] },
      status: {
        phase: "Pending",
        containerStatuses: [
          {
            name: "mcp-server",
            image,
            ready: false,
            restartCount: 0,
            state: { waiting: { reason: "ImagePullBackOff", message } },
          },
        ],
      },
    } as k8s.V1Pod;
  }

  function patchContentType(options: unknown): string | undefined {
    let contentType: string | undefined;
    const fakeRequest = {
      setHeaderParam: (key: string, value: string) => {
        if (key === "Content-Type") contentType = value;
      },
    };
    const middleware =
      (options as { middleware?: Array<{ pre: (req: unknown) => unknown }> })
        ?.middleware ?? [];
    for (const m of middleware) m.pre(fakeRequest);
    return contentType;
  }

  function seedState(deployment: K8sDeployment, state: string): void {
    // @ts-expect-error - seeding a private property for testing
    deployment.state = state;
  }

  describe("startOrCreateDeployment adoption", () => {
    test("moves a default-base-image server off a deleted image and reports it as starting", async () => {
      const stale = deploymentOn({
        containers: [{ name: "mcp-server", image: oldBaseImage }],
      });
      const patchNamespacedDeployment = vi.fn().mockResolvedValue(
        deploymentOn({
          containers: [{ name: "mcp-server", image: baseImage }],
        }),
      );
      const createNamespacedDeployment = vi.fn();
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(stale),
        patchNamespacedDeployment,
        createNamespacedDeployment,
        // The old ReplicaSet's pod can never pull its image; it is replaced
        // once the new pod is ready.
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [podPulling(oldBaseImage, missingImageMessage(oldBaseImage))],
        }),
      });

      await deployment.startOrCreateDeployment();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      const [request, options] = patchNamespacedDeployment.mock.calls[0];
      expect(request.body).toEqual([
        {
          op: "test",
          path: "/spec/template/spec/containers/0/name",
          value: "mcp-server",
        },
        {
          op: "test",
          path: "/spec/template/spec/containers/0/image",
          value: oldBaseImage,
        },
        {
          op: "replace",
          path: "/spec/template/spec/containers/0/image",
          value: baseImage,
        },
        {
          op: "add",
          path: "/spec/template/spec/containers/0/imagePullPolicy",
          value: getMcpImagePullPolicy(baseImage),
        },
      ]);
      expect(patchContentType(options)).toBe("application/json-patch+json");
      expect(createNamespacedDeployment).not.toHaveBeenCalled();
      expect(deployment.statusSummary.state).toBe("pending");
      expect(deployment.statusSummary.error).toBeNull();
    });

    test("follows the placeholder container of a custom deployment YAML", async () => {
      const catalogItem = {
        ...defaultCatalog,
        deploymentSpecYaml: [
          "apiVersion: apps/v1",
          "kind: Deployment",
          "spec:",
          "  template:",
          "    spec:",
          "      containers:",
          "        - name: sidecar",
          "          image: busybox:1.36",
          "        - name: server",
          `          image: "${dockerImagePlaceholder}"`,
        ].join("\n"),
      } as InternalMcpCatalog;
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        catalogItem,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [
              { name: "sidecar", image: "busybox:1.36" },
              { name: "server", image: oldBaseImage },
            ],
          }),
        ),
        patchNamespacedDeployment,
      });

      await deployment.startOrCreateDeployment();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      // The YAML's own pull policy stays as its author wrote it.
      expect(patchNamespacedDeployment.mock.calls[0][0].body).toEqual([
        {
          op: "test",
          path: "/spec/template/spec/containers/1/name",
          value: "server",
        },
        {
          op: "test",
          path: "/spec/template/spec/containers/1/image",
          value: oldBaseImage,
        },
        {
          op: "replace",
          path: "/spec/template/spec/containers/1/image",
          value: baseImage,
        },
      ]);
    });

    test("leaves a server already on the current base image alone", async () => {
      const patchNamespacedDeployment = vi.fn();
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: baseImage }],
          }),
        ),
        patchNamespacedDeployment,
      });

      await deployment.startOrCreateDeployment();

      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
    });

    const customImageCatalogs: Array<[string, InternalMcpCatalog]> = [
      [
        "a catalog docker image",
        {
          ...defaultCatalog,
          localConfig: { dockerImage: oldBaseImage },
        } as InternalMcpCatalog,
      ],
      [
        "a deployment YAML with a literal image",
        {
          ...defaultCatalog,
          deploymentSpecYaml: [
            "spec:",
            "  template:",
            "    spec:",
            "      containers:",
            "        - name: mcp-server",
            `          image: ${oldBaseImage}`,
          ].join("\n"),
        } as InternalMcpCatalog,
      ],
    ];

    test.each(customImageCatalogs)(
      "never changes the image of a server configured with %s, and reports its missing image as failed",
      async (_label, catalogItem) => {
        const patchNamespacedDeployment = vi.fn();
        const deployment = makeDeployment({
          catalogItem,
          readNamespacedDeployment: vi.fn().mockResolvedValue(
            deploymentOn({
              containers: [{ name: "mcp-server", image: oldBaseImage }],
            }),
          ),
          patchNamespacedDeployment,
          listNamespacedPod: vi.fn().mockResolvedValue({
            items: [
              podPulling(oldBaseImage, missingImageMessage(oldBaseImage)),
            ],
          }),
        });

        await deployment.startOrCreateDeployment();

        expect(patchNamespacedDeployment).not.toHaveBeenCalled();
        expect(deployment.statusSummary.state).toBe("failed");
        expect(deployment.statusSummary.error).toContain(
          "Image not found in its registry",
        );
      },
    );
  });

  describe("refreshState", () => {
    test("fails a server whose current image no longer exists instead of waiting on it", async () => {
      const patchNamespacedDeployment = vi.fn();
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: baseImage }],
          }),
        ),
        patchNamespacedDeployment,
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [
            podPulling(
              baseImage,
              `Failed to pull image "${baseImage}": reading manifest in ${baseImage}: manifest unknown`,
            ),
          ],
        }),
      });
      seedState(deployment, "pending");

      await deployment.refreshState();

      // Already on the configured image: there is nothing to move it to.
      expect(patchNamespacedDeployment).not.toHaveBeenCalled();
      expect(deployment.statusSummary.state).toBe("failed");
      expect(deployment.statusSummary.error).toContain("manifest unknown");
    });

    test("moves a default-base-image server whose image no longer exists to the current base image", async () => {
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: oldBaseImage }],
          }),
        ),
        patchNamespacedDeployment,
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [podPulling(oldBaseImage, missingImageMessage(oldBaseImage))],
        }),
      });
      seedState(deployment, "pending");

      await deployment.refreshState();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      expect(patchNamespacedDeployment.mock.calls[0][0].body).toContainEqual({
        op: "replace",
        path: "/spec/template/spec/containers/0/image",
        value: baseImage,
      });
      expect(deployment.statusSummary.state).toBe("pending");
    });

    test("stays starting when another replica moved the image first", async () => {
      const readNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce(
          deploymentOn({
            containers: [{ name: "mcp-server", image: oldBaseImage }],
          }),
        )
        .mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: baseImage }],
          }),
        );
      // The JSON patch's test operation no longer matches.
      const patchNamespacedDeployment = vi.fn().mockRejectedValue({
        statusCode: 422,
        body: { reason: "Invalid" },
      });
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment,
        patchNamespacedDeployment,
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [podPulling(oldBaseImage, missingImageMessage(oldBaseImage))],
        }),
      });
      seedState(deployment, "pending");

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("pending");
    });

    test("ignores a pull failure on a pod the deployment is already replacing", async () => {
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: baseImage }],
          }),
        ),
        patchNamespacedDeployment: vi.fn(),
        listNamespacedPod: vi.fn().mockResolvedValue({
          items: [podPulling(oldBaseImage, missingImageMessage(oldBaseImage))],
        }),
      });
      seedState(deployment, "pending");

      await deployment.refreshState();

      expect(deployment.statusSummary.state).toBe("pending");
      expect(deployment.statusSummary.error).toBeNull();
    });
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  describe("idle hibernation", () => {
    test("moves a hibernated deployment at zero replicas without waking it", async () => {
      const patchNamespacedDeployment = vi.fn().mockResolvedValue({});
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(
          deploymentOn({
            containers: [{ name: "mcp-server", image: oldBaseImage }],
            replicas: 0,
            annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
          }),
        ),
        patchNamespacedDeployment,
      });

      await deployment.startOrCreateDeployment();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(1);
      expect(patchNamespacedDeployment.mock.calls[0][0].body).toContainEqual({
        op: "replace",
        path: "/spec/template/spec/containers/0/image",
        value: baseImage,
      });
      expect(deployment.statusSummary.state).toBe("hibernated");
    });

    test("beginWake moves the deployment to the current base image before scaling it up", async () => {
      const asleep = deploymentOn({
        containers: [{ name: "mcp-server", image: oldBaseImage }],
        replicas: 0,
        annotations: { [MCP_HIBERNATED_ANNOTATION]: "true" },
      });
      const patchNamespacedDeployment = vi
        .fn()
        .mockResolvedValueOnce(asleep)
        .mockResolvedValue({
          ...asleep,
          spec: { ...asleep.spec, replicas: 1 },
        });
      const deployment = makeDeployment({
        catalogItem: defaultCatalog,
        readNamespacedDeployment: vi.fn().mockResolvedValue(asleep),
        patchNamespacedDeployment,
      });
      seedState(deployment, "hibernated");

      await deployment.beginWake();

      expect(patchNamespacedDeployment).toHaveBeenCalledTimes(2);
      const [imagePatch, imagePatchOptions] =
        patchNamespacedDeployment.mock.calls[0];
      expect(patchContentType(imagePatchOptions)).toBe(
        "application/json-patch+json",
      );
      expect(imagePatch.body).toContainEqual({
        op: "replace",
        path: "/spec/template/spec/containers/0/image",
        value: baseImage,
      });
      expect(patchNamespacedDeployment.mock.calls[1][0].body).toEqual({
        spec: { replicas: 1 },
      });
      expect(deployment.statusSummary.state).toBe("waking");
    });
  });
  // SPDX-SnippetEnd
});
