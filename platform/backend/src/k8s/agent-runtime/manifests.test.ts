import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { resolveAgentRuntimeTiers } from "@archestra/shared";
import { describe, expect, it, vi } from "vitest";
import config, { parseLabelSelector } from "@/config";
import {
  AGENT_RUNTIME_CREDENTIALS_FILE,
  AGENT_RUNTIME_DIR,
} from "@/services/agent-runtime/runtime-contract";
import { resolveRunResources } from "@/services/agent-runtime/runtime-tiers";
import {
  buildAgentRuntimeEgressSecret,
  buildAgentRuntimePlatformEgressPolicy,
  buildAgentRuntimeSandbox,
  buildAgentRuntimeSecret,
  buildAgentRuntimeTerminalIntegrationScript,
  buildAgentRuntimeTurnScript,
  type KubernetesAgentRunLaunchSpec,
} from "./manifests";
import {
  AGENT_RUNTIME_TASK_LABEL,
  AGENT_RUNTIME_WORKSPACE_LABEL,
} from "./naming";
import { UNEXPECTED_EXIT_REASON } from "./workspace-exit";

const SPEC: KubernetesAgentRunLaunchSpec = {
  taskId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
  agentRuntimeId: "11111111-2222-3333-4444-555555555555",
  frozenName: "agent-run-deploy-app-11111111",
  namespace: "archestra-dev",
  image: "registry.example.test/agent-archestra:latest",
  command: null,
  privileged: false,
  nodeSelector: {},
  resources: { cpuRequest: "500m", memoryRequest: "1Gi", memoryLimit: "4Gi" },
  tier: null,
  warmTiers: [],
  egress: null,
  env: {
    ARCHESTRA_AGENT_RUNTIME_AGENT_ID: "11111111-2222-3333-4444-555555555555",
  },
  secretEnv: { ARCHESTRA_MCP_GATEWAY_TOKEN: "arch_secret" },
  activeDeadlineSeconds: 3600,
  workspaceStorageSize: "10Gi",
  imagePullSecrets: [],
  ownerReferences: undefined,
  effectiveNetworkPolicy: { source: "built_in", policy: null },
  inputFileCount: 0,
};

