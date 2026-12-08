"use client";

import { DEFAULT_RESOURCE_ACCESS_RELATIONS } from "@archestra/shared";
import Link from "@/components/link";
import {
  RESOURCE_ACCESS_PARAM,
  serializeAccess,
} from "@/components/resource-access-params";
import { SidebarMenuAction } from "@/components/ui/sidebar";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  attentionKindCounts,
  type McpServerIssueKind,
} from "@/lib/mcp/mcp-server-issues";
import { useMcpDeploymentStatuses } from "@/lib/mcp/mcp-server.query";
import { useMcpServerIssues } from "@/lib/mcp/use-mcp-server-issues";
import { useShellReady } from "@/lib/shell-deferral";

/**
 * Sidebar count of MCP servers the viewer must act on (failed to start, not
 * running, needs re-authentication), so problems are visible from any page. Reads the same cached registry queries the
 * registry page uses; renders nothing while the fleet is clean.
 *
 * The count links to the rows it is counting (see `attentionListHref`). The
 * registry's default Action required ordering also puts them first instead of
 * hiding them behind pagination. It renders as a `SidebarMenuAction` — a
 * sibling of the nav item's own link, not a child of it — because an anchor
 * may not contain another anchor.
 *
 * It reads the same live deployment feed the registry page does. Runtime
 * faults (a crash-looping pod, an image that will not pull) exist only for a
 * caller holding those statuses, so a badge without them said "0" one click
 * away from a list saying "Action required (3)". The subscription is already
 * open app-wide from `<McpDeploymentStatusFeed />`, so this costs nothing.
 *
 * A bare number does not say what it counts, so hovering or focusing it opens
 * a tooltip with the total and a per-kind breakdown from the same issues.
 */
export function McpRegistryAttentionBadge() {
  const { statuses } = useMcpDeploymentStatuses();
  // The badge's reads wait for the page's first data (see useShellReady).
  const shellReady = useShellReady();
  const { issuesByCatalog, facetCounts } = useMcpServerIssues(statuses, {
    enabled: shellReady,
  });
  const { data: readsEveryItem } = useHasPermissions(
    { mcpRegistry: ["read"] },
    "*",
  );
  const count = facetCounts.you;
  if (count === 0) return null;
  const summary = `${count} MCP ${count === 1 ? "server needs" : "servers need"} attention`;
  const breakdown = attentionKindCounts(issuesByCatalog, { audience: "you" });
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <SidebarMenuAction
          asChild
          // `SidebarMenuAction` is shadcn's square icon-button slot, so it
          // arrives `rounded-md` and `aspect-square`. Neither suits a count:
          // badges in this design system are circles (`Badge`, the
          // collapsed-rail warning count, the registry filter count), and a
          // square-aspect box grows *taller* as the number gets wider, so a
          // three-digit count outgrew the 20px row. Fixing the height and
          // rounding it fully gives a circle at one digit and a pill beyond
          // that, which is what every other count here does. Colours come from
          // the theme's destructive hue as a soft tinted chip, matching the
          // sidebar's other chips rather than a solid red disc.
          className="aspect-auto h-5 w-auto min-w-5 rounded-full bg-sidebar-attention px-1 text-[11px] font-semibold tabular-nums text-sidebar-attention-foreground hover:bg-sidebar-attention hover:text-sidebar-attention-foreground"
        >
          <Link
            href={attentionListHref({ adminAccess: !!readsEveryItem })}
            data-testid="sidebar-mcp-registry-attention-count"
            aria-label={`${summary}, show them`}
          >
            {count}
          </Link>
        </SidebarMenuAction>
      </TooltipTrigger>
      <TooltipContent side="right" className="space-y-1">
        <p className="font-medium">{summary}</p>
        {breakdown.length > 0 && (
          <p>
            {breakdown
              .map(({ kind, count: n }) => `${n} ${KIND_PHRASE[kind](n)}`)
              .join(" · ")}
          </p>
        )}
        <p className="text-muted-foreground">Click to see them</p>
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * The registry list the count opens: the viewer's Action required facet. The
 * count reads every item the viewer can see, and a viewer who can read every
 * item also sees other people's, which the list leaves out until Admin access
 * is on. Those can need them too (an org connection an admin may
 * re-authenticate), so for that viewer the link turns Admin access on, and
 * the rows it opens are the rows it counted.
 */
function attentionListHref({ adminAccess }: { adminAccess: boolean }): string {
  const href = "/mcp/registry?status=needs-my-action";
  if (!adminAccess) return href;
  const access = serializeAccess([
    ...DEFAULT_RESOURCE_ACCESS_RELATIONS,
    "others",
  ]);
  return `${href}&${RESOURCE_ACCESS_PARAM}=${access}`;
}

// ============================================================================
// Internal
// ============================================================================

/** The predicate after a count, e.g. "3 failed to start". */
const KIND_PHRASE: Record<McpServerIssueKind, (count: number) => string> = {
  "failed-to-start": () => "failed to start",
  "not-running": () => "not running",
  "needs-reauth": (count) =>
    count === 1 ? "needs re-authentication" : "need re-authentication",
};
