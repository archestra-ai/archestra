import {
  isSpecCompliantSkillCompatibility,
  isSpecCompliantSkillDescription,
  isSpecCompliantSkillName,
  TimeInMs,
} from "@archestra/shared";
import { LRUCacheManager } from "@/cache-manager";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import AgentMcpSkillModel, {
  type PublishedMcpSkillRow,
} from "@/models/agent-mcp-skill";
import { publishesSkills } from "@/services/agent-skill-resolution";
import {
  layOutMcpSkillResources,
  type McpSkillLayout,
} from "@/skills/mcp-external";
import { isUuid } from "@/utils/uuid";

/** An upstream skill one gateway republishes, ready to render and serve. */
export interface PublishedMcpSkill {
  /** The `agent_mcp_skills` row; the id the skill's gateway URI carries. */
  publicationId: string;
  mcpServerId: string;
  name: string;
  /** The upstream's frontmatter, published as the entry's `frontmatter`. */
  frontmatter: Record<string, unknown>;
  layout: McpSkillLayout;
}

/**
 * Upstream MCP skills a gateway republishes over its `skill://` surface.
 *
 * The single authority for `skills/list`, `skills/get`,
 * `resources/directory/read` and `resources/read` of the `mcp` URI form — the
 * upstream counterpart of services/agent-skill-resolution.ts. A skill is
 * published only while an admin's selection (`agent_mcp_skills`) stands and
 * every gate still holds: the installation is live, in the gateway's
 * organization and environment, its catalog's synced listing still carries
 * the skill, and that listing can be republished faithfully (spec-compliant
 * name and description, a resource set that maps onto gateway URIs).
 *
 * Every answer comes from the synced listing. Nothing here talks to the
 * upstream: listing a gateway's skills must not open a session to every
 * server behind it, and the bytes, read later, are verified against the
 * digests this listing advertised.
 */

/**
 * One page of the gateway's published upstream skills, in publication id
 * order, plus whether another page follows. Null when the agent is gone.
 *
 * The SQL applies the row gates; the listing gates (spec compliance, resource
 * layout) read jsonb and run here. A batch can therefore lose rows after its
 * LIMIT, so batches are read until the page fills or the set runs out — a
 * page is never short of skills that exist after it, which a client would
 * read as the end of the listing.
 */
export async function resolvePublishedMcpSkills(params: {
  agentId: string;
  afterId?: string;
  limit: number;
}): Promise<{ skills: PublishedMcpSkill[]; hasMore: boolean } | null> {
  const agent = await AgentModel.findGatewayAgentById(params.agentId);
  if (!agent) return null;
  if (!publishesSkills(agent.agentType)) return { skills: [], hasMore: false };

  const want = params.limit + 1;
  const kept: PublishedMcpSkill[] = [];
  let afterId = params.afterId;
  while (kept.length < want) {
    const batch = await AgentMcpSkillModel.findPublishedPage({
      agentId: agent.id,
      organizationId: agent.organizationId,
      environmentId: agent.environmentId,
      afterId,
      limit: want,
    });
    for (const row of batch) {
      const skill = toPublishedMcpSkill(row);
      if (skill) kept.push(skill);
    }
    if (batch.length < want) break;
    afterId = batch[batch.length - 1].publicationId;
  }

  return {
    skills: kept.slice(0, params.limit),
    hasMore: kept.length > params.limit,
  };
}

/**
 * The published upstream skill a gateway URI names, or null.
 *
 * Null for every reason — not a publishing surface, not selected, gated off,
 * unpublishable, or a name segment that is not the skill's name — so an
 * unexposed skill and a nonexistent one answer identically.
 */
export async function resolvePublishedMcpSkill(params: {
  agentId: string;
  publicationId: string;
  name: string;
}): Promise<PublishedMcpSkill | null> {
  // The id lands in a comparison against a uuid column; any other spelling
  // would make Postgres raise rather than answer not-found. Lowercase only,
  // because that is how it is published: Postgres would match an uppercase
  // spelling too, serving one skill under a second, never-listed URI.
  if (
    !isUuid(params.publicationId) ||
    params.publicationId !== params.publicationId.toLowerCase()
  ) {
    return null;
  }

  const agent = await AgentModel.findGatewayAgentById(params.agentId);
  if (!agent || !publishesSkills(agent.agentType)) return null;

  const row = await AgentMcpSkillModel.findPublishedById({
    agentId: agent.id,
    organizationId: agent.organizationId,
    environmentId: agent.environmentId,
    publicationId: params.publicationId,
  });
  if (!row || row.name !== params.name) return null;
  return toPublishedMcpSkill(row);
}

/**
 * Why an upstream skill cannot be republished as its synced listing
 * describes it, or null when it can. The listing gates of
 * {@link resolvePublishedMcpSkills}, worded for the admin selecting it.
 */
export function explainMcpSkillListingRejection(
  skill: Pick<
    PublishedMcpSkillRow,
    "uri" | "name" | "description" | "frontmatter" | "resources"
  >,
): string | null {
  return (
    explainSpecRejection(skill) ??
    (layOutMcpSkillResources(skill) ? null : LAYOUT_REJECTION(skill.name))
  );
}
// ===== Internal =====

function toPublishedMcpSkill(
  row: PublishedMcpSkillRow,
): PublishedMcpSkill | null {
  const specRejection = explainSpecRejection(row);
  const layout = specRejection === null ? layOutMcpSkillResources(row) : null;
  if (!layout) {
    // Throttled: the upstream can keep advertising the same unpublishable
    // listing indefinitely, and every listing page would repeat the warning.
    if (!withheldWarnThrottle.get(row.publicationId)) {
      withheldWarnThrottle.set(row.publicationId, true);
      logger.warn(
        {
          publicationId: row.publicationId,
          mcpServerId: row.mcpServerId,
          uri: row.uri,
          reason: specRejection ?? LAYOUT_REJECTION(row.name),
        },
        "Upstream MCP skill withheld from gateway listing: its synced listing cannot be republished faithfully",
      );
    }
    return null;
  }
  return {
    publicationId: row.publicationId,
    mcpServerId: row.mcpServerId,
    name: row.name,
    frontmatter: row.frontmatter,
    layout,
  };
}

/** The Agent Skills spec checks of a listing: name, description, compatibility. */
function explainSpecRejection(
  skill: Pick<PublishedMcpSkillRow, "name" | "description" | "frontmatter">,
): string | null {
  if (!isSpecCompliantSkillName(skill.name)) {
    return `Skill "${skill.name}" has a name the Agent Skills specification does not allow (1-64 characters; lowercase letters, digits, and single hyphens), so MCP hosts would refuse it.`;
  }
  if (!isSpecCompliantSkillDescription(skill.description)) {
    return `Skill "${skill.name}" has a description outside the Agent Skills limits, so MCP hosts would refuse it.`;
  }
  const compatibility = skill.frontmatter.compatibility;
  if (
    !(compatibility === undefined || typeof compatibility === "string") ||
    !isSpecCompliantSkillCompatibility(compatibility ?? null)
  ) {
    return `Skill "${skill.name}" has a compatibility field outside the Agent Skills limits, so MCP hosts would refuse it.`;
  }
  return null;
}

const LAYOUT_REJECTION = (name: string) =>
  `Skill "${name}" lists resources that cannot be republished as one skill directory (a single SKILL.md at its root, every file under it on a distinct path).`;

/** One withheld-skill warning per publication per hour. */
const withheldWarnThrottle = new LRUCacheManager<true>({
  maxSize: 1_000,
  defaultTtl: TimeInMs.Hour,
});
