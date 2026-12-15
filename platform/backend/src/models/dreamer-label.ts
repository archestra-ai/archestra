import { and, eq, inArray } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerLabelTarget, DreamerLabelValue } from "@/types/dreamer";

/** One label per item, shared by everyone: the last writer's stands. */
class DreamerLabelModel {
  /** Set the item's label, replacing whoever set it before. */
  static async upsert(params: {
    organizationId: string;
    targetType: DreamerLabelTarget;
    targetId: string;
    label: DreamerLabelValue;
    feedback: string;
    userId: string;
  }) {
    const table = schema.dreamerLabelsTable;
    await db
      .insert(table)
      .values(params)
      .onConflictDoUpdate({
        target: [table.organizationId, table.targetType, table.targetId],
        set: {
          label: params.label,
          feedback: params.feedback,
          userId: params.userId,
          updatedAt: new Date(),
        },
      });
    const [label] = await DreamerLabelModel.findForTargets({
      organizationId: params.organizationId,
      targetType: params.targetType,
      targetIds: [params.targetId],
    });
    return label;
  }

  /** Clear the item's label. False when it had none. */
  static async delete(params: {
    organizationId: string;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<boolean> {
    const table = schema.dreamerLabelsTable;
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.targetType, params.targetType),
          eq(table.targetId, params.targetId),
        ),
      )
      .returning({ id: table.id });
    return deleted.length > 0;
  }

  /** The labels of the items, with the name of who set each. */
  static async findForTargets(params: {
    organizationId: string;
    targetType: DreamerLabelTarget;
    targetIds: string[];
  }) {
    if (params.targetIds.length === 0) return [];
    const table = schema.dreamerLabelsTable;
    return db
      .select({
        targetType: table.targetType,
        targetId: table.targetId,
        label: table.label,
        feedback: table.feedback,
        userId: table.userId,
        userName: schema.usersTable.name,
        updatedAt: table.updatedAt,
      })
      .from(table)
      .leftJoin(schema.usersTable, eq(schema.usersTable.id, table.userId))
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.targetType, params.targetType),
          inArray(table.targetId, params.targetIds),
        ),
      );
  }
}

export default DreamerLabelModel;
