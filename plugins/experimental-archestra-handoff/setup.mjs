import { execFileSync, spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { alias, gateway, gatewayUrl, MissingTools, uuid } from "./gateway.mjs";

const plugin = "experimental-archestra-handoff";
const pluginId = plugin + "@archestra-cli";

function pluginCommand(...args) {
  // Claude's human-readable success message suggests a second configuration
  // flow. This wizard collects and saves the same settings below.
  const result = spawnSync("claude", ["plugin", ...args, "--json"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  if (result.error?.code === "ENOENT") throw new Error("Install Claude Code and make sure claude is on your PATH.");
  if (result.error) throw result.error;
  let report;
  try { report = JSON.parse(result.stdout); } catch { /* Older clients may only print a diagnostic. */ }
  if (result.status !== 0 || report?.outcome !== "ok") {
    throw new Error(report?.message || result.stderr.trim() || "Claude Code could not confirm installation. Update Claude Code and try again.");
  }
  return report;
}

function install() {
  const root = fileURLToPath(new URL("../../", import.meta.url));
  const { installedVersion, availableVersion } = pluginCommand("install", plugin, "--marketplace", root);
  // Reinstalling a local marketplace can succeed while retaining the old version.
  if (installedVersion && availableVersion && installedVersion !== availableVersion) {
    pluginCommand("update", pluginId, "--scope", "user");
  }
}

function configure(options) {
  return execFileSync("claude", ["plugin", "configure", pluginId, options ? "--values-stdin" : "--json"], {
    input: JSON.stringify(options), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  });
}

function label(text) {
  return stripVTControlCharacters(String(text || "")).replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 90);
}

async function chooseGateway(ask, previous, origin) {
  const known = new Map();
  if (previous) known.set(gatewayUrl(previous), "Current");
  // Only user-level HTTP endpoints. Do not read project entries or credentials.
  const path = process.env.CLAUDE_CONFIG_DIR
    ? join(process.env.CLAUDE_CONFIG_DIR, ".claude.json") : join(homedir(), ".claude.json");
  try {
    const config = JSON.parse(await readFile(path, "utf8"));
    for (const [name, server] of Object.entries(config.mcpServers || {})) {
      if (!server?.url) continue;
      try {
        const url = gatewayUrl(server.url);
        if (!known.has(url) && (!origin || new URL(url).origin === origin)) known.set(url, label(name));
      } catch { /* Other MCP servers are unrelated. */ }
    }
  } catch (error) {
    if (error.code !== "ENOENT") console.warn("Could not list Claude Code gateways. Paste a gateway URL.");
  }
  if (origin) console.log("Archestra deployment: " + origin);
  const urls = [...known.keys()];
  for (const [i, url] of urls.entries()) console.log((i + 1) + ". " + known.get(url) + "  " + url);
  const choice = await ask(urls.length
    ? "Gateway number or URL (Enter for 1, sign-in to reconnect to 1):"
    : "Paste the URL from MCP Gateways → Connect:");
  const force = choice === "sign-in";
  const value = !choice || force ? urls[0] : /^\d+$/.test(choice) ? urls[Number(choice) - 1] : choice;
  if (!value) throw new Error("Choose a listed number or paste your gateway URL.");
  return { url: gatewayUrl(value), force };
}

async function main() {
  if (Number(process.versions.node.split(".")[0]) < 20) throw new Error("Install Node.js 20 or newer.");
  const { values } = parseArgs({ options: {
    install: { type: "boolean" }, origin: { type: "string" },
    gateway: { type: "string" }, name: { type: "string" },
  } });
  if (values.install) install();
  const { inputs, schema } = JSON.parse(configure());
  if (!schema.gateway) throw new Error("Run archestra plugin install experimental-archestra-handoff first.");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const lines = terminal[Symbol.asyncIterator]();
  async function ask(question) {
    process.stdout.write(question + " ");
    const line = await lines.next();
    if (line.done) throw new Error("Setup canceled. No changes saved.");
    return line.value.trim();
  }
  try {
    let { url, force } = values.gateway ? { url: gatewayUrl(values.gateway) }
      : await chooseGateway(ask, inputs.gateway, values.origin);
    let call = gateway(url, { interactive: true, force });
    let list;
    for (;;) {
      try {
        await call.checkHandoffTools();
        list = await call("list_agents", { limit: 100, ...(values.name && { name: values.name }) });
        break;
      } catch (error) {
        if (!(error instanceof MissingTools)) throw error;
        console.error(error.message);
        const next = await ask("Press Enter to retry, paste another gateway URL, or type q to quit:");
        if (next === "q") throw new Error("Setup canceled. No changes saved.");
        if (next) {
          url = gatewayUrl(next);
          call = gateway(url, { interactive: true });
        }
      }
    }
    if (list.total > list.agents.length) {
      const name = await ask("Showing up to 100 matches. Enter a name filter or press Enter to continue:");
      if (name) list = await call("list_agents", { limit: 100, name });
    }
    const agents = list.agents.filter(a => a.executionMode === "runtime" && uuid.test(a.id));
    if (!agents.length) throw new Error("No matching runtime agents available. Check access or the name filter.");

    const selected = new Map();
    if (inputs.gateway === url) {
      for (const entry of (inputs.agents || "").split(",")) {
        const [name, id] = entry.trim().split("=");
        if (uuid.test(id)) selected.set(id, name);
      }
    }
    const names = new Set(selected.values());
    for (const [i, agent] of agents.entries()) {
      const base = label(agent.name).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 32);
      const stem = /^[a-z]/.test(base) && base !== "local" ? base : "agent";
      let name = stem;
      for (let n = 2; names.has(name); n++) name = stem + "-" + n;
      agent.alias = selected.get(agent.id) || name;
      names.add(agent.alias);
      console.log(`[${selected.has(agent.id) ? "x" : " "}] ${i + 1}. @${agent.alias}  ${label(agent.name)}  ${label(agent.resolvedLlmModelName)}  ${agent.id}`);
    }
    if (selected.size) console.log("Current selection: " + [...selected.values()].join(", "));
    const choice = await ask("Select by number (e.g. 2=review,1=code). First is default. +2 to add, Enter to keep:");
    if (choice) {
      if (!choice.startsWith("+")) selected.clear();
      for (const item of choice.replace(/^\+/, "").split(",")) {
        const match = /^(\d+)(?:=(.+))?$/.exec(item.trim());
        const agent = match && agents[Number(match[1]) - 1];
        if (!agent) throw new Error("Unknown agent number.");
        const name = (match[2] || agent.alias).toLowerCase();
        if (!alias.test(name) || name === "local" || selected.has(agent.id) || [...selected.values()].includes(name)) {
          throw new Error("Choose unique agents and short aliases starting with a letter. LOCAL is reserved.");
        }
        selected.set(agent.id, name);
      }
    }
    if (!selected.size) throw new Error("Select at least one agent. No changes saved.");
    const agentsValue = [...selected].map(([id, name]) => name + "=" + id).join(",");
    console.log("Selected: " + [...selected.values()].map(name => "@" + name).join(", "));
    console.log("You can refer to remaining 5-hour and 7-day Claude limits. Missing usage is marked unknown.");
    console.log("Routing prompt: " + (inputs.prompt || schema.prompt.default));
    const prompt = await ask("New routing prompt (Enter to keep, /default to reset):");
    const options = { gateway: url, agents: agentsValue };
    if (prompt) options.prompt = prompt === "/default" ? schema.prompt.default : prompt;
    configure(options);
    console.log("Saved. Start a new Claude Code session and try /experimental-archestra-handoff:delegate @" + selected.values().next().value + " Reply OK");
  } finally {
    terminal.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
