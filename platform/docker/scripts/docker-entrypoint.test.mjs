import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";

const entrypoint = readFileSync(new URL("./docker-entrypoint.sh", import.meta.url), "utf8");
const removeKindnetLimits = entrypoint.match(/^remove_kindnet_limits\(\) \{\n[\s\S]*?^\}$/m)?.[0];

/**
 * Runs the entrypoint's remove_kindnet_limits against a stand-in cluster: a
 * `kubectl` that answers `get` with the limits and records what is asked, and
 * whether `timeout` runs it. The real `timeout` is missing on macOS.
 */
function run({ limits, failing = "none" }) {
  assert.ok(removeKindnetLimits, "docker-entrypoint.sh has no remove_kindnet_limits");
  const directory = mkdtempSync(path.join(tmpdir(), "docker-entrypoint-"));
  const calls = path.join(directory, "calls");
  writeFileSync(
    path.join(directory, "kubectl"),
    `#!/bin/sh
for argument in "$@"; do
    case "$argument" in get|patch|rollout) verb="$argument"; break ;; esac
done
echo "$verb$TIME_LIMIT" >> "$CALLS"
case " $FAILING " in *" $verb "*) exit 1 ;; esac
[ "$verb" != get ] || printf '%s' "$LIMITS"
`,
    { mode: 0o755 },
  );
  writeFileSync(
    path.join(directory, "timeout"),
    `#!/bin/sh
export TIME_LIMIT=" within $1s"
shift
exec "$@"
`,
    { mode: 0o755 },
  );
  // `set -e` is stricter than the background setup that calls it: a failing
  // command that is not handled would end the script before the last line.
  const result = spawnSync("sh", ["-c", `set -e\n${removeKindnetLimits}\nremove_kindnet_limits /kubeconfig\necho finished`], {
    encoding: "utf8",
    env: {
      PATH: `${directory}:${process.env.PATH}`,
      CALLS: calls,
      LIMITS: limits,
      FAILING: failing,
    },
  });
  return {
    calls: existsSync(calls) ? readFileSync(calls, "utf8").trim().split("\n") : [],
    output: result.stdout,
    status: result.status,
  };
}

const LIMITS = '{"cpu":"100m","memory":"50Mi"}';
const GET = "get within 15s";
const PATCH = "patch within 15s";
const ROLLOUT = "rollout within 65s";

test("removes the network agent's limits and waits for its restart", () => {
  const { calls, output, status } = run({ limits: LIMITS });
  assert.deepEqual(calls, [GET, PATCH, ROLLOUT]);
  assert.equal(output, "finished\n");
  assert.equal(status, 0);
});

test("does not restart a network agent without limits, but waits for a restart an earlier start left behind", () => {
  const { calls, output, status } = run({ limits: "" });
  assert.deepEqual(calls, [GET, ROLLOUT]);
  assert.equal(output, "finished\n");
  assert.equal(status, 0);
});

test("still removes the limits when it cannot read them first", () => {
  const { calls, output, status } = run({ limits: LIMITS, failing: "get" });
  assert.deepEqual(calls, [GET, PATCH, ROLLOUT]);
  assert.equal(output, "finished\n");
  assert.equal(status, 0);
});

for (const [failing, warning] of [
  ["patch", /^WARNING: Could not remove the resource limits/],
  ["get patch", /^WARNING: Could not remove the resource limits/],
  ["rollout", /^WARNING: The KinD network agent is still restarting/],
]) {
  test(`goes on with the start when kubectl ${failing} fails`, () => {
    const { calls, output, status } = run({ limits: LIMITS, failing });
    assert.deepEqual(calls, [GET, PATCH, ROLLOUT]);
    assert.match(output, warning);
    assert.match(output, /\nfinished\n$/);
    assert.equal(status, 0);
  });
}

test("refuses the quickstart with the Docker backend, or a mistyped one, before it does anything", () => {
  // The whole script runs, with nothing but the tools of the check on its PATH.
  const directory = mkdtempSync(path.join(tmpdir(), "docker-entrypoint-"));
  for (const tool of ["kind", "docker", "id", "mkdir", "rm"]) {
    writeFileSync(path.join(directory, tool), `#!/bin/sh\necho "${tool}" >> "$CALLS"\nexit 1\n`, { mode: 0o755 });
  }
  const calls = path.join(directory, "calls");
  for (const [backend, message] of [
    ["docker", /ARCHESTRA_QUICKSTART=true.*ARCHESTRA_ORCHESTRATOR_BACKEND=docker/],
    [" Docker ", /ARCHESTRA_QUICKSTART=true.*ARCHESTRA_ORCHESTRATOR_BACKEND=docker/],
    ["dokcer", /must be kubernetes or docker, got "dokcer"/],
  ]) {
    const { status, stdout } = spawnSync("sh", ["-c", entrypoint], {
      encoding: "utf8",
      env: {
        PATH: `${directory}:/usr/bin:/bin`,
        CALLS: calls,
        ARCHESTRA_QUICKSTART: "true",
        ARCHESTRA_ORCHESTRATOR_BACKEND: backend,
      },
    });
    assert.equal(status, 1);
    assert.match(stdout, message);
  }
  assert.equal(existsSync(calls), false);
});
