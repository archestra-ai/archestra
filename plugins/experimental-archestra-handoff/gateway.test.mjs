import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { gatewayUrl } from "./gateway.mjs";

async function fixture(t, respond, wrapped = false) {
  const home = await mkdtemp(join(tmpdir(), "gateway-test-"));
  const calls = [];
  const server = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { method, id, params } = JSON.parse(body);
    if (req.headers.authorization !== "Bearer test-token" || req.url !== "/v1/mcp/test" ||
        req.headers["mcp-method"] !== method || req.headers["mcp-name"] !== params.name) {
      res.writeHead(400).end();
      return;
    }
    const send = result => res.end(JSON.stringify({ jsonrpc: "2.0", id, result }));
    if (method === "tools/list") {
      const tools = Array.isArray(wrapped) ? wrapped : wrapped ? ["run_tool"] : ["list_agents", "start_agent_run", "get_agent_run", "steer_agent_run", "cancel_agent_run"];
      return send({ tools: tools.map(name => ({ name: "archestra__" + name })) });
    }
    const wrap = params.name === "archestra__run_tool";
    const name = wrap ? params.arguments.tool_name : params.name;
    const args = wrap ? params.arguments.tool_args : params.arguments;
    calls.push([name, args]);
    const result = respond(name, args);
    if (result?.isError) return send(result);
    if (!result) return send({ isError: true, content: [{ type: "text", text: "Request refused" }] });
    send({ structuredContent: result, content: [] });
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(home, { recursive: true, force: true });
  });
  const url = `http://127.0.0.1:${server.address().port}/v1/mcp/test`;
  const settings = join(home, "settings.json");
  const oauth = join(home, ".archestra", "claude-code", "oauth");
  await mkdir(oauth, { mode: 0o700, recursive: true });
  const hash = createHash("sha256").update(url).digest("base64url");
  await writeFile(join(oauth, hash + ".json"), JSON.stringify({
    resource: url, access: "test-token", expires: Date.now() + 600000,
  }), { mode: 0o600 });
  const env = { HOME: home, CLAUDE_CONFIG_DIR: home, PATH: home + ":" + process.env.PATH };
  // Execute the real setup and helper processes. Only Claude's profile writer is substituted.
  await writeFile(join(home, "claude"), `#!/bin/sh
[ "$1 $2 $3" = "plugin configure experimental-archestra-handoff@archestra-cli" ] || exit 1
case "$4" in
  --json) echo '{"schema":{"gateway":{},"prompt":{"default":"English default"}},"inputs":{}}' ;;
  --values-stdin) printf '{"pluginConfigs":{"experimental-archestra-handoff@archestra-cli":{"options":%s}}}' "$(cat)" > "$HOME/settings.json" ;;
  *) exit 1 ;;
esac
`, { mode: 0o700 });
  function run(script, args, input) {
    const path = fileURLToPath(new URL(script, import.meta.url));
    return new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [path, ...args], { env, timeout: 10000 });
      let stdout = "", stderr = "";
      child.stdout.on("data", chunk => { stdout += chunk; });
      child.stderr.on("data", chunk => { stderr += chunk; });
      child.on("error", reject);
      child.on("close", code => code === 0 ? resolve(stdout) : reject(new Error(stderr)));
      child.stdin.end(input);
    });
  }
  const setup = (input, ...args) => run("./setup.mjs", ["--gateway", url, ...args], input);
  const client = async (command, args) => JSON.parse(await run("./client.mjs", [command], JSON.stringify(args)));
  return { url, settings, calls, setup, client };
}

const reviewer = { name: "Code Reviewer", id: randomUUID(), executionMode: "runtime", resolvedLlmModelName: "Test model" };
const other = { name: "Code Reviewer", id: randomUUID(), executionMode: "runtime" };
const agents = [reviewer, { name: "Local helper", id: randomUUID(), executionMode: "foreground" }, other];

test("setup lists only missing tools and rechecks the gateway on Enter without starting work", async t => {
  const available = ["list_agents", "start_agent_run", "get_agent_run", "steer_agent_run", "cancel_agent_run"];
  let checks = 0;
  const { setup, calls, settings } = await fixture(t, (name, args) => {
    if (name === "archestra__search_tools") {
      assert.equal(args.mode, "regex");
      const tools = available.slice(0, ++checks < 3 ? 3 : 5).map(key => ({ toolName: "archestra__" + key, available: true }));
      assert.ok(tools.every(tool => new RegExp(args.query).test(tool.toolName)));
      return { tools };
    }
    if (name === "archestra__list_agents") return { agents };
  }, ["search_tools", "run_tool"]);
  await assert.rejects(setup("q\n"), error => {
    assert.match(error.message, /Gateway "test" is missing steer_agent_run, cancel_agent_run/);
    assert.match(error.message, /Settings → Tools & Knowledge/);
    assert.doesNotMatch(error.message, /list_agents|test-token/);
    return true;
  });
  await assert.rejects(readFile(settings), { code: "ENOENT" });
  assert.match(await setup("\n1\n\n"), /Saved/);
  assert.deepEqual(calls.map(([name]) => name), [...Array(3).fill("archestra__search_tools"), "archestra__list_agents"]);
});

