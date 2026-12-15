import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { delegate, wait } from "./runtime.mjs";

function runtime(...states) {
  const id = randomUUID();
  const run_id = randomUUID();
  const calls = [];
  const mcp = async (action, args) => {
    calls.push({ action, args });
    if (action === "start_agent_run") return { run: { run_id, agent_id: id, state: "submitted" } };
    assert.equal(action, "get_agent_run");
    assert.deepEqual(args, { run_id });
    const state = states.shift();
    if (state instanceof Error) throw state;
    return { run: { run_id, agent_id: id, state, status_reason: "Check runtime" }, output: "42" };
  };
  return { target: { id, mcp }, calls, ticket: run_id };
}

test("polls a working run without resubmitting", async () => {
  const { target, calls } = runtime("working", "completed");
  const { ticket } = await delegate({ ...target, task: "What is the answer?" });
  const result = await wait({ ...target, ticket });
  assert.equal(result.answer, "42");
  assert.equal(result.state, "COMPLETED");
  assert.deepEqual(calls.map(c => c.action), ["start_agent_run", "get_agent_run", "get_agent_run"]);
  assert.match(calls[0].args.message, /Do not push/);
});

test("checks the assigned branch on GitHub independently of the worker's reply", async t => {
  const { target, calls } = runtime("completed", "completed");
  const dir = await mkdtemp(join(tmpdir(), "archestra-gh-"));
  const previous = process.env.PATH;
  t.after(async () => {
    process.env.PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  const { ticket, branch } = await delegate({ ...target, task: "Fix this", mode: "branch", repo: "demo/repo" });
  assert.ok(calls[0].args.message.includes(branch));
  assert.equal((await wait({ ...target, ticket })).github.verified, false);
  const sha = "b".repeat(40);
  await writeFile(join(dir, "gh"), `#!/bin/sh
[ "$*" = "api --hostname github.com repos/demo/repo/git/ref/heads/${branch}" ] || exit 1
echo '{"ref":"refs/heads/${branch}","object":{"type":"commit","sha":"${sha}"}}'
`, { mode: 0o700 });
  assert.deepEqual((await wait({ ...target, ticket })).github, {
    verified: true, branch, sha, url: `https://github.com/demo/repo/tree/${branch}`,
  });
});

test("reports failures and input requests without approving or repeating work", async () => {
  const { target, ticket, calls } = runtime(new Error("Run not found"), "failed", "input-required");
  await assert.rejects(wait({ ...target, ticket }), /Run not found/);
  assert.equal((await wait({ ...target, ticket })).reason, "Check runtime");
  assert.equal((await wait({ ...target, ticket })).state, "INPUT_REQUIRED");
  assert.equal(calls.length, 3);
});

test("rejects unsafe branch destinations and incomplete resume tickets before calling the gateway", async () => {
  const { target, ticket, calls } = runtime();
  for (const repo of [undefined, "a/..", "a/b/c", "owner/repo;cmd", "https://github.com/a/b"]) {
    await assert.rejects(delegate({ ...target, task: "Fix it", mode: "branch", repo }), /OWNER\/REPO/);
  }
  await assert.rejects(wait({ ...target, ticket: ticket + ":demo/repo" }), /complete ticket/);
  assert.deepEqual(calls, []);
});

test("requires gateway settings and selected agent IDs, and keeps gateway details out of instructions", async t => {
  const home = await mkdtemp(join(tmpdir(), "archestra-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, CLAUDE_CONFIG_DIR: home };
  const script = fileURLToPath(new URL("./client.mjs", import.meta.url));
  const run = command => execFileSync(process.execPath, [script, command], { env, encoding: "utf8", stdio: "pipe" });
  const setOptions = options => writeFile(join(home, "settings.json"), JSON.stringify({
    pluginConfigs: { "experimental-archestra-handoff@archestra-cli": { options } },
  }));
  const gateway = "https://example.org/v1/mcp/test";
  const id = randomUUID();
  const agents = "review=" + id;
  await setOptions({ agents: "review=https://example.org/agents/" + id });
  assert.equal(run("instructions"), "");
  assert.throws(() => run("settings"), /plugin configure experimental-archestra-handoff/);
  await setOptions({ gateway, agents: "review=https://example.org/agents/" + id });
  assert.throws(() => run("settings"), /name=UUID/);
  await setOptions({ gateway, agents });
  assert.match(JSON.parse(run("settings")).prompt, /Choose the agent/);
  await setOptions({ gateway, agents, prompt: "Delegate only reviews" });
  assert.match(run("instructions"), /Delegate only reviews/);
  assert.doesNotMatch(run("instructions"), /example.org/);
  await setOptions({ gateway, agents: agents + ", REVIEW=" + randomUUID() });
  assert.throws(() => run("settings"), /unique agents/);
  await setOptions({ gateway, agents: agents + ", code=" + id });
  assert.throws(() => run("settings"), /unique agents/);
});