describe("buildAgentRuntimeSandbox", () => {
  it("renders independent memory requests and limits for a fractional-CPU tier", () => {
    const tiers = resolveAgentRuntimeTiers(
      {
        tiers: [
          {
            name: "Memory",
            cpuRequest: 0.5,
            cpuLimit: null,
            memoryRequestMiB: 8192,
            memoryLimitMiB: 8192,
          },
        ],
        defaultTier: "Memory",
      },
      { defaultWarmSpares: 0 },
    );
    const sandbox = buildAgentRuntimeSandbox({
      ...SPEC,
      resources: resolveRunResources("Memory", tiers),
    });
    expect(sandbox.spec.podTemplate.spec?.containers[0].resources).toEqual({
      requests: { cpu: "500m", memory: "8Gi" },
      limits: { memory: "8Gi" },
    });
  });
  it("pulls a floating image for each new workspace while leaving fixed tags cacheable", () => {
    const floating = buildAgentRuntimeSandbox({
      ...SPEC,
      image: "registry.example.test/agent-claude-code:latest",
    }).spec.podTemplate.spec;
    expect(floating?.initContainers?.[0]?.imagePullPolicy).toBe("Always");
    expect(floating?.containers[0]?.imagePullPolicy).toBe("Always");

    const fixed = buildAgentRuntimeSandbox({
      ...SPEC,
      image: "registry.example.test/agent-claude-code:1.3.65",
    }).spec.podTemplate.spec;
    expect(fixed?.initContainers?.[0]?.imagePullPolicy).toBeUndefined();
    expect(fixed?.containers[0]?.imagePullPolicy).toBeUndefined();
  });

  it.each([true, false])(
    "reports credential projection timeout without starting the agent (failure file writable: %s)",
    (writable) => {
      const directory = mkdtempSync(
        path.join(tmpdir(), "runtime-credentials-"),
      );
      const prefix = path.join(directory, writable ? "turn" : "missing/turn");
      try {
        const script = buildAgentRuntimeTurnScript({
          ...SPEC,
          runtimeScope: SPEC.namespace,
          command: ["/bin/sh", "-c", "echo AGENT_STARTED"],
        });
        const result = spawnSync(
          "/bin/sh",
          ["-c", `grep() { return 1; }; sleep() { :; };\n${script}`],
          {
            encoding: "utf8",
            env: {
              PATH: "/usr/bin:/bin",
              ARCHESTRA_AGENT_RUNTIME_TURN_PREFIX: prefix,
            },
            timeout: 5_000,
          },
        );
        expect(result.status, result.stderr).toBe(75);
        expect(result.stdout).not.toContain("AGENT_STARTED");
        expect(result.stderr).not.toContain("arch_secret");
        if (writable) {
          const failure = JSON.parse(readFileSync(`${prefix}.failure`, "utf8"));
          expect(failure).toEqual({
            version: 1,
            code: "runtime.credential_projection_timeout",
            message: expect.stringMatching(/credentials.*retry/i),
          });
          expect(JSON.stringify(failure)).not.toContain("arch_secret");
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    },
  );

  it("holds a turn with only static credentials until its own bundle is projected", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "runtime-credentials-"));
    const projected = path.join(directory, "current.json");
    try {
      // No renewableCredentials: a static GITHUB_TOKEN is only an env value.
      const script = buildAgentRuntimeTurnScript({
        ...SPEC,
        runtimeScope: SPEC.namespace,
        secretEnv: { GITHUB_TOKEN: "static-test-token" },
        command: ["/bin/sh", "-c", "echo AGENT_STARTED"],
      }).replaceAll(AGENT_RUNTIME_CREDENTIALS_FILE, projected);
      const run = (bundle: string) => {
        writeFileSync(projected, bundle);
        return spawnSync("/bin/sh", ["-c", `sleep() { :; };\n${script}`], {
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin" },
          timeout: 5_000,
        });
      };

      // A released run's Secret is cleared, so the mounted file is empty.
      const cleared = run("");
      expect(cleared.status, cleared.stderr).toBe(75);
      expect(cleared.stdout).not.toContain("AGENT_STARTED");

      const previousTurn = run(
        JSON.stringify({ taskId: "previous-turn", credentials: {} }),
      );
      expect(previousTurn.status, previousTurn.stderr).toBe(75);
      expect(previousTurn.stdout).not.toContain("AGENT_STARTED");

      const thisTurn = run(
        JSON.stringify({ taskId: SPEC.taskId, credentials: {} }),
      );
      expect(thisTurn.status, thisTurn.stderr).toBe(0);
      expect(thisTurn.stdout).toContain("AGENT_STARTED");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it("does not inherit removed credentials or settings in a subsequent turn", () => {
    const script = buildAgentRuntimeTurnScript(
      {
        ...SPEC,
        runtimeScope: SPEC.namespace,
        env: { CURRENT_SETTING: "new-value" },
        secretEnv: { CLAUDE_CODE_OAUTH_TOKEN: "new-test-token" },
        command: [
          "/bin/sh",
          "-c",
          // oxlint-disable-next-line no-template-curly-in-string -- shell parameter expansion
          'printf "%s|%s|%s|%s|%s" "${OPENAI_API_KEY-unset}" "${REMOVED_SETTING-unset}" "$CLAUDE_CODE_OAUTH_TOKEN" "$CURRENT_SETTING" "$IMAGE_SETTING"',
        ],
      },
      {
        inheritedVariableNames: [
          "OPENAI_API_KEY",
          "REMOVED_SETTING",
          "CURRENT_SETTING",
        ],
      },
    );
    expect(
      // This turn's credentials are already projected.
      execFileSync("/bin/sh", ["-c", `grep() { return 0; };\n${script}`], {
        encoding: "utf8",
        env: {
          PATH: "/usr/bin:/bin",
          OPENAI_API_KEY: "revoked-test-key",
          REMOVED_SETTING: "old",
          CURRENT_SETTING: "old",
          IMAGE_SETTING: "preserved",
        },
      }),
    ).toBe("unset|unset|new-test-token|new-value|preserved");
  });

  it("runs to completion instead of restarting a finished session", () => {
    const job = buildAgentRuntimeSandbox(SPEC);

    // A restarting workload would re-run an agent's side effects behind the
    // user's back, so both of these are load-bearing.
    expect(job.spec?.podTemplate.spec?.restartPolicy).toBe("Never");
  });

  it("passes the lifetime cap to Kubernetes as well as the reaper", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-08T12:00:00Z"));
    expect(buildAgentRuntimeSandbox(SPEC).spec.shutdownTime).toBe(
      "2026-09-08T13:00:00.000Z",
    );
    expect(
      buildAgentRuntimeSandbox({ ...SPEC, activeDeadlineSeconds: null }).spec
        .shutdownTime,
    ).toBeUndefined();
    vi.useRealTimers();
  });

  it("keeps secret values out of the pod spec", () => {
    const job = buildAgentRuntimeSandbox(SPEC);
    const container = job.spec?.podTemplate.spec?.containers[0];

    expect(JSON.stringify(job)).not.toContain("arch_secret");
    expect(container?.envFrom?.[0]?.secretRef?.name).toBe(
      "agent-run-deploy-app-11111111-env",
    );
  });

  it("gives terminal clients a UTF-8 locale with explicit override support", () => {
    const env =
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0]?.env;

    expect(env).toEqual(
      expect.arrayContaining([
        { name: "LANG", value: "C.UTF-8" },
        { name: "LC_ALL", value: "C.UTF-8" },
        { name: "TERM", value: "xterm-256color" },
        { name: "COLORTERM", value: "truecolor" },
      ]),
    );
    expect(
      buildAgentRuntimeSandbox({
        ...SPEC,
        env: { ...SPEC.env, TERM: "custom-terminal" },
      }).spec?.podTemplate.spec?.containers[0]?.env,
    ).toEqual(
      expect.arrayContaining([{ name: "TERM", value: "custom-terminal" }]),
    );
  });

  it("makes direct interactive shells join the agent session", () => {
    const env =
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0]?.env;

    expect(env).toEqual(
      expect.arrayContaining([
        { name: "ENV", value: "/var/run/archestra/shell-init" },
        {
          name: "PROMPT_COMMAND",
          value: ". /var/run/archestra/shell-init",
        },
        {
          name: "ARCHESTRA_AGENT_RUNTIME_AUTO_ATTACH",
          value: "1",
        },
      ]),
    );
    expect(
      buildAgentRuntimeSandbox({
        ...SPEC,
        env: {
          ...SPEC.env,
          ARCHESTRA_AGENT_RUNTIME_AUTO_ATTACH: "0",
        },
      }).spec?.podTemplate.spec?.containers[0]?.env,
    ).toEqual(
      expect.arrayContaining([
        {
          name: "ARCHESTRA_AGENT_RUNTIME_AUTO_ATTACH",
          value: "0",
        },
      ]),
    );
  });

  it("holds the entrypoint until declared input files are staged", () => {
    const container = buildAgentRuntimeSandbox({ ...SPEC, inputFileCount: 2 })
      .spec?.podTemplate.spec?.containers[0];
    expect(container?.env).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: "ARCHESTRA_AGENT_RUNTIME_INPUT_FILE_COUNT",
          value: "2",
        }),
        expect.objectContaining({
          name: "ARCHESTRA_AGENT_RUNTIME_ATTACHMENTS_DIR",
          value: "/var/run/archestra/attachments",
        }),
      ]),
    );
    expect(container?.command?.join("\n")).toContain(
      "/var/run/archestra/inputs-ready",
    );
  });

  it("omits envFrom entirely when there are no secrets to mount", () => {
    const job = buildAgentRuntimeSandbox({ ...SPEC, secretEnv: {} });
    expect(job.spec?.podTemplate.spec?.containers[0]?.envFrom).toBeUndefined();
  });

  it("keeps the initial task label and the frozen workspace selector", () => {
    const labels =
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.metadata?.labels ?? {};
    expect(labels[AGENT_RUNTIME_TASK_LABEL]).toBe(SPEC.taskId);
    expect(labels[AGENT_RUNTIME_WORKSPACE_LABEL]).toBe(SPEC.frozenName);
  });

  it("does not mount a service account token", () => {
    expect(
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec
        ?.automountServiceAccountToken,
    ).toBe(false);
  });

  it("only grants privilege when the agent explicitly asked for it", () => {
    expect(
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0]
        ?.securityContext,
    ).toEqual({
      allowPrivilegeEscalation: false,
      // Without raw sockets a root image cannot read the sidecar's requests.
      capabilities: { drop: ["NET_RAW"] },
    });
    expect(
      buildAgentRuntimeSandbox({ ...SPEC, privileged: true }).spec?.podTemplate
        .spec?.containers[0]?.securityContext?.privileged,
    ).toBe(true);
  });

  it("runs the pod on the RuntimeClass the launch resolved", () => {
    expect(
      buildAgentRuntimeSandbox(SPEC).spec.podTemplate.spec?.runtimeClassName,
    ).toBeUndefined();

    const sandboxed = { ...SPEC, runtimeClassName: "kata-vm-isolation" };
    expect(
      buildAgentRuntimeSandbox(sandboxed).spec.podTemplate.spec
        ?.runtimeClassName,
    ).toBe("kata-vm-isolation");
    // Kata hosts a privileged container in its own VM.
    const privileged = buildAgentRuntimeSandbox({
      ...sandboxed,
      privileged: true,
    }).spec.podTemplate.spec;
    expect(privileged?.runtimeClassName).toBe("kata-vm-isolation");
    expect(privileged?.containers[0]?.securityContext?.privileged).toBe(true);
  });

  it("requests durable storage for the workspace", () => {
    expect(
      buildAgentRuntimeSandbox(SPEC).spec.volumeClaimTemplates[0].spec.resources
        ?.requests?.storage,
    ).toBe("10Gi");
  });

  it("steers pods onto a dedicated pool only when a selector is configured", () => {
    const plain = buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec;
    expect(plain?.nodeSelector).toBeUndefined();
    expect(plain?.tolerations).toBeUndefined();

    const steered = buildAgentRuntimeSandbox({
      ...SPEC,
      nodeSelector: { "archestra-agent-runtime": "true" },
    }).spec?.podTemplate.spec;
    expect(steered?.nodeSelector).toEqual({
      "archestra-agent-runtime": "true",
    });
    expect(steered?.tolerations).toEqual([
      {
        key: "archestra-agent-runtime",
        operator: "Equal",
        value: "true",
        effect: "NoSchedule",
      },
    ]);
  });

  it("retains privileged development storage on the workspace volume", () => {
    const unprivileged = buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec;
    expect(
      unprivileged?.containers[0]?.volumeMounts?.some(
        (mount) => mount.mountPath === "/var/lib/docker",
      ),
    ).toBe(false);

    const privileged = buildAgentRuntimeSandbox({ ...SPEC, privileged: true })
      .spec?.podTemplate.spec;
    expect(privileged?.containers[0]?.volumeMounts).toContainEqual({
      name: "workspace",
      mountPath: "/var/lib/docker",
      subPath: "docker",
    });
  });

  it("keeps the runtime directory on the claim that home and Docker data fill", () => {
    // The startup's exit trap probes and measures only the runtime directory;
    // a full home or Docker subpath reaches it only through a shared claim.
    const sandbox = buildAgentRuntimeSandbox({ ...SPEC, privileged: true });
    const mounts =
      sandbox.spec?.podTemplate.spec?.containers[0]?.volumeMounts ?? [];
    const volumeAt = (mountPath: string) =>
      mounts.find((mount) => mount.mountPath === mountPath)?.name;
    expect(volumeAt(AGENT_RUNTIME_DIR)).toBe("workspace");
    expect(volumeAt("/home/node")).toBe("workspace");
    expect(volumeAt("/var/lib/docker")).toBe("workspace");
    expect(
      sandbox.spec?.volumeClaimTemplates.map((claim) => claim.metadata.name),
    ).toEqual(["workspace"]);
    expect(
      sandbox.spec?.podTemplate.spec?.volumes?.some(
        (volume) => volume.name === "workspace",
      ),
    ).toBe(false);
  });

  it("quotes a configured command so arguments cannot break out", () => {
    const job = buildAgentRuntimeSandbox({
      ...SPEC,
      command: ["claude", "--task", "it's a 'quoted' task; rm -rf /"],
    });
    const entrypoint = job.spec?.podTemplate.spec?.containers[0]?.env?.find(
      (entry) => entry.name === "ARCHESTRA_AGENT_RUNTIME_ENTRYPOINT",
    );

    expect(entrypoint?.value).toBe(
      [
        "if command -v archestra-agent-init >/dev/null 2>&1; then archestra-agent-init; fi",
        `exec 'claude' '--task' 'it'\\''s a '\\''quoted'\\'' task; rm -rf /'`,
      ].join("\n"),
    );
  });

  it("keeps the legacy entrypoint for a saved runtime with no command", () => {
    const entrypoint = buildAgentRuntimeSandbox(
      SPEC,
    ).spec?.podTemplate.spec?.containers[0]?.env?.find(
      (entry) => entry.name === "ARCHESTRA_AGENT_RUNTIME_ENTRYPOINT",
    );
    expect(entrypoint?.value).toBe(
      "if command -v archestra-agent-init >/dev/null 2>&1; then archestra-agent-init; fi\n" +
        "exec archestra-runtime-agent",
    );
  });

  it("applies resource requests and limits as configured", () => {
    const resources =
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0]
        ?.resources;
    expect(resources?.requests).toEqual({ cpu: "500m", memory: "1Gi" });
    // No CPU limit by default: throttling an agent mid-turn reads as a hang.
    expect(resources?.limits).toEqual({ memory: "4Gi" });
  });
});

