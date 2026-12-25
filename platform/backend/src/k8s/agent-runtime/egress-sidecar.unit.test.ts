import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  AGENT_RUNTIME_EGRESS_CA_DIR,
  applyEgressSidecar,
  buildEgressSidecar,
  buildEgressTrustScript,
  buildEgressVolumes,
  EGRESS_TRUST_EXPORTS,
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
const proxyEnv = {
  HTTPS_PROXY: "http://127.0.0.1:39392",
  https_proxy: "http://127.0.0.1:39392",
  NO_PROXY: "127.0.0.1,localhost,::1",
  no_proxy: "127.0.0.1,localhost,::1",
  NODE_USE_ENV_PROXY: "1",
};
const githubCom = {
  hosts: [
    "api.github.com",
    "github.com",
    "uploads.github.com",
    "raw.githubusercontent.com",
  ],
  headers: ["authorization" as const],
};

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
      // No credential bound to hosts: no proxy.
    });
    expect(result.secretEnv).toEqual({
      ARCHESTRA_VIRTUAL_KEY: "archestra-egress-virtual-key-task-1",
      ANTHROPIC_API_KEY: "archestra-egress-virtual-key-task-1",
      OPENAI_API_KEY: "archestra-egress-virtual-key-task-1",
      ARCHESTRA_MCP_GATEWAY_TOKEN: "archestra-egress-gateway-token-task-1",
      ARCHESTRA_AGENT_RUNTIME_BINDING:
        "archestra-egress-runtime-binding-task-1",
      // A credential with no known host is the agent's to use.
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

  it("hides a third-party credential from the agent and binds it to its hosts", () => {
    const token = "ghs_installation_token";
    const result = applyEgressSidecar(
      {
        taskId,
        env: {},
        secretEnv: {
          GITHUB_TOKEN: token,
          // The native-client alias is the same credential.
          GH_TOKEN: token,
          GITLAB_TOKEN: "glpat-value",
          OTHER_API_KEY: "unbound-value",
        },
        hostCredentials: {
          GITHUB_TOKEN: githubCom,
          GH_TOKEN: githubCom,
          GITLAB_TOKEN: {
            hosts: ["gitlab.example.com"],
            headers: ["authorization", "private-token"],
          },
        },
        renewableCredentials: {
          GITHUB_TOKEN: {
            credentialId: "credential-1",
            scope: "organization",
            value: token,
            expiresAt: 1_800_000_000,
          },
        },
      },
      egress,
    );

    expect(result.secretEnv).toEqual({
      GITHUB_TOKEN: "archestra-egress-github_token-task-1",
      GH_TOKEN: "archestra-egress-github_token-task-1",
      GITLAB_TOKEN: "archestra-egress-gitlab_token-task-1",
      OTHER_API_KEY: "unbound-value",
    });
    // Every HTTPS request the agent makes goes through the sidecar.
    expect(result.env).toEqual(proxyEnv);
    // The image's renewal readers see the expiry and the placeholder.
    expect(result.renewableCredentials).toEqual({
      GITHUB_TOKEN: {
        credentialId: "credential-1",
        scope: "organization",
        value: "archestra-egress-github_token-task-1",
        expiresAt: 1_800_000_000,
      },
    });
    expect(result.bundle.hosts).toEqual([
      [
        "archestra-egress-github_token-task-1",
        token,
        githubCom.hosts,
        ["authorization"],
      ],
      [
        "archestra-egress-gitlab_token-task-1",
        "glpat-value",
        ["gitlab.example.com"],
        ["authorization", "private-token"],
      ],
    ]);
  });

  it("chains through the run's own proxy and keeps its direct hosts, but not its credentials' hosts", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: {
          NO_PROXY:
            "internal.example.com, .corp, github.com, .githubusercontent.com:443",
        },
        secretEnv: {
          HTTPS_PROXY: "http://user:pass@proxy.corp:3128",
          GITHUB_TOKEN: "ghs_installation_token",
        },
        hostCredentials: { GITHUB_TOKEN: githubCom },
      },
      { ...egress, ca: "COMPANY CA" },
    );

    expect(result.bundle.proxy).toBe("http://user:pass@proxy.corp:3128");
    // The platform's extra CAs, for a credential host behind a private CA.
    expect(result.bundle.ca).toBe("COMPANY CA");
    expect(result.secretEnv).toEqual({
      GITHUB_TOKEN: "archestra-egress-github_token-task-1",
    });
    expect(result.env).toEqual({
      ...proxyEnv,
      NO_PROXY: "internal.example.com,.corp,127.0.0.1,localhost,::1",
      no_proxy: "internal.example.com,.corp,127.0.0.1,localhost,::1",
    });
  });

  it("leaves a run without credentials bound to hosts its own proxy, whatever it is", () => {
    const result = applyEgressSidecar(
      {
        taskId,
        env: { HTTPS_PROXY: "socks5://proxy.corp:1080", NO_PROXY: "*" },
        secretEnv: {},
      },
      { ...egress, ca: "COMPANY CA" },
    );

    expect(result.env).toEqual({
      HTTPS_PROXY: "socks5://proxy.corp:1080",
      NO_PROXY: "*",
    });
    expect(result.bundle).toEqual({
      taskId,
      upstream: egress.upstream,
      replacements: [],
    });
  });

  it("refuses a run proxy the sidecar cannot use for a credential bound to hosts", () => {
    expect(() =>
      applyEgressSidecar(
        {
          taskId,
          env: { HTTPS_PROXY: "https://proxy.corp:3128" },
          secretEnv: { GITHUB_TOKEN: "ghs_installation_token" },
          hostCredentials: { GITHUB_TOKEN: githubCom },
        },
        egress,
      ),
    ).toThrow("must be an http:// proxy");
  });

  it("refuses to launch when a third-party credential would stay visible", () => {
    expect(() =>
      applyEgressSidecar(
        {
          taskId,
          env: {},
          secretEnv: {
            GITHUB_TOKEN: "ghs_installation_token",
            GIT_CONFIG: "url=https://x:ghs_installation_token@github.com",
          },
          hostCredentials: { GITHUB_TOKEN: githubCom },
        },
        egress,
      ),
    ).toThrow("would reach the agent outside the egress sidecar");
  });

  it("keeps an SSH private key in the sidecar and gives the agent its public key", () => {
    const { privateKey } = generateKeyPairSync("ed25519");
    const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const run = (env: Record<string, string>) =>
      applyEgressSidecar(
        {
          taskId,
          env,
          secretEnv: { DEPLOY_KEY: pem, SSH_AUTH_SOCK: "/own/agent" },
          sshKeys: ["DEPLOY_KEY"],
        },
        egress,
      );
    const result = run({});

    expect(result.secretEnv).toEqual({
      DEPLOY_KEY: expect.stringMatching(/^ssh-ed25519 [A-Za-z0-9+/=]+$/),
    });
    // No proxy: SSH does not go through it.
    expect(result.env).toEqual({
      SSH_AUTH_SOCK: `${AGENT_RUNTIME_EGRESS_CA_DIR}/ssh-agent.sock`,
    });
    expect(result.bundle.sshKeys).toEqual([[result.secretEnv.DEPLOY_KEY, pem]]);
    expect(() => run({ COPY: pem })).toThrow(
      "would reach the agent outside the egress sidecar",
    );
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
      "runtime-egress-ca",
      "runtime-egress-credentials",
    ]);
    expect(
      buildEgressSidecar({
        image: egress.image,
        credentialsSecret: false,
      }).volumeMounts?.map((mount) => mount.name),
    ).toEqual(["runtime-egress-live", "runtime-egress-ca"]);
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
      "runtime-egress-ca",
    ]);
    expect(
      pod.initContainers[0].volumeMounts?.map((mount) => mount.name),
    ).toEqual(["runtime-egress-live", "runtime-egress-ca"]);
    expect(podSpecHasEgressSidecar(pod)).toBe(true);
    expect(podSpecHasEgressSidecar({ containers: [] })).toBe(false);
  });
});

