import { and, asc, eq, getTableColumns, isNull, or } from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type {
  ChatOpsCommand,
  ChatOpsCommandWithSkill,
  InsertChatOpsCommand,
  UpdateChatOpsCommand,
} from "@/types/chatops-command";

const table = schema.chatopsCommandsTable;

/** A command with the skill it runs; a command whose skill was deleted is left out. */
function selectWithSkill() {
  return db
    .select({
      ...getTableColumns(table),
      skillName: schema.skillsTable.name,
      skillDescription: schema.skillsTable.description,
    })
    .from(table)
    .innerJoin(
      schema.skillsTable,
      and(
        eq(schema.skillsTable.id, table.skillId),
        notDeleted(schema.skillsTable),
      ),
    );
}

class ChatOpsCommandModel {
  /** Every command of an organization, or of one of its agents. */
  static async list(params: {
    organizationId: string;
    agentId?: string;
  }): Promise<ChatOpsCommandWithSkill[]> {
    return selectWithSkill()
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          params.agentId ? eq(table.agentId, params.agentId) : undefined,
        ),
      )
      .orderBy(asc(table.name), asc(table.createdAt));
  }

  /**
   * The commands an agent offers in one channel: its defaults, with a command
   * defined for the channel replacing the default of the same name.
   */
  static async listForChannel(params: {
    agentId: string;
    channelBindingId: string;
  }): Promise<ChatOpsCommandWithSkill[]> {
    const rows = await selectWithSkill()
      .where(
        and(
          eq(table.agentId, params.agentId),
          or(
            isNull(table.channelBindingId),
            eq(table.channelBindingId, params.channelBindingId),
          ),
        ),
      )
      .orderBy(asc(table.name));
    const byName = new Map<string, ChatOpsCommandWithSkill>();
    for (const row of rows) {
      if (row.channelBindingId !== null || !byName.has(row.name)) {
        byName.set(row.name, row);
      }
    }
    return [...byName.values()];
  }

  static async findByIdAndOrganization(
    id: string,
    organizationId: string,
  ): Promise<ChatOpsCommandWithSkill | null> {
    const [row] = await selectWithSkill()
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .limit(1);
    return row ?? null;
  }

  /** The command as the audit log records it. */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const command = await ChatOpsCommandModel.findByIdAndOrganization(
      id,
      organizationId,
    );
    if (!command) return null;
    return {
      id: command.id,
      organizationId: command.organizationId,
      agentId: command.agentId,
      channelBindingId: command.channelBindingId,
      name: command.name,
      skillId: command.skillId,
      skillName: command.skillName,
      description: command.description,
      argumentHint: command.argumentHint,
      createdAt: command.createdAt.toISOString(),
    };
  }

  /** Null when the agent already has a command of that name in that scope. */
  static async create(
    input: InsertChatOpsCommand & { organizationId: string },
  ): Promise<ChatOpsCommand | null> {
    const [row] = await db
      .insert(table)
      .values(input)
      .onConflictDoNothing()
      .returning();
    return row ?? null;
  }

  static async update(params: {
    id: string;
    organizationId: string;
    input: UpdateChatOpsCommand;
  }): Promise<ChatOpsCommand | null> {
    const { input } = params;
    const [row] = await db
      .update(table)
      .set({
        ...(input.name !== undefined && { name: input.name }),
        ...(input.skillId !== undefined && { skillId: input.skillId }),
        ...(input.description !== undefined && {
          description: input.description,
        }),
        ...(input.argumentHint !== undefined && {
          argumentHint: input.argumentHint,
        }),
      })
      .where(
        and(
          eq(table.id, params.id),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .returning();
    return row ?? null;
  }

  static async delete(id: string, organizationId: string): Promise<boolean> {
    const rows = await db
      .delete(table)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .returning({ id: table.id });
    return rows.length > 0;
  }
}

export default ChatOpsCommandModel;
