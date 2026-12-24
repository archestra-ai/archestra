import { describe, expect, it } from "vitest";
import {
  applyEgressSidecar,
  buildEgressSidecar,
  buildEgressVolumes,
  podSpecHasEgressSidecar,
  withoutEgressCredentialsSecret,
} from "./egress-sidecar";

const egress = {
  image: "ghcr.io/archestra-ai/runtime-egress:1.6.0",
  upstream: "http://archestra-platform.archestra.svc:9000",
};
const taskId = "task-1";
const virtualKey = "arch_0123456789abcdef";
const gatewayToken = "archestra_gateway_token_value";
const binding = "binding-token-value";

describe("applyEgressSidecar", () => {
  it("leaves the agent placeholders and routes its platform URLs through the sidecar", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: {
          ARCHESTRA_LLM_PROXY_URL: `${egress.upstream}/v1/anthropic/agent-1`,
          ANTHROPIC_BASE_URL: `${egress.upstream}/v1/anthropic/agent-1`,
          OPENAI_BASE_URL: `${egress.upstream}/v1/unified-model/agent-1`,
          ARCHESTRA_MCP_GATEWAY_URL: `${egress.upstream}/v1/mcp/agent-1`,
          ARCHESTRA_AGENT_RUNTIME_RUN_URL: "https://archestra.example/runs/1",
        },
        secretEnv: {
          ARCHESTRA_VIRTUAL_KEY: virtualKey,
          ANTHROPIC_API_KEY: virtualKey,
          OPENAI_API_KEY: virtualKey,
          ARCHESTRA_MCP_GATEWAY_TOKEN: gatewayToken,
          ARCHESTRA_AGENT_RUNTIME_BINDING: binding,
          ARCHESTRA_AGENT_RUNTIME_TASK: "Fix the build",
          GITHUB_TOKEN: "ghs_third_party",
        },
      },
      egress,
    );

    expect(result.env).toEqual({
      ARCHESTRA_LLM_PROXY_URL: "http://127.0.0.1:39391/v1/anthropic/agent-1",
      ANTHROPIC_BASE_URL: "http://127.0.0.1:39391/v1/anthropic/agent-1",
      OPENAI_BASE_URL: "http://127.0.0.1:39391/v1/unified-model/agent-1",
      ARCHESTRA_MCP_GATEWAY_URL: "http://127.0.0.1:39391/v1/mcp/agent-1",
      ARCHESTRA_AGENT_RUNTIME_RUN_URL: "https://archestra.example/runs/1",
    });
    expect(result.secretEnv).toEqual({
      ARCHESTRA_VIRTUAL_KEY: "archestra-egress-virtual-key-task-1",
      ANTHROPIC_API_KEY: "archestra-egress-virtual-key-task-1",
      OPENAI_API_KEY: "archestra-egress-virtual-key-task-1",
      ARCHESTRA_MCP_GATEWAY_TOKEN: "archestra-egress-gateway-token-task-1",
      ARCHESTRA_AGENT_RUNTIME_BINDING:
        "archestra-egress-runtime-binding-task-1",
      // Only Archestra credentials move; the rest is the agent's to use.
      ARCHESTRA_AGENT_RUNTIME_TASK: "Fix the build",
      GITHUB_TOKEN: "ghs_third_party",
    });
    const llmPaths = ["/v1/anthropic/agent-1", "/v1/unified-model/agent-1"];
    expect(result.bundle).toEqual({
      taskId,
      upstream: egress.upstream,
      // Each credential goes only to the endpoints that take it.
      replacements: [
        [
          "archestra-egress-virtual-key-task-1",
          virtualKey,
          llmPaths,
          ["authorization", "x-api-key", "x-archestra-virtual-key"],
        ],
        // The gateway may pass other headers on to MCP servers.
        [
          "archestra-egress-gateway-token-task-1",
          gatewayToken,
          ["/v1/mcp/agent-1"],
          ["authorization"],
        ],
        [
          "archestra-egress-runtime-binding-task-1",
          binding,
          [...llmPaths, "/v1/mcp/agent-1"],
          ["x-archestra-runtime-binding"],
        ],
      ],
    });
    expect(JSON.stringify(result.env)).not.toContain(egress.upstream);
    for (const secret of [virtualKey, gatewayToken, binding])
      expect(JSON.stringify(result.secretEnv)).not.toContain(secret);
  });

  it("hides a subscription run's passthrough key in its token and its custom header", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: {},
        secretEnv: {
          ARCHESTRA_VIRTUAL_KEY: virtualKey,
          CLAUDE_CODE_OAUTH_TOKEN: virtualKey,
          ANTHROPIC_CUSTOM_HEADERS: `X-Archestra-Run-Id: ${taskId}\nX-Archestra-Virtual-Key: ${virtualKey}`,
        },
      },
      egress,
    );

    expect(result.secretEnv).toEqual({
      ARCHESTRA_VIRTUAL_KEY: "archestra-egress-virtual-key-task-1",
      CLAUDE_CODE_OAUTH_TOKEN: "archestra-egress-virtual-key-task-1",
      ANTHROPIC_CUSTOM_HEADERS: `X-Archestra-Run-Id: ${taskId}\nX-Archestra-Virtual-Key: archestra-egress-virtual-key-task-1`,
    });
    expect(result.bundle.replacements).toEqual([
      [
        "archestra-egress-virtual-key-task-1",
        virtualKey,
        [],
        ["authorization", "x-api-key", "x-archestra-virtual-key"],
      ],
    ]);
  });

  it("leaves a key the Agent declares for itself in the agent's environment", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: {},
        secretEnv: {
          ARCHESTRA_VIRTUAL_KEY: virtualKey,
          OPENAI_API_KEY: "sk-agents-own-openai-key",
        },
      },
      egress,
    );

    expect(result.secretEnv.OPENAI_API_KEY).toBe("sk-agents-own-openai-key");
    expect(result.bundle.replacements).toHaveLength(1);
  });

  it("forwards nothing for a run without a virtual key", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: {},
        secretEnv: { ANTHROPIC_API_KEY: "", OPENAI_API_KEY: "" },
      },
      egress,
    );

    expect(result.secretEnv).toEqual({
      ANTHROPIC_API_KEY: "",
      OPENAI_API_KEY: "",
    });
    expect(result.bundle.replacements).toEqual([]);
  });

  it("refuses to launch when a credential would stay visible to the agent", () => {
    expect(() =>
      applyEgressSidecar(
        {
          taskId,
          env: {},
          secretEnv: {
            ARCHESTRA_MCP_GATEWAY_TOKEN: gatewayToken,
            SOME_CLIENT_CONFIG: `{"token":"${gatewayToken}"}`,
          },
        },
        egress,
      ),
    ).toThrow("would reach the agent outside the egress sidecar");
  });

  it.for([
    "http://other-host:9000/v1/mcp/agent-1",
    // A prefix of the host is not the host.
    "http://archestra-platform.archestra.svc:90000/v1/mcp/agent-1",
  ])("refuses a platform URL that names another address: %s", (url) => {
    expect(() =>
      applyEgressSidecar(
        {
          taskId,
          env: { ARCHESTRA_MCP_GATEWAY_URL: url },
          secretEnv: {},
        },
        egress,
      ),
    ).toThrow(
      "ARCHESTRA_MCP_GATEWAY_URL does not point at a platform endpoint",
    );
  });
});