describe("the agent's trust bundle", () => {
  // The real script, run by a real shell against a directory standing in for
  // the shared CA volume.
  function run(
    dir: string,
    env: Record<string, string>,
    options: { imageRootsDir?: string } = {},
  ): string {
    let script = `${buildEgressTrustScript()}\nenv`.replaceAll(
      AGENT_RUNTIME_EGRESS_CA_DIR,
      dir,
    );
    if (options.imageRootsDir)
      script = script
        .replaceAll("/etc/ssl", options.imageRootsDir)
        .replaceAll("/etc/pki", options.imageRootsDir);
    return execFileSync("/bin/sh", ["-c", script], {
      env: {
        PATH: process.env.PATH ?? "",
        HTTPS_PROXY: "http://127.0.0.1:39392",
        ...env,
      },
      encoding: "utf8",
    });
  }

  it("trusts the image's roots, the run's CA file and the sidecar's authority", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-ca-"));
    const imageRoots = join(dir, "..", `image-${Date.now()}.pem`);
    const runRoots = join(dir, "..", `run-${Date.now()}.pem`);
    writeFileSync(imageRoots, "IMAGE ROOT\n");
    writeFileSync(runRoots, "RUN ROOT\n");
    writeFileSync(join(dir, "ca.pem"), "POD AUTHORITY\n");

    // The bootstrap: the image names its own roots.
    const bootstrap = run(dir, { SSL_CERT_FILE: imageRoots });
    const bundle = join(dir, "bundle.pem");
    for (const name of [
      "SSL_CERT_FILE",
      "REQUESTS_CA_BUNDLE",
      "CURL_CA_BUNDLE",
      "GIT_SSL_CAINFO",
      "NODE_EXTRA_CA_CERTS",
    ])
      expect(bootstrap).toContain(`${name}=${bundle}`);
    expect(readFileSync(bundle, "utf8")).toContain("IMAGE ROOT");

    // A turn: its environment already points at the bundle, and the run adds
    // a CA file of its own. The image's roots stay.
    run(dir, { SSL_CERT_FILE: bundle, NODE_EXTRA_CA_CERTS: runRoots });
    const turn = readFileSync(bundle, "utf8");
    expect(turn).toContain("IMAGE ROOT");
    expect(turn).toContain("RUN ROOT");
    expect(turn.match(/POD AUTHORITY/g)).toHaveLength(1);
  });

  it("trusts the sidecar's public roots in an image whose own are not found", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-ca-"));
    writeFileSync(join(dir, "ca.pem"), "POD AUTHORITY\n");
    writeFileSync(join(dir, "roots.pem"), "PUBLIC ROOTS\n");
    run(dir, {}, { imageRootsDir: join(dir, "missing") });
    const bundle = readFileSync(join(dir, "bundle.pem"), "utf8");
    expect(bundle).toContain("PUBLIC ROOTS");
    expect(bundle).toContain("POD AUTHORITY");
  });

  it("changes nothing in a Pod without the sidecar", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-ca-"));
    const output = run(dir, { SSL_CERT_FILE: "/image/roots.pem" });
    expect(output).toContain("SSL_CERT_FILE=/image/roots.pem");
    expect(output).not.toContain("NODE_EXTRA_CA_CERTS");
  });

  it("changes nothing for a turn that does not go through the proxy", () => {
    const dir = mkdtempSync(join(tmpdir(), "egress-ca-"));
    writeFileSync(join(dir, "ca.pem"), "POD AUTHORITY\n");
    const output = run(dir, {
      HTTPS_PROXY: "",
      SSL_CERT_FILE: "/image/roots.pem",
    });
    expect(output).toContain("SSL_CERT_FILE=/image/roots.pem");
    expect(output).not.toContain("NODE_EXTRA_CA_CERTS");
  });

  it("gives interactive shells the same variables, in single quotes", () => {
    expect(EGRESS_TRUST_EXPORTS).not.toContain("'");
  });
});
