import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { cancel, delegate, wait } from "./runtime.mjs";

async function fakeArchestra(t, replies) {
  const requests = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const rpc = JSON.parse(body);
    requests.push(rpc);
    if (request.headers.authorization !== "Bearer test-token" || request.url !== "/v2/a2a/worker") {
      response.writeHead(401).end();
      return;
    }
    response.end(JSON.stringify({ jsonrpc: "2.0", id: rpc.id, ...replies.shift() }));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  process.env.ARCHESTRA_A2A_URL = `http://127.0.0.1:${server.address().port}/v2/a2a/worker`;
  process.env.ARCHESTRA_A2A_TOKEN = "test-token";
  return requests;
}

const started = id => ({ result: { task: { id, status: { state: "TASK_STATE_SUBMITTED" } } } });
const done = (id, text) => ({
  result: {
    id,
    status: { state: "TASK_STATE_COMPLETED" },
    artifacts: [{ name: "agent-response", parts: [{ text }, { url: "https://example.org/file" }] }],
  },
});

test("resumes a working task and returns the artifact without resubmitting", async t => {
  const id = randomUUID();
  const requests = await fakeArchestra(t, [
    started(id),
    { result: { id, status: { state: "TASK_STATE_WORKING" } } },
    done(id, "42"),
  ]);
  const handle = await delegate({ task: "What is the answer?" });
  const result = await wait(handle);
  assert.deepEqual(result, { ticket: id, state: "COMPLETED", answer: "42", files: ["https://example.org/file"] });
  assert.deepEqual(requests.map(r => r.method), ["SendMessage", "GetTask", "GetTask"]);
  assert.equal(requests[0].params.configuration.returnImmediately, true);
  assert.equal(requests[0].params.message.role, "ROLE_USER");
  assert.match(requests[0].params.message.parts[0].text, /Do not push/);
  assert.deepEqual(requests[1].params, { id, historyLength: 0 });
});

test("checks the assigned branch on GitHub, ignoring links in the worker's reply", async t => {
  const id = randomUUID();
  const answer = "Pushed to https://github.com/other/repo/tree/main";
  const requests = await fakeArchestra(t, [started(id), done(id, answer), done(id, answer)]);
  const dir = await mkdtemp(join(tmpdir(), "archestra-gh-"));
  const previous = process.env.PATH;
  t.after(async () => {
    process.env.PATH = previous;
    await rm(dir, { recursive: true, force: true });
  });
  process.env.PATH = dir;
  const { ticket, branch } = await delegate({ task: "Fix this", mode: "branch", repo: "demo/repo" });
  assert.ok(requests[0].params.message.parts[0].text.includes(branch));
  assert.equal((await wait({ ticket })).github.verified, false);
  const sha = "b".repeat(40);
  await writeFile(join(dir, "gh"), `#!/bin/sh
[ "$*" = "api --hostname github.com repos/demo/repo/git/ref/heads/${branch}" ] || exit 1
echo '{"ref":"refs/heads/${branch}","object":{"type":"commit","sha":"${sha}"}}'
`, { mode: 0o700 });
  assert.deepEqual((await wait({ ticket })).github, {
    verified: true, branch, sha, url: `https://github.com/demo/repo/tree/${branch}`,
  });
});

test("surfaces errors and approval requests without approving or repeating work", async t => {
  const ticket = randomUUID();
  const requests = await fakeArchestra(t, [
    { error: { code: -32001, message: "Task not found" } },
    { result: { id: ticket, status: { state: "TASK_STATE_FAILED", message: { parts: [{ text: "Missing model" }] } } } },
    { result: { id: ticket, status: { state: "TASK_STATE_INPUT_REQUIRED" }, metadata: { approvalRequests: [{ toolName: "review" }] } } },
  ]);
  await assert.rejects(wait({ ticket }), /Task not found/);
  assert.equal((await wait({ ticket })).reason, "Missing model");
  assert.deepEqual((await wait({ ticket })).approvals, ["review"]);
  assert.deepEqual(requests.map(r => r.method), ["GetTask", "GetTask", "GetTask"]);
});

test("rejects missing or unsafe branch destinations before starting a run", async () => {
  for (const repo of [undefined, "a/..", "a/b/c", "owner/repo;cmd", "https://github.com/a/b"]) {
    await assert.rejects(delegate({ task: "Fix it", mode: "branch", repo }), /OWNER\/REPO/);
  }
});

test("continues a completed context and cancels only the new task", async t => {
  const id = randomUUID();
  const contextId = randomUUID();
  const requests = await fakeArchestra(t, [
    started(id),
    { result: { id, status: { state: "TASK_STATE_CANCELED" } } },
  ]);
  const handle = await delegate({ task: "Check again", contextId, instructions: "Cite paths" });
  await cancel(handle);
  const message = requests[0].params.message;
  assert.equal(message.contextId, contextId);
  assert.equal(message.taskId, undefined);
  assert.match(message.parts[0].text, /Cite paths/);
  assert.equal(requests[1].method, "CancelTask");
  assert.deepEqual(requests[1].params, { id });
});

test("CLI saves the target and policy independently, keeps tokens out of prompts and rejects target changes", async t => {
  const home = await mkdtemp(join(tmpdir(), "archestra-home-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const env = { HOME: home, ARCHESTRA_A2A_TOKEN: "secret-token", CLAUDE_CONFIG_DIR: home };
  const script = fileURLToPath(new URL("./client.mjs", import.meta.url));
  const run = (...args) => execFileSync(process.execPath, [script, ...args], {
    env, encoding: "utf8", stdio: "pipe", input: JSON.stringify({ url: "https://wrong.example" }),
  });
  const id = randomUUID();
  run("configure", "--agent", "https://example.org/agents/" + id);
  run("configure", "--prompt", "Delegate only reviews");
  assert.deepEqual(JSON.parse(run("settings")), {
    agents: [{ name: "default", url: "https://example.org/v2/a2a/" + id }], prompt: "Delegate only reviews",
  });
  assert.match(run("instructions"), /Delegate only reviews/);
  assert.doesNotMatch(run("instructions"), /secret-token/);
  assert.throws(() => run("wait"), /agent changed/);
  assert.throws(() => run("configure", "--agent", "http://example.org/agents/" + id), /HTTPS/);

  const setOptions = options => writeFile(join(home, "settings.json"), JSON.stringify({
    pluginConfigs: { "archestra@archestra-ai": { options } },
  }));
  const first = "https://example.org/agents/" + id;
  const second = "https://example.org/v2/a2a/" + randomUUID();
  const agents = "Code=" + first + ", review=" + second;
  await setOptions({ agents });
  const settings = JSON.parse(run("settings"));
  assert.equal(settings.agents[1].url, second);
  assert.equal(settings.agents[0].name, "code");
  assert.match(settings.prompt, /Choose the agent/);
  await setOptions({ agents, prompt: "Use review for docs" });
  assert.match(run("instructions"), /Use review for docs/);
  assert.match(run("instructions"), /code, review/);
  await setOptions({ agents: agents + ", CODE=" + second });
  assert.throws(() => run("settings"), /unique agent names/);
  await setOptions({ agents: agents.replace("https:\/\/example.org", "https://different.example") });
  assert.throws(() => run("settings"), /same Archestra instance/);
});
