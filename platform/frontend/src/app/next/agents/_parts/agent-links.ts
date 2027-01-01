import {
  agentEditHref,
  type AgentSetupStepId,
} from "@/components/agent-pages/agent-page-config";

/** Where the /next agent pages live, and how old links reach them. */

export const AGENTS_HREF = "/next/agents";
export const NEW_AGENT_HREF = "/next/agents/new";

export type AgentTab = "overview" | "runs";

/** An agent's page; `tab` and `run` are kept in the URL. */
export function agentHref(
  id: string,
  options: { tab?: AgentTab; run?: string } = {},
): string {
  const base = `${AGENTS_HREF}/${encodeURIComponent(id)}`;
  const params = new URLSearchParams();
  if (options.tab && options.tab !== "overview") params.set("tab", options.tab);
  if (options.run) params.set("run", options.run);
  const query = params.toString();
  return query ? `${base}?${query}` : base;
}

/**
 * The old editor, for what an agent's own page cannot set yet: its runtime
 * and its channels. `old` keeps the link from landing back on that page.
 */
export function oldAgentEditHref(id: string, step?: AgentSetupStepId): string {
  const href = agentEditHref(id, step);
  return `${href}${href.includes("?") ? "&" : "?"}old=1`;
}

/**
 * `/next/agents/[id]/edit`: the agent's own page. `?step=` named a step of the
 * old editor, so it is dropped; the rest of the query travels along.
 */
export function agentEditRedirectHref(
  id: string,
  searchParams: URLSearchParams,
): string {
  const carried = new URLSearchParams(searchParams.toString());
  carried.delete("step");
  const rest = carried.toString();
  return rest ? `${agentHref(id)}?${rest}` : agentHref(id);
}

/**
 * The list used to open create, edit and view dialogs from `?create=true`,
 * `?edit=<id>`, `?view=<id>` (and `?openTools=true`). Those links still
 * arrive, so they land on the /next pages, keeping the list's other params.
 * Null when the params ask for none of them.
 */
export function legacyListRedirect(
  searchParams: URLSearchParams,
): string | null {
  const carried = new URLSearchParams(searchParams.toString());
  for (const consumed of ["create", "edit", "view", "openTools"]) {
    carried.delete(consumed);
  }
  const withCarried = (href: string, extra?: Record<string, string>) => {
    const params = new URLSearchParams(carried);
    for (const [key, value] of Object.entries(extra ?? {}))
      params.set(key, value);
    const rest = params.toString();
    return rest ? `${href}?${rest}` : href;
  };
  if (searchParams.get("create") === "true") return withCarried(NEW_AGENT_HREF);
  const editId = searchParams.get("edit");
  if (editId) {
    return withCarried(
      agentHref(editId),
      searchParams.get("openTools") === "true"
        ? { openTools: "true" }
        : undefined,
    );
  }
  const viewId = searchParams.get("view");
  if (viewId) return withCarried(agentHref(viewId));
  return null;
}

/**
 * What an old `?section=` on an agent's page means here: `runs` is the Runs
 * tab, `connect` opens the A2A details, and the settings sections all live
 * on Overview now. Null for no section.
 */
export function legacySectionTarget(
  section: string | null,
): { tab: AgentTab; openA2a: boolean } | null {
  if (!section) return null;
  if (section === "runs") return { tab: "runs", openA2a: false };
  if (section === "connect") return { tab: "overview", openA2a: true };
  return { tab: "overview", openA2a: false };
}
