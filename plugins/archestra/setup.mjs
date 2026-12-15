import { execFileSync } from "node:child_process";
import { createInterface } from "node:readline";
import { parseArgs, stripVTControlCharacters } from "node:util";
import { alias, gateway, gatewayUrl, uuid } from "./gateway.mjs";

function configure(options) {
  return execFileSync("claude", ["plugin", "configure", "archestra@archestra-ai", options ? "--values-stdin" : "--json"], {
    input: JSON.stringify(options), encoding: "utf8", stdio: ["pipe", "pipe", "inherit"],
  });
}

function label(text) {
  return stripVTControlCharacters(String(text || "")).replace(/[\p{C}\p{Z}]+/gu, " ").trim().slice(0, 90);
}

async function main() {
  const { values } = parseArgs({ options: { gateway: { type: "string" }, name: { type: "string" } } });
  const { inputs, schema } = JSON.parse(configure());
  if (!schema.gateway) throw new Error("Install the latest plugin from this checkout before setup.");
  const terminal = createInterface({ input: process.stdin, output: process.stdout });
  const lines = terminal[Symbol.asyncIterator]();
  async function ask(question) {
    process.stdout.write(question + " ");
    const line = await lines.next();
    if (line.done) throw new Error("Setup canceled. No changes saved.");
    return line.value.trim();
  }
  try {
    const url = gatewayUrl(values.gateway || inputs.gateway || await ask("MCP Gateway URL:"));
    console.log("Gateway " + url);
    console.log("Use a gateway without subagent load balancing to pin the selected agents.");
    const list = await gateway(url)("list_agents", { limit: 100, ...(values.name && { name: values.name }) });
    if (list.total > list.agents.length) console.log("Showing the first 100 matches. Use --name to narrow the search.");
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
    console.log("Routing prompt: " + (inputs.prompt || schema.prompt.default));
    const prompt = await ask("New routing prompt (Enter to keep, /default to reset):");
    const options = { gateway: url, agents: agentsValue };
    if (prompt) options.prompt = prompt === "/default" ? schema.prompt.default : prompt;
    configure(options);
    console.log("Saved. Start Claude Code in this shell and try /archestra:delegate @" + selected.values().next().value + " Reply OK");
  } finally {
    terminal.close();
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
