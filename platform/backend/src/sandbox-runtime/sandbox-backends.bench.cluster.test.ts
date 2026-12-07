import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import type { ReplayEntry } from "@archestra/sandbox-rs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sandboxPolicyMarkerName } from "@/k8s/dagger-environment-runtime/network-policy";
import { podSandboxBackend } from "./pod-backend";

// Times the same workloads on the Dagger backend and on pod sandboxes. Opt in
// on a disposable Kind cluster that runs a Dagger engine
// (docker/dagger-engine.quickstart.yaml), with the sandbox-rs addon built:
// ARCHESTRA_TEST_SANDBOX_BENCH_CONTEXT=kind-archestra \
//   ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$HOME/.kube/config \
//   _EXPERIMENTAL_DAGGER_CLI_BIN=$HOME/.dev-bin/dagger \
//   _EXPERIMENTAL_DAGGER_RUNNER_HOST='kube-pod://dagger-runtime-engine-0?namespace=default&container=dagger-engine' \
//   ARCHESTRA_DAGGER_RUNTIME_IMAGE=ghcr.io/archestra-ai/sandbox-base:latest \
//   ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT=true \
//   pnpm --dir backend exec vitest run src/sandbox-runtime/sandbox-backends.bench.cluster.test.ts
const context = process.env.ARCHESTRA_TEST_SANDBOX_BENCH_CONTEXT;

// The limits a deployment runs with by default (config.skillsSandbox).
const LIMITS = {
  outputBytesLimit: 256 * 1024,
  fileSizeLimitBytes: 32 * 1024 * 1024,
  cpuSeconds: 30,
  memoryBytes: 1024 * 1024 * 1024,
};
const HOME = "/home/sandbox";
const TIMEOUT_SECONDS = 120;

interface RunParams {
  command: string;
  replayEntries: ReplayEntry[];
  commandId?: string;
  sandboxKey?: string;
}

interface Backend {
  name: string;
  run(params: RunParams): Promise<{ stdout: string; exitCode: number }>;
  readArtifact(params: {
    path: string;
    replayEntries: ReplayEntry[];
    sandboxKey?: string;
  }): Promise<{ sizeBytes: number }>;
}

