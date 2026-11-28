import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import type { ReplayEntry } from "@archestra/sandbox-rs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sandboxPolicyMarkerName } from "@/k8s/dagger-environment-runtime/network-policy";
import { PodSandboxBackend, podSandboxBackend } from "./pod-backend";

// Stress and chaos for both code sandbox backends on one disposable Kind
// cluster that runs a Dagger engine (docker/dagger-engine.quickstart.yaml),
// with the sandbox-rs addon built. The same workloads run on each; every
// command's output is checked, not just its exit code. Opt in:
// ARCHESTRA_TEST_SANDBOX_STRESS_CONTEXT=kind-archestra \
//   ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$HOME/.kube/config \
//   _EXPERIMENTAL_DAGGER_CLI_BIN=$HOME/.dev-bin/dagger \
//   _EXPERIMENTAL_DAGGER_RUNNER_HOST='kube-pod://dagger-runtime-engine-0?namespace=default&container=dagger-engine' \
//   ARCHESTRA_DAGGER_RUNTIME_IMAGE=ghcr.io/archestra-ai/sandbox-base:latest \
//   ARCHESTRA_CODE_RUNTIME_BASE_PREBUILT=true \
//   pnpm --dir backend exec vitest run src/sandbox-runtime/sandbox-stress.cluster.test.ts
// ARCHESTRA_TEST_SANDBOX_STRESS_BACKENDS=pod (or dagger) runs one of them.
const context = process.env.ARCHESTRA_TEST_SANDBOX_STRESS_CONTEXT;
const only = process.env.ARCHESTRA_TEST_SANDBOX_STRESS_BACKENDS?.split(",");
const REPORT = process.env.ARCHESTRA_TEST_SANDBOX_STRESS_REPORT;

const LIMITS = {
  outputBytesLimit: 256 * 1024,
  fileSizeLimitBytes: 32 * 1024 * 1024,
  cpuSeconds: 30,
  memoryBytes: 1024 * 1024 * 1024,
};
const HOME = "/home/sandbox";
const TIMEOUT_SECONDS = 120;
const LONG = 30 * 60_000;

interface Execution {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated: boolean;
}

interface Backend {
  name: "dagger" | "pod";
  run(params: {
    command: string;
    replayEntries: ReplayEntry[];
    commandId: string;
    sandboxKey: string;
    timeoutSeconds?: number;
  }): Promise<Execution>;
}

