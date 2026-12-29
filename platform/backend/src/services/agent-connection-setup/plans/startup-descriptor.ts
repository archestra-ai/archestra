import { buildStartupGuardContext } from "../guard/startup-guard";
import { describeMarketplaceContents } from "../steps/marketplace-copy";
import type { SetupScriptContext, SetupScriptSkillsSection } from "../types";

/**
 * What every app's plan shares: the parts of the launch check's descriptor
 * (`desktop/src/startup_check/descriptor.rs`) that do not depend on the
 * app, and the ids of its plugin steps.
 */

/** A resource the launch check looks at before the app starts. */
export interface StartupResource {
  part: "tools" | "proxy" | "skills" | "plugins";
  label: string;
  failName: string;
  query: "mcp" | "llm" | null;
  ref: string | null;
}

/** The launch check's resources and the origin it asks, with today's labels and order. */
export function startupResources(
  ctx: SetupScriptContext,
  baseUrl: string,
): { origin: string; resources: StartupResource[] } {
  const guard = buildStartupGuardContext(ctx);
  const resources: StartupResource[] = [];
  if (guard.proxy) {
    resources.push({
      part: "proxy",
      label: `LLM proxy (${guard.proxy.providerLabel})`,
      failName: `LLM proxy (${guard.proxy.ref ?? guard.proxy.providerLabel})`,
      query: guard.proxy.ref ? "llm" : null,
      ref: guard.proxy.ref,
    });
  }
  if (guard.mcp) {
    const label = ctx.skills?.connectionPlugin
      ? "Connection plugin"
      : "MCP gateway";
    resources.push({
      part: "tools",
      label: `${label} (${guard.mcp.serverName})`,
      failName: `${label} (${guard.mcp.ref ?? guard.mcp.serverName})`,
      query: guard.mcp.ref ? "mcp" : null,
      ref: guard.mcp.ref,
    });
  }
  if (ctx.skills && !(ctx.mcp && ctx.skills.connectionPlugin)) {
    const label = `${describeMarketplaceContents(ctx.skills).label} (${ctx.skills.marketplaceName})`;
    resources.push({
      part: skillsPart(ctx.skills),
      label,
      failName: label,
      query: null,
      ref: null,
    });
  }
  return {
    origin: guard.healthUrl
      ? new URL(guard.healthUrl).origin
      : new URL(baseUrl).origin,
    resources,
  };
}

/** A marketplace with only plugins belongs to the plugins part. */
export function skillsPart(
  skills: SetupScriptSkillsSection,
): "skills" | "plugins" {
  return describeMarketplaceContents(skills).hasSkills ? "skills" : "plugins";
}

/** `<app>.plugin.<slug>`, unique in the plan and valid as a step id. */
export function pluginStepId(params: {
  appId: "claude-code" | "codex" | "antigravity";
  pluginName: string;
  used: Set<string>;
}): string {
  const { appId, pluginName, used } = params;
  const slug =
    pluginName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 96) || "plugin";
  let id = `${appId}.plugin.${slug}`;
  for (let n = 2; used.has(id); n++) id = `${appId}.plugin.${slug}-${n}`;
  used.add(id);
  return id;
}