test("setup handles direct and wrapped tool refusals without printing instructions for a model", async t => {
  for (const tools of [[], ["run_tool"]]) {
    const { setup, calls } = await fixture(t, () => ({
      isError: true, _meta: { archestraError: { code: "tool_not_assigned" } },
      content: [{ type: "text", text: "Tools listed for other agents are not yours to call." }],
    }), tools);
    await assert.rejects(setup("q\n"), error => {
      assert.match(error.message, /missing list_agents/);
      assert.doesNotMatch(error.message, /Tools listed for other agents/);
      return true;
    });
    assert.equal(calls.length, tools.length);
  }
});

test("picker filters runtime agents, saves chosen order and aliases, and rejects a removed target", async t => {
  const { url, setup, client, calls, settings } = await fixture(t, () => ({ agents, total: 101 }), true);
  const output = await setup("\n2=code,1=review\nUse review for reviews\n", "--name", "Code");
  assert.doesNotMatch(output, /Local helper|test-token/);
  assert.match(output, /Test model/);
  assert.match(output, /@code-reviewer-2/);
  assert.match(output, /name filter/);
  assert.deepEqual(calls, [["archestra__list_agents", { limit: 100, name: "Code" }]]);
  assert.doesNotMatch(await readFile(settings, "utf8"), /test-token/);
  assert.deepEqual(await client("settings"), {
    agents: [{ name: "code", id: other.id, url }, { name: "review", id: reviewer.id, url }],
    prompt: "Use review for reviews",
  });
  await setup("\n1\n\n");
  await assert.rejects(client("start", { id: other.id, url, task: "unexpected" }), /agent changed/);
  await assert.rejects(client("start", { id: reviewer.id, url: url + "-other", task: "unexpected" }), /agent changed/);
  assert.equal(calls.length, 2);
});

test("invalid selection, canceled setup and a gateway refusal leave the profile untouched", async t => {
  let refused = false;
  const { setup, settings } = await fixture(t, () => refused ? null : { agents });
  await writeFile(settings, "original");
  for (const input of ["3\n", "1=local\n", "1,1\n", "1=x,2=X\n", "1\n"]) await assert.rejects(setup(input));
  refused = true;
  await assert.rejects(setup("1\n\n"), /Request refused/);
  assert.equal(await readFile(settings, "utf8"), "original");
  for (const url of ["http://example.com/v1/mcp/g", "https://token@example.com/v1/mcp/g", "https://example.com/v1/mcp/g?token=secret", "https://example.com/agents/id"]) {
    assert.throws(() => gatewayUrl(url));
  }
});

test("launch, live steering, completion, continuation and stop share the selected agent and run", async t => {
  const run = { run_id: randomUUID(), agent_id: reviewer.id, state: "working" };
  const run_url = "https://example.com/chat/runs/" + run.run_id;
  let status = "steered";
  const { setup, client, calls, url } = await fixture(t, action => {
    switch (action) {
      case "archestra__list_agents": return { agents };
      case "archestra__start_agent_run": return { run };
      case "archestra__steer_agent_run": return { run_id: run.run_id, status };
      case "archestra__get_agent_run": return { run: { ...run, state: "completed" }, output: "verified", run_url };
      case "archestra__cancel_agent_run": return { run: { ...run, state: "canceled" } };
    }
  });
  await setup("1\n\n");
  const target = { id: reviewer.id, url };
  const { ticket } = await client("start", { ...target, task: "Review" });
  assert.equal(calls[1][1].agent_id, reviewer.id);
  assert.equal(ticket, run.run_id);
  assert.equal((await client("steer", { ...target, ticket, task: "Check docs" })).status, "steered");
  assert.deepEqual(calls[2][1], { run_id: ticket, message: "Check docs" });
  const result = await client("wait", { ...target, ticket });
  assert.equal(result.answer, "verified");
  assert.equal(result.runUrl, run_url);
  status = "continued";
  assert.equal((await client("steer", { ...target, ticket: result.ticket, task: "More" })).status, "continued");
  assert.equal((await client("cancel", { ...target, ticket })).state, "CANCELED");
  assert.deepEqual(calls.slice(2).map(([name, args]) => [name, args.run_id]), [
    ["archestra__steer_agent_run", ticket], ["archestra__get_agent_run", ticket],
    ["archestra__steer_agent_run", ticket], ["archestra__cancel_agent_run", ticket],
  ]);
});

test("a gateway substitution triggers cancellation and never retries the launch", async t => {
  const run = { run_id: randomUUID(), agent_id: other.id, state: "working" };
  const { setup, client, calls, url } = await fixture(t, name => {
    if (name === "archestra__list_agents") return { agents };
    return { run: { ...run, state: name.endsWith("cancel_agent_run") ? "canceled" : "working" } };
  }, true);
  await setup("1\n\n");
  await assert.rejects(client("start", { url, id: reviewer.id, task: "Review" }), /Canceled.*load balancing/);
  assert.deepEqual(calls.map(([name]) => name), [
    "archestra__list_agents", "archestra__start_agent_run", "archestra__cancel_agent_run",
  ]);
});
