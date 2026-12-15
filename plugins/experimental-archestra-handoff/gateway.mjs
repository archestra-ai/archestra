import { accessToken } from "./auth.mjs";
import { randomUUID } from "node:crypto";

export const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const alias = /^[a-z][a-z0-9_-]{0,39}$/i;

const handoffTools = ["list_agents", "start_agent_run", "get_agent_run", "steer_agent_run", "cancel_agent_run"];

export class MissingTools extends Error {
  constructor(url, missing) {
    const slug = new URL(url).pathname.split("/").at(-1);
    super(`Gateway "${slug}" is missing ${missing.join(", ")}.\n` +
      `In Archestra, open MCP Gateways → ${slug} → Settings → Tools & Knowledge. Enable the missing tools and save.`);
  }
}

export function gatewayUrl(value) {
  const url = new URL(value);
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if (!(url.protocol === "https:" || (local && url.protocol === "http:")) ||
      url.username || url.password || url.search || url.hash ||
      !/\/v1\/mcp\/[a-z0-9_-]+\/?$/i.test(url.pathname)) {
    throw new Error("Use the HTTPS /v1/mcp/<gateway> URL from the gateway's Connect tab.");
  }
  return url.href.replace(/\/$/, "");
}

// Archestra's stateless HTTP transport. Each helper invocation can reconnect
// independently, including a cancellation while another process polls.
export function gateway(value, options) {
  const url = gatewayUrl(value);
  let token;
  const version = "2026-07-28";
  async function rpc(method, params) {
    token ??= await accessToken(url, options);
    const id = randomUUID();
    const response = await fetch(url, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
      headers: {
        Authorization: "Bearer " + token,
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
        "Mcp-Protocol-Version": version,
        "Mcp-Method": method,
        ...(params.name && { "Mcp-Name": params.name }),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params: { ...params, _meta: {
        "io.modelcontextprotocol/protocolVersion": version,
        "io.modelcontextprotocol/clientCapabilities": {},
      } } }),
    });
    if (response.status === 401) throw new Error("Sign in again with archestra plugin configure experimental-archestra-handoff.");
    if (!response.ok) throw new Error("Archestra Gateway returned HTTP " + response.status);
    const reply = await response.json();
    if (reply.error) throw new Error("Gateway error: " + reply.error.message);
    if (reply.id !== id || !reply.result) throw new Error("Unexpected gateway response.");
    return reply.result;
  }

  let tools;
  async function listTools() {
    return new Set((await rpc("tools/list", {})).tools.map(tool => tool.name));
  }
  async function call(action, args) {
    // Pick the dispatch path before sending any work. Never retry a launch.
    tools ??= await listTools();
    const name = "archestra__" + action;
    const wrapper = "archestra__run_tool";
    if (!tools.has(name) && !tools.has(wrapper)) throw new MissingTools(url, [action]);
    const result = await rpc("tools/call", tools.has(name)
      ? { name, arguments: args }
      : { name: wrapper, arguments: { tool_name: name, tool_args: args } });
    const text = result.content?.find(item => item.type === "text")?.text;
    const error = result._meta?.archestraError ?? result.structuredContent?.archestraError;
    if (error?.code === "tool_not_assigned" ||
        (result.isError && text?.includes(`Tool "${name}" is not available through`))) {
      throw new MissingTools(url, [action]);
    }
    if (result.isError || error) {
      throw new Error(action + " failed: " + (text || "request refused"));
    }
    if (result.structuredContent) return result.structuredContent;
    try {
      return JSON.parse(text);
    } catch {
      throw new Error("No structured result from " + action + ". Check the run before retrying.");
    }
  }

  // Only setup checks the whole set. Never probe a write tool by running it.
  call.checkHandoffTools = async () => {
    tools = await listTools();
    const available = new Set(tools);
    if (tools.has("archestra__run_tool") && handoffTools.some(key => !tools.has("archestra__" + key))) {
      // A wrapper alone cannot tell us which tools it can dispatch.
      if (!tools.has("archestra__search_tools")) return;
      const result = await call("search_tools", { mode: "regex", query: "^archestra__(" + handoffTools.join("|") + ")$" });
      for (const tool of result.tools) if (tool.available !== false) available.add(tool.toolName);
    }
    const missing = handoffTools.filter(key => !available.has("archestra__" + key));
    if (missing.length) throw new MissingTools(url, missing);
  };
  return call;
}