describe.skipIf(!context)(
  "sandbox backends side by side",
  {
    // The first test of each backend times its start, so order matters.
    shuffle: false,
  },
  () => {
    const namespace = `sandbox-bench-${randomUUID().slice(0, 8)}`;
    const environment = { environmentId: randomUUID(), namespace };
    const kubectl = (args: string[]) =>
      execFileSync("kubectl", ["--context", context ?? "", ...args], {
        encoding: "utf8",
        timeout: 120_000,
      });
    const rows: { scenario: string; dagger: string; pod: string }[] = [];
    const results = new Map<string, Record<string, string>>();
    const record = (scenario: string, backend: string, value: string) => {
      results.set(scenario, { ...results.get(scenario), [backend]: value });
    };

    const pod: Backend = {
      name: "pod",
      run: (params) =>
        podSandboxBackend.run({
          ...LIMITS,
          ...params,
          cwd: HOME,
          timeoutSeconds: TIMEOUT_SECONDS,
          environment,
        }),
      readArtifact: (params) =>
        podSandboxBackend.readArtifact({
          ...LIMITS,
          ...params,
          defaultCwd: HOME,
          environment,
        }),
    };
    const dagger: Backend = {
      name: "dagger",
      run: async (params) => {
        const { runSandbox } = await import("@archestra/sandbox-rs");
        return runSandbox({
          limits: LIMITS,
          command: params.command,
          commandId: params.commandId,
          replayEntries: params.replayEntries,
          cwd: HOME,
          timeoutSeconds: TIMEOUT_SECONDS,
        });
      },
      readArtifact: async (params) => {
        const { readArtifact } = await import("@archestra/sandbox-rs");
        return readArtifact({
          limits: LIMITS,
          path: params.path,
          replayEntries: params.replayEntries,
          defaultCwd: HOME,
        });
      },
    };
    const backends = [dagger, pod];

    /** A sandbox as the skill service drives it: a growing log of what ran. */
    function sandbox(backend: Backend) {
      const sandboxKey = randomUUID();
      const log: ReplayEntry[] = [];
      return {
        log,
        sandboxKey,
        async run(command: string) {
          const commandId = randomUUID();
          const result = await backend.run({
            command,
            commandId,
            sandboxKey,
            replayEntries: [...log],
          });
          log.push({
            kind: "command",
            command: {
              id: commandId,
              command,
              timeoutSeconds: TIMEOUT_SECONDS,
            },
          } as ReplayEntry);
          return result;
        },
      };
    }

    const spareCount = () =>
      kubectl([
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        "archestra.io/sandbox-state=spare",
        "--field-selector=status.phase=Running",
        "-o",
        "name",
      ])
        .split("\n")
        .filter(Boolean).length;
    /** The pool holds one spare; wait for it so every sample starts the same. */
    const settle = (backend: Backend) =>
      backend === pod
        ? expect.poll(spareCount, { timeout: 60_000 }).toBeGreaterThan(0)
        : Promise.resolve();

    beforeAll(async () => {
      if (!context?.startsWith("kind-")) {
        throw new Error("Use a disposable Kind cluster");
      }
      kubectl(["create", "namespace", namespace]);
      kubectl([
        "create",
        "configmap",
        sandboxPolicyMarkerName(environment.environmentId),
        "-n",
        namespace,
      ]);
      await podSandboxBackend.check();
      podSandboxBackend.prewarm(environment);
    }, 60_000);

    afterAll(() => {
      podSandboxBackend.shutdown();
      for (const [scenario, byBackend] of results) {
        rows.push({
          scenario,
          dagger: byBackend.dagger ?? "-",
          pod: byBackend.pod ?? "-",
        });
      }
      const width = Math.max(...rows.map((row) => row.scenario.length));
      const lines = rows.map(
        (row) =>
          `${row.scenario.padEnd(width)}  ${row.dagger.padStart(16)}  ${row.pod.padStart(16)}`,
      );
      process.stderr.write(
        `\n${"scenario".padEnd(width)}  ${"dagger".padStart(16)}  ${"pod".padStart(16)}\n${lines.join("\n")}\n\n`,
      );
      if (context) kubectl(["delete", "namespace", namespace, "--wait=false"]);
    });

    for (const backend of backends) {
      describe(backend.name, { shuffle: false }, () => {
        test("first call after the backend starts", async () => {
          const ms = await time(() =>
            backend.run({ command: "true", replayEntries: [] }),
          );
          record("backend start + first command", backend.name, `${ms} ms`);
        }, 600_000);

        test("first command of a new sandbox", async () => {
          const samples: number[] = [];
          for (let i = 0; i < 10; i++) {
            await settle(backend);
            const box = sandbox(backend);
            samples.push(await time(() => box.run(`echo ${i}`)));
          }
          record("new sandbox, first command", backend.name, summary(samples));
        }, 600_000);

        test("commands in a sandbox as its history grows", async () => {
          await settle(backend);
          const box = sandbox(backend);
          const samples: number[] = [];
          for (let i = 0; i < 40; i++) {
            samples.push(await time(() => box.run(`echo ${i} >> log.txt`)));
          }
          const check = await box.run("wc -l < log.txt");
          expect(check.stdout.trim()).toBe("40");
          record(
            "same sandbox, commands 2-10",
            backend.name,
            summary(samples.slice(1, 10)),
          );
          record(
            "same sandbox, commands 31-40",
            backend.name,
            summary(samples.slice(30)),
          );
        }, 600_000);

        test("a python command that imports numpy", async () => {
          await settle(backend);
          const box = sandbox(backend);
          await box.run("true");
          const samples: number[] = [];
          for (let i = 0; i < 10; i++) {
            samples.push(
              await time(() =>
                box.run(
                  `python3 -c "import numpy; print(numpy.arange(${i + 10}).sum())"`,
                ),
              ),
            );
          }
          record("python + numpy command", backend.name, summary(samples));
        }, 600_000);

        test("commands after a large file is written", async () => {
          await settle(backend);
          const box = sandbox(backend);
          const write = await time(() =>
            box.run("head -c 200000000 /dev/urandom > blob.bin"),
          );
          const samples: number[] = [];
          for (let i = 0; i < 5; i++) {
            samples.push(await time(() => box.run(`echo ${i}`)));
          }
          record("write a 200 MB file", backend.name, `${write} ms`);
          record("commands after that file", backend.name, summary(samples));
        }, 600_000);

        test("a one-off run that mounts a skill", async () => {
          const mount = {
            kind: "skill_mount",
            skillMount: {
              skillName: "helper",
              files: Array.from({ length: 12 }, (_, index) => ({
                skillName: "helper",
                path: `helper_${index}.py`,
                encoding: "utf8",
                content: `def value():\n    return ${index}\n${"# padding\n".repeat(200)}`,
              })),
            },
          } as ReplayEntry;
          const samples: number[] = [];
          for (let i = 0; i < 10; i++) {
            await settle(backend);
            let stdout = "";
            samples.push(
              await time(async () => {
                const result = await backend.run({
                  command: `python3 -c "import helper_3; print(helper_3.value() + ${i})"`,
                  replayEntries: [mount],
                });
                stdout = result.stdout;
              }),
            );
            expect(stdout.trim()).toBe(String(3 + i));
          }
          record(
            "one-off run with a skill mount",
            backend.name,
            summary(samples),
          );
        }, 600_000);

        test("reading an artifact", async () => {
          await settle(backend);
          const box = sandbox(backend);
          await box.run("head -c 1000000 /dev/urandom > report.bin");
          const samples: number[] = [];
          for (let i = 0; i < 5; i++) {
            samples.push(
              await time(async () => {
                const artifact = await backend.readArtifact({
                  path: `${HOME}/report.bin`,
                  replayEntries: [...box.log],
                  sandboxKey: box.sandboxKey,
                });
                expect(artifact.sizeBytes).toBe(1_000_000);
              }),
            );
          }
          record("read a 1 MB artifact", backend.name, summary(samples));
        }, 600_000);

        test("eight sandboxes at once", async () => {
          await settle(backend);
          const boxes = Array.from({ length: 8 }, () => sandbox(backend));
          const ms = await time(() =>
            Promise.all(
              boxes.map(async (box) => {
                for (let i = 0; i < 5; i++) await box.run(`echo ${i}`);
              }),
            ),
          );
          record("8 new sandboxes x 5 commands", backend.name, `${ms} ms`);
        }, 600_000);
      });
    }

    test("pod: rebuilding a sandbox whose pod was lost", async () => {
      await settle(pod);
      const box = sandbox(pod);
      for (let i = 0; i < 20; i++) await box.run(`echo ${i} >> log.txt`);
      kubectl([
        "delete",
        "pods",
        "-n",
        namespace,
        "-l",
        "archestra.io/sandbox-state=claimed",
        "--grace-period=0",
      ]);
      await settle(pod);
      const ms = await time(async () => {
        const result = await box.run("wc -l < log.txt");
        expect(result.stdout.trim()).toBe("20");
      });
      record("rebuild after pod loss, 20 commands", "pod", `${ms} ms`);
      record(
        "rebuild after pod loss, 20 commands",
        "dagger",
        "n/a (disk cache)",
      );
    }, 600_000);
  },
);

async function time(fn: () => Promise<unknown>): Promise<number> {
  const start = performance.now();
  await fn();
  return Math.round(performance.now() - start);
}

function summary(samples: number[]): string {
  const sorted = [...samples].sort((a, b) => a - b);
  const p50 = sorted[Math.floor(sorted.length / 2)];
  return `${p50} ms (max ${sorted.at(-1)})`;
}
