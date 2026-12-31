import {
  and,
  count,
  countDistinct,
  eq,
  gte,
  inArray,
  max,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";
import logger from "@/logging";
import type { SkillUsageStatistics } from "@/types";
import { trackBackgroundWork } from "@/utils/background-work";
import { describeUsageActors } from "./skill-usage-actors";

type UsageRef = { mcpServerId: string; uri: string };
type UsageSummary = {
  usageCount: number;
  usageUserCount: number;
  lastUsedAt: Date | null;
};

class ExternalMcpSkillUsageEventModel {
  /** Record one successful name-only external Skill activation. */
  static recordUsage(
    params: UsageRef & {
      userId: string | null;
      sessionId?: string | null;
      contextTokens?: number | null;
      /** The agent that loaded the skill. */
      agentId?: string | null;
      /** The version loaded: the digest of its SKILL.md. */
      manifestDigest?: string | null;
    },
  ): void {
    const usedAt = new Date();
    const write = db.insert(schema.externalMcpSkillUsageEventsTable).values({
      mcpServerId: params.mcpServerId,
      uri: params.uri,
      userId: params.userId,
      sessionId: params.sessionId ?? null,
      contextTokens: params.contextTokens ?? null,
      agentId: params.agentId ?? null,
      manifestDigest: params.manifestDigest ?? null,
      createdAt: usedAt,
    });

    trackBackgroundWork(
      Promise.resolve(write).catch((error) => {
        logger.warn(
          {
            error,
            mcpServerId: params.mcpServerId,
            skillUri: params.uri,
          },
          "[Skills] Failed to record external MCP Skill usage",
        );
      }),
    );
  }

  /**
   * The MCP-served skills a session loaded, oldest first, each with the
   * version it loaded. The server and skill names are read now: a skill or
   * server since removed keeps its row with null names.
   *
   * Only loads by an agent of the organization, and with `userId`, only that
   * user's: a session ID is a caller's own string and proves nothing alone.
   */
  static async findBySession(params: {
    sessionId: string;
    organizationId: string;
    userId?: string;
  }): Promise<
    Array<{
      mcpServerId: string;
      uri: string;
      skillId: string | null;
      serverName: string | null;
      skillName: string | null;
      manifestDigest: string | null;
      agentId: string | null;
      loadedAt: Date;
    }>
  > {
    const events = schema.externalMcpSkillUsageEventsTable;
    return await db
      .select({
        mcpServerId: events.mcpServerId,
        uri: events.uri,
        skillId: schema.mcpCatalogSkillsTable.id,
        serverName: schema.mcpServersTable.name,
        skillName: schema.mcpCatalogSkillsTable.name,
        manifestDigest: events.manifestDigest,
        agentId: events.agentId,
        loadedAt: events.createdAt,
      })
      .from(events)
      .leftJoin(
        schema.mcpServersTable,
        eq(schema.mcpServersTable.id, events.mcpServerId),
      )
      .leftJoin(
        schema.mcpCatalogSkillsTable,
        and(
          eq(
            schema.mcpCatalogSkillsTable.catalogId,
            schema.mcpServersTable.catalogId,
          ),
          eq(schema.mcpCatalogSkillsTable.uri, events.uri),
        ),
      )
      .innerJoin(schema.agentsTable, eq(schema.agentsTable.id, events.agentId))
      .where(
        and(
          eq(events.sessionId, params.sessionId),
          eq(schema.agentsTable.organizationId, params.organizationId),
          ...(params.userId ? [eq(events.userId, params.userId)] : []),
        ),
      )
      .orderBy(events.createdAt)
      .limit(200);
  }

  /** Batch aggregate usage for installation-qualified Skill references. */
  static async getSummaries(
    refs: UsageRef[],
  ): Promise<Map<string, Map<string, UsageSummary>>> {
    if (refs.length === 0) return new Map();

    const serverIds = [...new Set(refs.map((ref) => ref.mcpServerId))];
    const uris = [...new Set(refs.map((ref) => ref.uri))];
    const rows = await db
      .select({
        mcpServerId: schema.externalMcpSkillUsageEventsTable.mcpServerId,
        uri: schema.externalMcpSkillUsageEventsTable.uri,
        usageCount: count(),
        usageUserCount: countDistinct(
          schema.externalMcpSkillUsageEventsTable.userId,
        ),
        lastUsedAt: max(schema.externalMcpSkillUsageEventsTable.createdAt),
      })
      .from(schema.externalMcpSkillUsageEventsTable)
      .where(
        and(
          inArray(
            schema.externalMcpSkillUsageEventsTable.mcpServerId,
            serverIds,
          ),
          inArray(schema.externalMcpSkillUsageEventsTable.uri, uris),
        ),
      )
      .groupBy(
        schema.externalMcpSkillUsageEventsTable.mcpServerId,
        schema.externalMcpSkillUsageEventsTable.uri,
      );

    const summaries = new Map<string, Map<string, UsageSummary>>();
    for (const row of rows) {
      const byUri = summaries.get(row.mcpServerId) ?? new Map();
      byUri.set(row.uri, {
        usageCount: row.usageCount,
        usageUserCount: row.usageUserCount,
        lastUsedAt: row.lastUsedAt,
      });
      summaries.set(row.mcpServerId, byUri);
    }
    return summaries;
  }

  /** Per-user daily activations for one installation-qualified Skill. */
  static async getUsageStatistics(
    params: UsageRef & { since: Date; organizationId: string },
  ): Promise<SkillUsageStatistics> {
    const day = sql<string>`to_char(date_trunc('day', ${schema.externalMcpSkillUsageEventsTable.createdAt} at time zone 'UTC'), 'YYYY-MM-DD')`;
    const rows = await db
      .select({
        date: day,
        userId: schema.externalMcpSkillUsageEventsTable.userId,
        count: count(),
      })
      .from(schema.externalMcpSkillUsageEventsTable)
      .where(
        and(
          eq(
            schema.externalMcpSkillUsageEventsTable.mcpServerId,
            params.mcpServerId,
          ),
          eq(schema.externalMcpSkillUsageEventsTable.uri, params.uri),
          gte(schema.externalMcpSkillUsageEventsTable.createdAt, params.since),
        ),
      )
      .groupBy(day, schema.externalMcpSkillUsageEventsTable.userId)
      .orderBy(day);

    const totals = new Map<string | null, number>();
    for (const row of rows) {
      totals.set(row.userId, (totals.get(row.userId) ?? 0) + row.count);
    }
    const users = await describeUsageActors({
      totals,
      organizationId: params.organizationId,
    });

    return {
      since: params.since.toISOString(),
      users,
      daily: rows,
    };
  }
}

export default ExternalMcpSkillUsageEventModel;
