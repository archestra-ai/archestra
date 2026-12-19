import {
  ARCHESTRA_MCP_CATALOG_ID,
  PLAYWRIGHT_MCP_CATALOG_ID,
} from "@archestra/shared";
import { inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import { schema } from "@/database";

/**
 * Environment isolation: an agent / MCP gateway assigned to environment `E` may
 * only see and use TOOLS and KNOWLEDGE that belong to `E`. A `null` environment
 * is the org "Default" environment — a real peer, not a wildcard — so matching is
 * strict equality (`IS NOT DISTINCT FROM`). Today every row is `null`/Default, so
 * existing deployments are unaffected until an admin assigns a non-default env.
 *
 * An MCP server belongs to one home environment and can also be shared with
 * further named environments (`internal_mcp_catalog_shared_environment`). Its
 * tools are then visible from the home environment and from each of those.
 * Default is never a share target, so a Default caller matches by home alone.
 */

/**
 * Catalog ids whose tools bypass environment isolation: the built-in Archestra
 * control-plane server and the built-in Playwright server. Keyed on the stable
 * catalog id (NOT the tool-name prefix, which can be white-labelled).
 */
const ENVIRONMENT_EXEMPT_CATALOG_IDS = [
  ARCHESTRA_MCP_CATALOG_ID,
  PLAYWRIGHT_MCP_CATALOG_ID,
];

/**
 * SQL condition, for use inside a query over `internal_mcp_catalog`, that the
 * catalog row is in `environmentId`: its home is that environment, or it is
 * shared with it. No exemptions: {@link catalogInEnvironmentPredicate} is the
 * visibility rule, this is plain membership (name uniqueness uses it too).
 */
export function catalogRowInEnvironment(
  environmentId: string | null,
  catalog = schema.internalMcpCatalogTable,
): SQL {
  const home = sql`${catalog.environmentId} is not distinct from ${environmentId}`;
  if (environmentId === null) return home;
  const shares = schema.internalMcpCatalogSharedEnvironmentsTable;
  return sql`(${home} or exists (select 1 from ${shares} where ${shares.catalogId} = ${catalog.id} and ${shares.environmentId} = ${environmentId}))`;
}

/**
 * SQL predicate selecting `tools` rows that belong to `agentEnvironmentId`'s
 * environment, or are exempt from isolation. A tool's environments are its
 * catalog item's: the home environment
 * (`tools.catalogId -> internal_mcp_catalog.environment_id`) and the ones the
 * server is shared with.
 *
 * Exempt (always visible):
 * - built-in catalogs (Archestra, Playwright)
 * - delegation tools (`delegateToAgentId` set) — explicitly assigned, no catalog
 *
 * NOT exempt: proxy-discovered / legacy rows (catalogId null AND delegate null);
 * they fall through and are excluded for any non-matching environment.
 *
 * @param tools pass an aliased tools table when the query aliases it.
 */
export function toolInEnvironmentPredicate(
  agentEnvironmentId: string | null,
  tools = schema.toolsTable,
): SQL {
  const catalog = schema.internalMcpCatalogTable;
  return or(
    inArray(tools.catalogId, ENVIRONMENT_EXEMPT_CATALOG_IDS),
    isNotNull(tools.delegateToAgentId),
    sql`exists (select 1 from ${catalog} where ${catalog.id} = ${tools.catalogId} and ${catalogRowInEnvironment(agentEnvironmentId)})`,
  ) as SQL;
}

/**
 * SQL predicate selecting `internal_mcp_catalog` rows visible from
 * `agentEnvironmentId`'s environment: the server's home (null = Default) or an
 * environment it is shared with, with the
 * built-in catalogs exempt for the same reason {@link toolInEnvironmentPredicate}
 * exempts them — their tools are callable from every environment, so hiding the
 * server that owns them would be incoherent.
 *
 * This is the catalog-row counterpart of the tool predicate: use it on surfaces
 * that list or resolve MCP *servers* for an agent, so registry discovery agrees
 * with the tool discovery that follows it.
 *
 * @param catalog pass an aliased catalog table when the query aliases it.
 */
export function catalogInEnvironmentPredicate(
  agentEnvironmentId: string | null,
  catalog = schema.internalMcpCatalogTable,
): SQL {
  return or(
    inArray(catalog.id, ENVIRONMENT_EXEMPT_CATALOG_IDS),
    catalogRowInEnvironment(agentEnvironmentId, catalog),
  ) as SQL;
}

/**
 * JS counterpart of {@link catalogInEnvironmentPredicate} for callers that
 * already hold the catalog row — the by-id fences, which must treat a
 * cross-environment server as if it did not exist.
 */
export function catalogVisibleInEnvironment(
  catalog: {
    id: string;
    environmentId: string | null;
    sharedEnvironmentIds: string[];
  },
  agentEnvironmentId: string | null,
): boolean {
  return (
    ENVIRONMENT_EXEMPT_CATALOG_IDS.includes(catalog.id) ||
    catalog.environmentId === agentEnvironmentId ||
    (agentEnvironmentId !== null &&
      catalog.sharedEnvironmentIds.includes(agentEnvironmentId))
  );
}

/**
 * App-surface variant of {@link toolInEnvironmentPredicate}: a tool matches when
 * it belongs to `environmentId` OR to the Default environment (catalog
 * `environment_id` null) — Default is the org-wide baseline every app may draw
 * from, so an app bound to a non-default environment accepts that environment's
 * tools plus Default's. Non-default environments stay isolated from each other.
 * Agent/gateway discovery keeps the strict predicate; only the app fences
 * (assignment resolution, the REST assign validation, and the app runtime gate)
 * use this one, together, so they cannot drift apart.
 */
export function toolInEnvironmentOrDefaultPredicate(
  environmentId: string | null,
  tools = schema.toolsTable,
): SQL {
  if (environmentId === null) {
    return toolInEnvironmentPredicate(null, tools);
  }
  return or(
    toolInEnvironmentPredicate(null, tools),
    toolInEnvironmentPredicate(environmentId, tools),
  ) as SQL;
}

/**
 * SQL predicate selecting `knowledge_base_connectors` rows that belong to
 * `agentEnvironmentId`'s environment (strict equality, null = Default). There are
 * no built-in connectors, so there are no exemptions.
 *
 * @param connectors pass an aliased connectors table when the query aliases it.
 */
export function connectorInEnvironmentPredicate(
  agentEnvironmentId: string | null,
  connectors = schema.knowledgeBaseConnectorsTable,
): SQL {
  return sql`${connectors.environmentId} is not distinct from ${agentEnvironmentId}`;
}

/**
 * SQL predicate selecting `skills` rows visible from `agentEnvironmentId`'s
 * environment. Unlike tools/connectors, a skill can be assigned to any number
 * of environments (`skill_environment` junction): a skill with NO assignments
 * is visible in every environment, a skill with assignments only in those.
 * The Default environment has no `environments` row, so a Default-environment
 * agent (null) sees only unassigned skills. Built-in skills are exempt —
 * always visible — mirroring the built-in catalog exemption on tools.
 */
export function skillInEnvironmentPredicate(
  agentEnvironmentId: string | null,
  skills = schema.skillsTable,
): SQL {
  const assignments = schema.skillEnvironmentsTable;
  return or(
    sql`${skills.sourceType} = 'built_in'`,
    sql`not exists (select 1 from ${assignments} where ${assignments.skillId} = ${skills.id})`,
    ...(agentEnvironmentId !== null
      ? [
          sql`exists (select 1 from ${assignments} where ${assignments.skillId} = ${skills.id} and ${assignments.environmentId} = ${agentEnvironmentId})`,
        ]
      : []),
  ) as SQL;
}

/**
 * JS counterpart of {@link skillInEnvironmentPredicate} for callers that
 * already hold the skill row and its environment assignments. Same rules:
 * built-in skills and skills with no assignments are visible everywhere;
 * everything else only where assigned (never the Default environment, which
 * cannot be assigned).
 */
export function skillVisibleInEnvironment(
  skill: { sourceType: string; environmentIds: string[] },
  agentEnvironmentId: string | null,
): boolean {
  return (
    skill.sourceType === "built_in" ||
    skill.environmentIds.length === 0 ||
    (agentEnvironmentId !== null &&
      skill.environmentIds.includes(agentEnvironmentId))
  );
}
