import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import type { ReplayEntry } from "@archestra/sandbox-rs";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { sandboxPolicyMarkerName } from "@/k8s/dagger-environment-runtime/network-policy";
import { PodSandboxBackend, podSandboxBackend } from "./pod-backend";

// Opt in on a disposable Kind cluster. The backend reads its kubeconfig from
// the orchestrator settings, so point those at the cluster too:
// ARCHESTRA_TEST_POD_SANDBOX_CONTEXT=kind-archestra \
//   ARCHESTRA_ORCHESTRATOR_KUBECONFIG=$HOME/.kube/config \
//   pnpm --dir backend exec vitest run src/sandbox-runtime/pod-backend.cluster.test.ts
const context = process.env.ARCHESTRA_TEST_POD_SANDBOX_CONTEXT;

const LIMITS = {
  outputBytesLimit: 4096,
  fileSizeLimitBytes: 64 * 1024,
  cpuSeconds: 30,
  memoryBytes: 1024 * 1024 * 1024,
};
const HOME = "/home/sandbox";

describe.skipIf(!context)("pod sandbox backend on a cluster", () => {
  const namespace = `pod-sandbox-${randomUUID().slice(0, 8)}`;
  const environment = { environmentId: randomUUID(), namespace };
  const kubectl = (args: string[], input?: string) =>
    execFileSync("kubectl", ["--context", context ?? "", ...args], {
      encoding: "utf8",
      input,
      timeout: 60_000,
    });
  const podNames = () =>
    kubectl([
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

  const podUids = () =>
    kubectl([
      "get",
      "pods",
      "-n",
      namespace,
      "-l",
      "archestra.io/sandbox-state=claimed",
      "-o",
      "jsonpath={.items[*].metadata.uid}",
    ])
      .split(" ")
      .filter(Boolean)
      .sort();

  /**
   * A sandbox as the skill service drives it: a growing log of what ran.
   * `from` is the same sandbox as another replica sees it.
   */
  function sandbox(
    backend: PodSandboxBackend = podSandboxBackend,
    from?: { sandboxKey: string; log: ReplayEntry[] },
  ) {
    const sandboxKey = from?.sandboxKey ?? randomUUID();
    const log: ReplayEntry[] = from?.log ?? [];
    return {
      sandboxKey,
      log,
      async run(
        command: string,
        extra: {
          timeoutSeconds?: number;
          stdin?: string;
          secret?: string;
        } = {},
      ) {
        const commandId = randomUUID();
        const timeoutSeconds = extra.timeoutSeconds ?? 30;
        const result = await backend.run({
          ...LIMITS,
          command,
          commandId,
          sandboxKey,
          cwd: HOME,
          timeoutSeconds,
          replayEntries: [...log],
          environment,
          stdin: extra.stdin,
          secretEnv: extra.secret
            ? [{ name: "API_TOKEN", value: extra.secret }]
            : undefined,
        });
        log.push({
          kind: "command",
          command: { id: commandId, command, timeoutSeconds },
        } satisfies ReplayEntry);
        return result;
      },
      readArtifact(path: string) {
        return backend.readArtifact({
          ...LIMITS,
          path,
          defaultCwd: HOME,
          sandboxKey,
          replayEntries: [...log],
          environment,
        });
      },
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
  }, 60_000);

  afterAll(() => {
    podSandboxBackend.shutdown();
    if (context) {
      kubectl(["delete", "namespace", namespace, "--wait=false"]);
    }
  });

  test("runs a command in the baked toolchain", async () => {
    const box = sandbox();
    const result = await box.run(
      'python3 -c "import numpy, os; print(numpy.zeros(2).sum(), os.getuid())"; echo oops >&2; exit 3',
    );
    expect(result).toMatchObject({
      stdout: "0.0 1000\n",
      stderr: "oops\n",
      exitCode: 3,
      timedOut: false,
      truncated: false,
    });
  }, 180_000);

  test("keeps files between commands and never re-runs history on a live pod", async () => {
    const box = sandbox();
    await box.run(
      "echo ran >> runs.log && mkdir -p out && echo data > out/a.txt",
    );
    await box.run("echo ran >> runs.log");
    const podsAfterFirstRuns = podUids();
    const result = await box.run("cat runs.log out/a.txt; pwd");
    expect(result.stdout).toBe(`ran\nran\ndata\n${HOME}\n`);
    // Replaying on a new pod would give the same files; the pod must be the same.
    expect(podsAfterFirstRuns).toEqual(expect.arrayContaining(podUids()));
  }, 180_000);

  const deleteSandboxPods = () =>
    kubectl([
      "delete",
      "pods",
      "-n",
      namespace,
      "-l",
      "archestra.io/sandbox-state",
      "--grace-period=0",
    ]);
  const store = (command: string) =>
    kubectl([
      "exec",
      "-n",
      namespace,
      "code-sandbox-snapshots-0",
      "--",
      "sh",
      "-c",
      command,
    ]);

  // Each command writes a random token, so the token says whether it ran
  // again: a restore keeps it, a replay makes a new one. Reading a token is an
  // artifact read, which runs nothing and adds no layer.
  const token = (name: string) =>
    `head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \\n' > ${name}.token`;
  async function withHistory() {
    const box = sandbox();
    await box.run(
      `${token("first")}; head -c 3000000 /dev/urandom > blob.bin; sha256sum blob.bin > blob.sum; mkdir -p d/e; ln -s blob.bin link; echo one > state.txt`,
    );
    await box.run(
      `${token("second")}; echo two >> state.txt; rm -r d; mkdir -p ~/.local/pkg && echo installed > ~/.local/pkg/f`,
    );
    await podSandboxBackend.snapshots.settled();
    return { box, tokens: await tokens(box) };
  }
  async function tokens(box: ReturnType<typeof sandbox>) {
    const read = async (name: string) =>
      Buffer.from(
        (await box.readArtifact(`${HOME}/${name}.token`)).dataBase64,
        "base64",
      ).toString();
    return { first: await read("first"), second: await read("second") };
  }

  test("brings a reclaimed pod back from its snapshot, running nothing again", async () => {
    const { box, tokens: before } = await withHistory();
    const pods = podUids();
    deleteSandboxPods();
    const result = await box.run(
      "cat state.txt; sha256sum -c blob.sum >/dev/null && echo blob-ok; readlink link; test -e d && echo d-back || echo d-gone; cat ~/.local/pkg/f",
    );
    expect(result.stdout).toBe(
      "one\ntwo\nblob-ok\nblob.bin\nd-gone\ninstalled\n",
    );
    expect(await tokens(box)).toEqual(before);
    expect(podUids()).not.toEqual(expect.arrayContaining(pods));
  }, 180_000);

  test("two replicas bringing a sandbox back at once share one pod", async () => {
    const other = new PodSandboxBackend();
    try {
      const { box, tokens: before } = await withHistory();
      const twin = sandbox(other, box);
      deleteSandboxPods();
      // A command on one replica and a read on the other: the same history,
      // so both must land on one pod.
      const [ran] = await Promise.all([
        box.run("echo three >> state.txt; hostname"),
        twin.readArtifact(`${HOME}/first.token`),
      ]);
      const claim = createHash("sha256")
        .update(`${environment.environmentId}\0${box.sandboxKey}`)
        .digest("hex")
        .slice(0, 32);
      const pods = kubectl([
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        `archestra.io/sandbox-claim=${claim}`,
        "-o",
        "jsonpath={.items[*].metadata.name}",
      ])
        .split(" ")
        .filter(Boolean);
      expect(pods).toEqual([ran.stdout.trim()]);
      expect(await tokens(box)).toEqual(before);
      expect((await twin.run("cat state.txt")).stdout).toBe(
        "one\ntwo\nthree\n",
      );
    } finally {
      other.shutdown();
    }
  }, 180_000);

  test("runs again only what a lost layer held", async () => {
    const { box, tokens: before } = await withHistory();
    // The newest layer is lost: the restore stops before the second command.
    for (const directory of store("ls /data").split("\n").filter(Boolean)) {
      store(`cd /data/${directory} && ls | sort -n | tail -1 | xargs -r rm -f`);
    }
    deleteSandboxPods();
    const after = await tokens(box);
    expect(after.first).toBe(before.first);
    expect(after.second).not.toBe(before.second);
    expect((await box.run("cat state.txt")).stdout).toBe("one\ntwo\n");
  }, 180_000);

  test("replays the whole log when the store has lost the sandbox", async () => {
    const { box, tokens: before } = await withHistory();
    store("rm -rf /data/*");
    deleteSandboxPods();
    const after = await tokens(box);
    expect(after.first).not.toBe(before.first);
    expect(after.second).not.toBe(before.second);
    expect((await box.run("cat state.txt")).stdout).toBe("one\ntwo\n");
  }, 180_000);

  test("starts over when the log no longer extends what the pod applied", async () => {
    const box = sandbox();
    await box.run("echo kept > kept.txt");
    await box.run("echo dropped > dropped.txt");
    box.log.pop();
    const result = await box.run("ls");
    expect(result.stdout).toContain("kept.txt");
    expect(result.stdout).not.toContain("dropped.txt");
  }, 180_000);

  test("applies uploads and skill mounts at their place in the log", async () => {
    const box = sandbox();
    box.log.push(
      {
        kind: "file",
        file: {
          path: `${HOME}/attachments/in/data.bin`,
          encoding: "base64",
          content: Buffer.from("binary\x00bytes").toString("base64"),
        },
      } as ReplayEntry,
      {
        kind: "skill_mount",
        skillMount: {
          skillName: "greeter",
          files: [
            {
              skillName: "greeter",
              path: "greeter.py",
              encoding: "utf8",
              content: "def greet():\n    return 'hello from skill'\n",
            },
            {
              skillName: "greeter",
              path: "assets/note.txt",
              encoding: "utf8",
              content: "note",
            },
          ],
        },
      } as ReplayEntry,
    );
    const result = await box.run(
      'wc -c < attachments/in/data.bin && python3 -c "import greeter; print(greeter.greet())" && cat /skills/greeter/assets/note.txt',
    );
    expect(result.stdout).toBe("12\nhello from skill\nnote");
    expect(result.exitCode).toBe(0);
  }, 180_000);

  test("enforces the timeout and leaves no process behind", async () => {
    const box = sandbox();
    const slow = await box.run("sleep 600 & sleep 600", { timeoutSeconds: 2 });
    expect(slow).toMatchObject({ exitCode: 124, timedOut: true });
    await box.run("nohup setsid sleep 600 >/dev/null 2>&1 &");
    const after = await box.run(
      "grep -lx sleep /proc/[0-9]*/comm 2>/dev/null | wc -l",
    );
    expect(after.stdout.trim()).toBe("0");
  }, 180_000);

  test("ends what a command leaves running, even detached from it", async () => {
    const box = sandbox();
    const started = Date.now();
    // Its own session, no command marker, and the command's stdout held open.
    const result = await box.run(
      "env -u ARCHESTRA_SANDBOX_COMMAND_ID setsid bash -c 'while true; do date +%s%N > beat; sleep 0.1; done' & echo started",
    );
    expect(result.stdout).toBe("started\n");
    expect(Date.now() - started).toBeLessThan(15_000);
    const first = (await box.run("sleep 1; cat beat")).stdout;
    const second = (await box.run("sleep 1; cat beat")).stdout;
    expect(second).toBe(first);
  }, 180_000);

  test("caps output and the memory a process may map", async () => {
    const box = sandbox();
    const loud = await box.run("head -c 100000 /dev/zero | tr '\\0' x");
    expect(loud.truncated).toBe(true);
    expect(loud.stdout).toHaveLength(
      LIMITS.outputBytesLimit + "\n...[output truncated]".length,
    );
    const greedy = await box.run(
      'python3 -c "b = bytearray(2 * 1024 * 1024 * 1024)"',
    );
    expect(greedy.exitCode).not.toBe(0);
    expect(greedy.stderr).toContain("MemoryError");
  }, 180_000);

  test("hands secrets and stdin to the live command only", async () => {
    const box = sandbox();
    const secret = `s3cr3t-${randomUUID()}`;
    const live = await box.run('cat; echo " token=$API_TOKEN"', {
      stdin: "from stdin",
      secret,
    });
    expect(live.stdout).toBe("from stdin token=***\n");
    const later = await box.run(
      // oxlint-disable-next-line no-template-curly-in-string -- shell expansion
      'echo "token=${API_TOKEN:-unset}"; cat',
    );
    expect(later.stdout).toBe("token=unset\n");
  }, 180_000);

  test("reads artifacts and names the ones it cannot", async () => {
    const box = sandbox();
    await box.run(
      "printf 'artifact body' > report.txt; head -c 100000 /dev/zero > big.bin",
    );
    const artifact = await box.readArtifact(`${HOME}/report.txt`);
    expect(Buffer.from(artifact.dataBase64, "base64").toString()).toBe(
      "artifact body",
    );
    expect(artifact.sizeBytes).toBe(13);
    await expect(box.readArtifact(`${HOME}/missing.txt`)).rejects.toMatchObject(
      { code: "ARCHESTRA_ARTIFACT_NOT_FOUND" },
    );
    await expect(box.readArtifact(`${HOME}/big.bin`)).rejects.toMatchObject({
      code: "ARCHESTRA_ARTIFACT_TOO_LARGE",
    });
  }, 180_000);

  test("gives a run with no sandbox key a pod of its own", async () => {
    const before = podNames().length;
    const run = (command: string) =>
      podSandboxBackend.run({
        ...LIMITS,
        command,
        cwd: HOME,
        timeoutSeconds: 30,
        replayEntries: [],
        environment,
      });
    await run("echo leak > leak.txt");
    const second = await run("ls leak.txt 2>&1 || true");
    expect(second.stdout).toContain("No such file");
    await expect
      .poll(() => podNames().length, { timeout: 30_000 })
      .toBe(before);
  }, 180_000);

  test("hands a new sandbox a spare pod and replaces the spare", async () => {
    const spares = () =>
      kubectl([
        "get",
        "pods",
        "-n",
        namespace,
        "-l",
        "archestra.io/sandbox-state=spare",
        "--field-selector=status.phase=Running",
        "-o",
        "jsonpath={.items[*].metadata.uid}",
      ])
        .split(" ")
        .filter(Boolean);
    podSandboxBackend.prewarm(environment);
    await expect.poll(spares, { timeout: 60_000 }).toHaveLength(1);
    const [spare] = spares();

    const box = sandbox();
    const started = performance.now();
    await box.run("echo taken > taken.txt");
    const elapsed = performance.now() - started;
    // The sandbox runs on the pod that was waiting, not on one started for it.
    expect(podUids()).toContain(spare);
    expect(elapsed).toBeLessThan(400);
    // And a replacement, which has run nothing, takes the spare's place.
    await expect.poll(spares, { timeout: 60_000 }).toHaveLength(1);
    expect(spares()).not.toContain(spare);

    const fresh = sandbox();
    const result = await fresh.run("ls taken.txt 2>&1 || true");
    expect(result.stdout).toContain("No such file");
  }, 180_000);

  test("refuses a target whose network policy is not applied", async () => {
    await expect(
      podSandboxBackend.run({
        ...LIMITS,
        command: "true",
        cwd: HOME,
        timeoutSeconds: 30,
        replayEntries: [],
        environment: { environmentId: randomUUID(), namespace },
      }),
    ).rejects.toMatchObject({ code: "ARCHESTRA_ENGINE_UNREACHABLE" });
  }, 60_000);

  test("reports how long cold and warm runs take", async () => {
    const time = async (fn: () => Promise<unknown>) => {
      const start = performance.now();
      await fn();
      return Math.round(performance.now() - start);
    };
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
    podSandboxBackend.prewarm(environment);
    await expect.poll(spareCount, { timeout: 60_000 }).toBeGreaterThan(0);
    const box = sandbox();
    const cold = await time(() => box.run("true"));
    const warm: number[] = [];
    for (let i = 0; i < 10; i++) warm.push(await time(() => box.run("true")));
    warm.sort((a, b) => a - b);
    await expect.poll(spareCount, { timeout: 60_000 }).toBeGreaterThan(0);
    const oneOff = await time(() =>
      podSandboxBackend.run({
        ...LIMITS,
        command: "true",
        cwd: HOME,
        timeoutSeconds: 30,
        replayEntries: [],
        environment,
      }),
    );
    process.stderr.write(
      `pod sandbox timings (ms): new sandbox=${cold} next command p50=${warm[5]} min=${warm[0]} max=${warm[9]} one-off=${oneOff}\n`,
    );
    expect(warm[5]).toBeLessThan(200);
  }, 300_000);
});
