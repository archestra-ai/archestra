import { and, eq, lt } from "drizzle-orm";
import db, { schema } from "@/database";
import type { McpSkillResource } from "@/types";

/** How long a session's pins are kept. No session reads a skill for longer. */
const PIN_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Whose session a pin belongs to. A session ID alone is the caller's word. */
export interface ExternalMcpSkillPinScope {
  organizationId: string;
  agentId: string;
  /** The user the session acts for, or `none`. */
  principal: string;
  sessionKey: string;
}

interface PinnedSkill {
  manifestDigest: string;
  resources: McpSkillResource[];
}

class ExternalMcpSkillSessionPinModel {
  static async find(
    params: ExternalMcpSkillPinScope & { mcpServerId: string; uri: string },
  ): Promise<PinnedSkill | null> {
    const [pin] = await db
      .select({
        manifestDigest: schema.externalMcpSkillSessionPinsTable.manifestDigest,
        resources: schema.externalMcpSkillSessionPinsTable.resources,
      })
      .from(schema.externalMcpSkillSessionPinsTable)
      .where(and(...scopeConditions(params), ...skillConditions(params)));
    return pin ?? null;
  }

  /**
   * Pin the skill for the session and return the pin that holds. Two loads
   * racing to pin the same skill both get the one that was written first.
   * Pins the same scope left behind past retention are removed on the way.
   */
  static async pin(
    params: ExternalMcpSkillPinScope & {
      mcpServerId: string;
      uri: string;
    } & PinnedSkill,
  ): Promise<PinnedSkill> {
    await db
      .delete(schema.externalMcpSkillSessionPinsTable)
      .where(
        and(
          ...scopeConditions(params),
          lt(
            schema.externalMcpSkillSessionPinsTable.createdAt,
            new Date(Date.now() - PIN_RETENTION_MS),
          ),
        ),
      );
    await db
      .insert(schema.externalMcpSkillSessionPinsTable)
      .values({
        organizationId: params.organizationId,
        agentId: params.agentId,
        principal: params.principal,
        sessionKey: params.sessionKey,
        mcpServerId: params.mcpServerId,
        uri: params.uri,
        manifestDigest: params.manifestDigest,
        resources: params.resources,
      })
      .onConflictDoNothing();
    const pin = await ExternalMcpSkillSessionPinModel.find(params);
    if (!pin) {
      throw new Error("An MCP skill pin vanished right after it was written");
    }
    return pin;
  }
}

export default ExternalMcpSkillSessionPinModel;

// === Internal helpers ===

function scopeConditions(scope: ExternalMcpSkillPinScope) {
  const table = schema.externalMcpSkillSessionPinsTable;
  return [
    eq(table.organizationId, scope.organizationId),
    eq(table.agentId, scope.agentId),
    eq(table.principal, scope.principal),
    eq(table.sessionKey, scope.sessionKey),
  ];
}

function skillConditions(skill: { mcpServerId: string; uri: string }) {
  const table = schema.externalMcpSkillSessionPinsTable;
  return [eq(table.mcpServerId, skill.mcpServerId), eq(table.uri, skill.uri)];
}