describe("the container bootstrap", () => {
  const script = () =>
    buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0]
      ?.command?.[2] ?? "";

  it("fails with a distinct code when the image cannot host a session", () => {
    // Distinct from any exit code the agent itself produces, so "this image
    // has no tmux" never reads as "your agent failed".
    expect(script()).toContain("command -v tmux");
    expect(script()).toContain("exit 78");
  });

  it("says why PID 1 stopped when the workspace volume is not the cause", () => {
    // A failed supervisor command used to end the Pod with "exit code 1" and
    // nothing else. The trap names the status on stderr, and the container
    // asks Kubernetes to report the end of its log when no message was written.
    const lines = script().split("\n");
    const probeRemoved = lines.findIndex((line) =>
      line.includes(".workspace-probe 2>/dev/null || true"),
    );
    expect(lines[probeRemoved + 1]).toContain(UNEXPECTED_EXIT_REASON);
    expect(lines[probeRemoved + 1]).toContain("(exit status $status)");
    expect(lines[probeRemoved + 1]).toContain(">&2");
    expect(lines[probeRemoved + 2].trim()).toBe("return");

    const container =
      buildAgentRuntimeSandbox(SPEC).spec?.podTemplate.spec?.containers[0];
    expect(container?.terminationMessagePolicy).toBe("FallbackToLogsOnError");
  });

  it("traps PID 1's exit before its first write to the workspace volume", () => {
    // A full volume ends PID 1 at its first refused write; the trap turns
    // that into the full-volume status, so it must come before any write.
    const lines = script().split("\n");
    expect(lines[0]).toBe("set -eu");
    const trap = lines.indexOf("trap archestra_workspace_exit EXIT");
    const firstWrite = lines.findIndex((line) =>
      line.startsWith(`mkdir -p ${AGENT_RUNTIME_DIR}`),
    );
    expect(trap).toBeGreaterThan(0);
    expect(trap).toBeLessThan(firstWrite);
  });

  it("creates the steer FIFO and retains the workspace supervisor", () => {
    expect(script()).toContain("mkfifo -m 600");
    expect(script()).toContain("remain-on-exit on");
  });

  it("drains the stdout mirror before the pane exits", () => {
    // A one-shot agent writes its whole answer in its final instant; without
    // the drain the pane exit tears down pipe-pane first and the transcript
    // ends up empty.
    expect(script()).toContain("sleep 2; printf");
  });

  it("frames a bounded readable transcript after terminal capture ends", () => {
    const bootstrap = script();

    expect(bootstrap).toContain(
      '[ "$(wc -c < /var/run/archestra/readable-transcript.json)" -le 16777216 ]',
    );
    expect(bootstrap).toContain("archestra-readable-transcript=base64");
    expect(bootstrap).toContain("archestra-readable-transcript=end");
    expect(bootstrap.indexOf('while [ ! -f "$turn.result" ]')).toBeLessThan(
      bootstrap.indexOf("archestra-readable-transcript=base64"),
    );
  });

  it("advertises truecolor to native TUIs and browser tmux clients", () => {
    expect(
      buildAgentRuntimeTurnScript({ ...SPEC, runtimeScope: SPEC.namespace }),
    ).toContain("export COLORTERM='truecolor'");
    const attach = buildAgentRuntimeTerminalIntegrationScript();
    expect(attach).toContain("export TERM=xterm-256color COLORTERM=truecolor");
    expect(attach).toContain("tmux set-option -s set-clipboard on");
    expect(attach).toContain("tmux -T RGB,clipboard attach -t agent");
  });

  it("gives detached TUIs a browser-sized canvas before anyone attaches", () => {
    expect(script()).toContain("tmux new-session -d -x 120 -y 40 -s agent");
  });

  it("lets terminal wheel events scroll tmux history", () => {
    expect(script()).toContain("tmux set-option -t agent mouse on");
    expect(script().indexOf("mouse on")).toBeLessThan(
      script().indexOf("tmux respawn-pane"),
    );
  });

  it("shows runtime-reported attention states in every attached terminal", () => {
    expect(script()).toContain("@archestra_attention 0");
    expect(script()).toContain("@archestra_attention_label");
    expect(script()).toContain("status-left");
    expect(script().indexOf("status-left")).toBeLessThan(
      script().indexOf("tmux respawn-pane"),
    );
  });

  it("installs a portable attach command for exec clients", () => {
    expect(script()).toContain("> /var/run/archestra/attach");
    expect(script()).toContain("chmod 755 /var/run/archestra/attach");
    expect(script()).toContain("exec /var/run/archestra/attach");
    expect(script().indexOf("/var/run/archestra/attach")).toBeLessThan(
      script().indexOf("tmux new-session"),
    );
  });
});