describe.skipIf(!context)(
  "sandbox backends under stress",
  { shuffle: false },
  () => {
    const namespace = `sandbox-stress-${randomUUID().slice(0, 8)}`;
    const environment = { environmentId: randomUUID(), namespace };
    const kubectl = (args: string[]) =>
      execFileSync("kubectl", ["--context", context ?? "", ...args], {
        encoding: "utf8",
        timeout: 120_000,
      });
    const results: Record<string, Record<string, unknown>> = {};
    const record = (scenario: string, backend: string, value: unknown) => {
      results[scenario] = { ...results[scenario], [backend]: value };
    };

    const podRun =
      (instance: PodSandboxBackend): Backend["run"] =>
      (params) =>
        instance.run({
          ...LIMITS,
          ...params,
          timeoutSeconds: params.timeoutSeconds ?? TIMEOUT_SECONDS,
          cwd: HOME,
          environment,
        });
    const pod: Backend = { name: "pod", run: podRun(podSandboxBackend) };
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
          timeoutSeconds: params.timeoutSeconds ?? TIMEOUT_SECONDS,
        });
      },
    };
    const backends = [dagger, pod].filter(
      (backend) => !only || only.includes(backend.name),
    );

    /** A sandbox as the skill service drives it: its log of what ran. */
    function sandbox(backend: Backend, run = backend.run) {
      const sandboxKey = randomUUID();
      const log: ReplayEntry[] = [];
      return {
        log,
        sandboxKey,
        async run(command: string, timeoutSeconds?: number) {
          const commandId = randomUUID();
          const started = performance.now();
          const result = await run({
            command,
            commandId,
            sandboxKey,
            replayEntries: [...log],
            timeoutSeconds,
          });
          const ms = performance.now() - started;
          log.push({
            kind: "command",
            command: {
              id: commandId,
              command,
              timeoutSeconds: timeoutSeconds ?? TIMEOUT_SECONDS,
            },
          } as ReplayEntry);
          return { ...result, ms };
        },
      };
    }

    /**
     * A sandbox's worth of ordinary work. Every step checks what the steps
     * before it left behind, so a lost, repeated or foreign command fails.
     */
    async function workload(
      box: ReturnType<typeof sandbox>,
      id: number,
      steps: number,
      latencies: number[],
      labels: string[] = [],
    ): Promise<string[]> {
      const failures: string[] = [];
      for (let step = 0; step < steps; step++) {
        const kind = step % 5;
        const command =
          kind === 0 || kind === 1
            ? `echo ${id}-${step} >> log.txt && wc -l < log.txt`
            : kind === 2
              ? `python3 -c "import hashlib,pathlib; d=pathlib.Path('log.txt').read_bytes(); print(len(d.splitlines()), hashlib.sha256(d).hexdigest()[:8])"`
              : kind === 3
                ? `head -c 2000000 /dev/urandom > blob-${step}.bin && ls blob-*.bin | wc -l`
                : `cat log.txt | tail -n 1`;
        const appended = Array.from(
          { length: step + 1 },
          (_, index) => index,
        ).filter((index) => index % 5 <= 1);
        let result: Awaited<ReturnType<typeof box.run>>;
        try {
          result = await box.run(command);
        } catch (error) {
          failures.push(`#${id} step ${step}: threw ${String(error)}`);
          return failures;
        }
        latencies.push(result.ms);
        labels.push(`#${id}/${step}`);
        const out = result.stdout.trim();
        const expected =
          kind === 0 || kind === 1
            ? String(appended.length)
            : kind === 2
              ? String(appended.length)
              : kind === 3
                ? String(Math.floor((step + 2) / 5))
                : `${id}-${appended.at(-1)}`;
        const actual = kind === 2 ? out.split(" ")[0] : out;
        if (result.exitCode !== 0 || actual !== expected) {
          failures.push(
            `#${id} step ${step}: exit ${result.exitCode}, expected "${expected}", got "${out.slice(0, 80)}" ${result.stderr.slice(0, 120)}`,
          );
        }
      }
      const final = await box.run("cat log.txt");
      const lines = final.stdout.trim().split("\n");
      const want = Array.from({ length: steps }, (_, step) => step)
        .filter((step) => step % 5 <= 1)
        .map((step) => `${id}-${step}`);
      if (JSON.stringify(lines) !== JSON.stringify(want)) {
        failures.push(`#${id} final log: ${lines.slice(0, 5).join(",")}…`);
      }
      return failures;
    }

    async function fleet(params: {
      backend: Backend;
      sandboxes: number;
      steps: number;
      run?: (index: number) => Backend["run"];
    }) {
      const latencies: number[] = [];
      const labels: string[] = [];
      const started = performance.now();
      const failures = (
        await Promise.all(
          Array.from({ length: params.sandboxes }, (_, index) =>
            workload(
              sandbox(params.backend, params.run?.(index)),
              index,
              params.steps,
              latencies,
              labels,
            ),
          ),
        )
      ).flat();
      return {
        commands: latencies.length,
        failures,
        wallSeconds: Math.round((performance.now() - started) / 100) / 10,
        ...percentiles(latencies),
        slowest: latencies
          .map((ms, index) => `${labels[index]} ${Math.round(ms)}ms`)
          .sort(
            (a, b) =>
              Number(b.split(" ")[1].slice(0, -2)) -
              Number(a.split(" ")[1].slice(0, -2)),
          )
          .slice(0, 5),
      };
    }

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
    }, 120_000);

    afterAll(() => {
      podSandboxBackend.shutdown();
      const lines = Object.entries(results).map(
        ([scenario, byBackend]) =>
          `${scenario}\n${Object.entries(byBackend)
            .map(([backend, value]) => `  ${backend}: ${JSON.stringify(value)}`)
            .join("\n")}`,
      );
      process.stderr.write(`\n${lines.join("\n")}\n\n`);
      if (REPORT) writeFileSync(REPORT, JSON.stringify(results, null, 2));
      if (context) kubectl(["delete", "namespace", namespace, "--wait=false"]);
    });

    for (const backend of backends) {
      describe(backend.name, { shuffle: false }, () => {
        for (const sandboxes of [10, 25, 50]) {
          test(
            `${sandboxes} sandboxes at once, 15 commands each`,
            async () => {
              const outcome = await fleet({ backend, sandboxes, steps: 15 });
              record(`${sandboxes} concurrent sandboxes`, backend.name, {
                ...outcome,
                failures: outcome.failures.length,
                firstFailures: outcome.failures.slice(0, 3),
              });
              expect(outcome.failures).toEqual([]);
            },
            LONG,
          );
        }

        test(
          "one sandbox, 150 commands",
          async () => {
            const box = sandbox(backend);
            const latencies: number[] = [];
            for (let step = 0; step < 150; step++) {
              const result = await box.run(`echo ${step} >> log.txt`);
              expect(result.exitCode).toBe(0);
              latencies.push(result.ms);
            }
            expect((await box.run("wc -l < log.txt")).stdout.trim()).toBe(
              "150",
            );
            record("long history: commands 1-10", backend.name, {
              ...percentiles(latencies.slice(0, 10)),
            });
            record("long history: commands 141-150", backend.name, {
              ...percentiles(latencies.slice(140)),
            });
          },
          LONG,
        );

        test(
          "limits hold under load and stay inside their sandbox",
          async () => {
            // 20 sandboxes work normally while 10 others time out, run out of
            // memory or flood their output, all at once.
            const noisy = Array.from({ length: 10 }, (_, index) => {
              const box = sandbox(backend);
              const kind = index % 3;
              return (async () => {
                await box.run("echo ready > ready.txt");
                const result =
                  kind === 0
                    ? await box.run("sleep 60", 3)
                    : kind === 1
                      ? await box.run(
                          `python3 -c "a = bytearray(3 * 1024 ** 3); print(len(a))"`,
                        )
                      : await box.run("yes overflow | head -c 5000000");
                const after = await box.run(
                  "cat ready.txt && pgrep -c sleep || true",
                );
                return {
                  kind,
                  result,
                  after: after.stdout.trim(),
                  ms: Math.round(result.ms),
                };
              })();
            });
            const steady = fleet({ backend, sandboxes: 20, steps: 10 });
            const [outcomes, calm] = await Promise.all([
              Promise.all(noisy),
              steady,
            ]);
            for (const { kind, result, after } of outcomes) {
              if (kind === 0) {
                expect(result.timedOut).toBe(true);
                expect(result.exitCode).toBe(124);
              } else if (kind === 1) {
                expect(result.exitCode).not.toBe(0);
              } else {
                expect(result.truncated).toBe(true);
              }
              // The sandbox still works, and nothing from the limit is left running.
              expect(after.split("\n")[0]).toBe("ready");
              expect(after.split("\n")[1] ?? "0").toBe("0");
            }
            record("limits under load (20 steady sandboxes)", backend.name, {
              ...calm,
              noisyMs: outcomes.map(
                ({ kind, ms }) =>
                  `${["timeout", "memory", "output"][kind]} ${ms}ms`,
              ),
              failures: calm.failures.length,
              firstFailures: calm.failures.slice(0, 3),
            });
            expect(calm.failures).toEqual([]);
          },
          LONG,
        );

        test(
          "chaos: the infrastructure fails during the work",
          async () => {
            let stop = false;
            let kills = 0;
            // Pods: any sandbox's pod may vanish at any moment. Dagger: the
            // engine every sandbox runs on restarts once.
            const chaos = (async () => {
              if (backend.name === "dagger") {
                await sleep(1_500);
                kubectl([
                  "delete",
                  "pod",
                  "-n",
                  "default",
                  "dagger-runtime-engine-0",
                  "--grace-period=0",
                ]);
                kills++;
                return;
              }
              while (!stop) {
                await sleep(1_500);
                const pods = kubectl([
                  "get",
                  "pods",
                  "-n",
                  namespace,
                  "-l",
                  "archestra.io/sandbox-state=claimed",
                  "-o",
                  "name",
                ])
                  .split("\n")
                  .filter(Boolean);
                const victim = pods[Math.floor(Math.random() * pods.length)];
                if (!victim || stop) continue;
                try {
                  kubectl([
                    "delete",
                    victim,
                    "-n",
                    namespace,
                    "--grace-period=0",
                    "--wait=false",
                  ]);
                  kills++;
                } catch {}
              }
            })();
            const outcome = await fleet({ backend, sandboxes: 20, steps: 40 });
            stop = true;
            await chaos;
            record("chaos (20 sandboxes x 40 commands)", backend.name, {
              ...outcome,
              kills,
              failures: outcome.failures.length,
              firstFailures: outcome.failures.slice(0, 3),
            });
            if (backend.name === "dagger") {
              await waitForEngine(kubectl);
            }
            expect(outcome.failures).toEqual([]);
          },
          LONG,
        );

        test(
          "an expensive history, then a gap, then the next command",
          async () => {
            // Setup a real sandbox might do: a deterministic ~10 s build,
            // then a download whose bytes differ each time it runs (a random
            // stand-in for a package index or a URL whose content changes),
            // then ten small commands.
            const box = sandbox(backend);
            const setup = await box.run(
              `python3 -c "import hashlib; h=b'x'
for _ in range(12_000_000): h=hashlib.sha256(h).digest()
open('built.txt','w').write(h.hex())" && echo built`,
            );
            expect(setup.stdout.trim()).toBe("built");
            await box.run(
              "head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n' > fetched.txt",
            );
            for (let step = 0; step < 10; step++) {
              await box.run(`echo ${step} >> log.txt`);
            }
            const probe =
              "head -c 12 built.txt; echo; cat fetched.txt; echo; wc -l < log.txt";
            const warm = await box.run(probe);
            // The gap: pods lose their pod (what idling out or a node loss
            // does) and come back from their snapshot; Dagger keeps its cache.
            if (backend.name === "pod") {
              await podSandboxBackend.snapshots.settled();
              kubectl([
                "delete",
                "pods",
                "-n",
                namespace,
                "-l",
                "archestra.io/sandbox-state=claimed",
                "--grace-period=0",
              ]);
            }
            const resumed = await box.run(probe);
            const [builtBefore, fetchedBefore, linesBefore] =
              warm.stdout.split("\n");
            const [builtAfter, fetchedAfter, linesAfter] =
              resumed.stdout.split("\n");
            record("expensive history (10 s setup) after a gap", backend.name, {
              setupMs: Math.round(setup.ms),
              beforeGapMs: Math.round(warm.ms),
              afterGapMs: Math.round(resumed.ms),
              deterministicFilesSame:
                builtBefore === builtAfter && linesBefore === linesAfter,
              nonDeterministicFileSame: fetchedBefore === fetchedAfter,
            });
            // Nothing ran again: even the bytes no command could reproduce
            // are the same.
            expect(builtAfter).toBe(builtBefore);
            expect(linesAfter).toBe(linesBefore);
            expect(fetchedAfter).toBe(fetchedBefore);
          },
          LONG,
        );

        if (backend.name === "pod") {
          test(
            "two platform replicas share the sandboxes",
            async () => {
              const other = new PodSandboxBackend();
              try {
                const replicas = [podRun(podSandboxBackend), podRun(other)];
                // Each command goes to either replica at random.
                const outcome = await fleet({
                  backend,
                  sandboxes: 15,
                  steps: 15,
                  run: () => (params) =>
                    replicas[Math.floor(Math.random() * 2)](params),
                });
                record("two replicas, random routing", backend.name, {
                  ...outcome,
                  failures: outcome.failures.length,
                  firstFailures: outcome.failures.slice(0, 3),
                });
                expect(outcome.failures).toEqual([]);
              } finally {
                other.shutdown();
              }
            },
            LONG,
          );

          test(
            "a restarted platform picks its sandboxes up without replay",
            async () => {
              const box = sandbox(backend);
              for (let step = 0; step < 20; step++) {
                await box.run(`echo ${step} >> log.txt`);
              }
              // A new process: nothing in memory about this sandbox's pod.
              const fresh = new PodSandboxBackend();
              try {
                const before = kubectl([
                  "get",
                  "pods",
                  "-n",
                  namespace,
                  "-l",
                  "archestra.io/sandbox-state=claimed",
                  "-o",
                  "jsonpath={.items[*].metadata.uid}",
                ]);
                const started = performance.now();
                const after = await podRun(fresh)({
                  command: "wc -l < log.txt",
                  commandId: randomUUID(),
                  sandboxKey: box.sandboxKey,
                  replayEntries: [...box.log],
                });
                const ms = Math.round(performance.now() - started);
                expect(after.stdout.trim()).toBe("20");
                const uids = kubectl([
                  "get",
                  "pods",
                  "-n",
                  namespace,
                  "-l",
                  "archestra.io/sandbox-state=claimed",
                  "-o",
                  "jsonpath={.items[*].metadata.uid}",
                ]);
                // The same pod carried on: nothing was replayed.
                expect(uids).toBe(before);
                record("restarted platform, 20-command sandbox", backend.name, {
                  firstCommandMs: ms,
                  samePod: uids === before,
                });
              } finally {
                fresh.shutdown();
              }
            },
            LONG,
          );

          test(
            "nothing is left behind",
            async () => {
              const leftover = kubectl([
                "get",
                "pods",
                "-n",
                namespace,
                "-l",
                "archestra.io/sandbox-state=claimed",
                "--field-selector=status.phase!=Running",
                "-o",
                "name",
              ]).trim();
              expect(leftover).toBe("");
            },
            LONG,
          );
        }
      });
    }
  },
);

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    sorted.length
      ? Math.round(
          sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))],
        )
      : 0;
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: at(1) };
}

async function waitForEngine(kubectl: (args: string[]) => string) {
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    try {
      const phase = kubectl([
        "get",
        "pod",
        "-n",
        "default",
        "dagger-runtime-engine-0",
        "-o",
        "jsonpath={.status.containerStatuses[0].ready}",
      ]);
      if (phase === "true") return;
    } catch {}
    await sleep(2_000);
  }
  throw new Error("The Dagger engine did not come back");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