describe("the sidecar container", () => {
  it("runs locked down, mounting the run's Secret only for a Pod made for one run", () => {
    const cold = buildEgressSidecar({
      image: egress.image,
      credentialsSecret: true,
    });
    expect(cold).toMatchObject({
      name: "runtime-egress",
      image: egress.image,
      restartPolicy: "Always",
      securityContext: {
        runAsUser: 65532,
        runAsNonRoot: true,
        readOnlyRootFilesystem: true,
        allowPrivilegeEscalation: false,
        capabilities: { drop: ["ALL"] },
      },
    });
    expect(cold.volumeMounts?.map((mount) => mount.name)).toEqual([
      "runtime-egress-live",
      "runtime-egress-credentials",
    ]);
    expect(
      buildEgressSidecar({
        image: egress.image,
        credentialsSecret: false,
      }).volumeMounts?.map((mount) => mount.name),
    ).toEqual(["runtime-egress-live"]);
  });

  it("strips the run's Secret from a pool template and keeps the sidecar", () => {
    const pod = {
      containers: [],
      initContainers: [
        buildEgressSidecar({ image: egress.image, credentialsSecret: true }),
      ],
      volumes: [
        { name: "workspace", emptyDir: {} },
        ...buildEgressVolumes({
          credentialsSecretName: "run-egress-credentials",
        }),
      ],
    };

    withoutEgressCredentialsSecret(pod);

    expect(pod.volumes.map((volume) => volume.name)).toEqual([
      "workspace",
      "runtime-egress-live",
    ]);
    expect(
      pod.initContainers[0].volumeMounts?.map((mount) => mount.name),
    ).toEqual(["runtime-egress-live"]);
    expect(podSpecHasEgressSidecar(pod)).toBe(true);
    expect(podSpecHasEgressSidecar({ containers: [] })).toBe(false);
  });
});