describe("the credential sidecar", () => {
  const upstream = "http://archestra-platform.archestra.svc:9000";
  const egressSpec: KubernetesAgentRunLaunchSpec = {
    ...SPEC,
    egress: { image: "ghcr.io/archestra-ai/runtime-egress:1.6.0", upstream },
    env: {
      ...SPEC.env,
      ARCHESTRA_MCP_GATEWAY_URL: `${upstream}/v1/mcp/agent-1`,
    },
    secretEnv: {
      ARCHESTRA_MCP_GATEWAY_TOKEN: "arch_secret",
      ARCHESTRA_VIRTUAL_KEY: "arch_virtual",
      OPENAI_API_KEY: "arch_virtual",
    },
  };
  const secretValues = ["arch_secret", "arch_virtual"];

  it("gives the agent container placeholders and the sidecar's address", () => {
    const sandbox = buildAgentRuntimeSandbox(egressSpec);
    const pod = sandbox.spec.podTemplate.spec;
    const agent = pod?.containers[0];

    expect(pod?.initContainers?.map((container) => container.name)).toEqual([
      "initialize-workspace",
      "runtime-egress",
    ]);
    expect(
      agent?.env?.find(({ name }) => name === "ARCHESTRA_MCP_GATEWAY_URL")
        ?.value,
    ).toBe("http://127.0.0.1:39391/v1/mcp/agent-1");
    // The sidecar's volumes are its own.
    expect(agent?.volumeMounts?.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(["runtime-egress-live"]),
    );
    expect(agent?.volumeMounts?.map(({ name }) => name)).not.toEqual(
      expect.arrayContaining(["runtime-egress-credentials"]),
    );
    expect(
      pod?.volumes?.find(({ name }) => name === "runtime-egress-credentials")
        ?.secret?.secretName,
    ).toBe(`${SPEC.frozenName}-egress-credentials`);
  });

  it("keeps every credential out of the agent's Secret and turn requests", () => {
    const agentSecret = buildAgentRuntimeSecret(egressSpec);
    const decoded = Object.values(agentSecret.data ?? {}).map((value) =>
      Buffer.from(value, "base64").toString("utf8"),
    );
    const turn = buildAgentRuntimeTurnScript({
      ...egressSpec,
      runtimeScope: SPEC.namespace,
    });
    for (const secret of secretValues) {
      expect(decoded.join("\n")).not.toContain(secret);
      expect(turn).not.toContain(secret);
    }
    expect(turn).toContain("archestra-egress-gateway-token-");
  });

  it("hands the sidecar the real values in a Secret of its own", () => {
    const secret = buildAgentRuntimeEgressSecret(egressSpec);
    expect(secret?.metadata?.name).toBe(
      `${SPEC.frozenName}-egress-credentials`,
    );
    expect(JSON.parse(secret?.stringData?.["bundle.json"] ?? "")).toEqual({
      taskId: SPEC.taskId,
      upstream,
      replacements: [
        [
          `archestra-egress-virtual-key-${SPEC.taskId}`,
          "arch_virtual",
          [],
          ["authorization", "x-api-key", "x-archestra-virtual-key"],
        ],
        [
          `archestra-egress-gateway-token-${SPEC.taskId}`,
          "arch_secret",
          ["/v1/mcp/agent-1"],
          ["authorization"],
        ],
      ],
    });
    expect(buildAgentRuntimeEgressSecret(SPEC)).toBeNull();
  });
});

describe("buildAgentRuntimeSecret", () => {
  it("base64-encodes values as Kubernetes requires", () => {
    const secret = buildAgentRuntimeSecret(SPEC);
    expect(secret.data?.ARCHESTRA_MCP_GATEWAY_TOKEN).toBe(
      Buffer.from("arch_secret", "utf8").toString("base64"),
    );
  });
});

describe("buildAgentRuntimePlatformEgressPolicy", () => {
  it.each([
    {
      name: "default API label",
      selector: undefined,
      apiLabels: { "archestra.io/platform-api": "true" },
    },
    {
      name: "custom deployment selector",
      selector: "app=custom-api,component=backend",
      apiLabels: { app: "custom-api", component: "backend" },
    },
  ])(
    "allows $name destinations without granting worker access",
    ({ selector, apiLabels }) => {
      const policy = buildAgentRuntimePlatformEgressPolicy({
        spec: SPEC,
        platformNamespace: "platform",
        platformPodLabels: parseLabelSelector(
          selector,
          config.agentRuntime.platformPodSelector,
        ),
        platformPorts: [9000],
        clusterDnsIps: [],
      });
      const destination = policy.spec?.egress?.[0]?.to?.[0];
      expect(destination?.namespaceSelector?.matchLabels).toEqual({
        "kubernetes.io/metadata.name": "platform",
      });
      const labels = destination?.podSelector?.matchLabels;
      expect(labels).toEqual(apiLabels);
      const workerLabels: Record<string, string> = {
        "archestra.io/p4-shim-client": "true",
        "app.kubernetes.io/component": "worker",
      };
      expect(
        Object.entries(labels ?? {}).every(
          ([key, value]) => workerLabels[key] === value,
        ),
      ).toBe(false);
    },
  );

  it("selects only this Agent Runtime run's pods so MCP pods are unaffected", () => {
    const policy = buildAgentRuntimePlatformEgressPolicy({
      spec: SPEC,
      platformNamespace: "archestra",
      platformPodLabels: { "app.kubernetes.io/name": "archestra" },
      platformPorts: [9000],
      clusterDnsIps: [],
    });

    expect(policy.spec?.podSelector?.matchLabels).toEqual({
      [AGENT_RUNTIME_TASK_LABEL]: SPEC.taskId,
    });
    expect(policy.spec?.policyTypes).toEqual(["Egress"]);
    expect(policy.spec?.egress?.[0]?.ports?.[0]?.port).toBe(9000);
  });

  it.each([
    { ips: ["172.20.0.10"], cidrs: ["172.20.0.10/32"] },
    { ips: ["169.254.20.10"], cidrs: ["169.254.20.10/32"] },
    {
      ips: ["10.96.0.10", "fd00:1234::10"],
      cidrs: ["10.96.0.10/32", "fd00:1234::10/128"],
    },
    { ips: [], cidrs: [] },
  ])(
    "limits DNS to known resolvers and labelled kube-dns pods ($ips)",
    ({ ips, cidrs }) => {
      const policy = buildAgentRuntimePlatformEgressPolicy({
        spec: SPEC,
        platformNamespace: "archestra",
        platformPodLabels: { "app.kubernetes.io/name": "archestra" },
        platformPorts: [9000],
        clusterDnsIps: ips,
      });

      const dnsRules = (policy.spec?.egress ?? []).filter((rule) =>
        rule.ports?.some((port) => port.port === 53),
      );
      expect(dnsRules.flatMap((rule) => rule.to ?? [])).toEqual([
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
        ...cidrs.map((cidr) => ({ ipBlock: { cidr } })),
      ]);
      // An empty `to` means all destinations in Kubernetes, not fail-closed.
      for (const rule of dnsRules) {
        expect(rule.to?.length).toBeGreaterThan(0);
        expect(rule.ports).toEqual([
          { protocol: "UDP", port: 53 },
          { protocol: "TCP", port: 53 },
        ]);
      }
    },
  );
});
