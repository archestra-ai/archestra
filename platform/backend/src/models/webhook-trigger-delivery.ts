// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { and, desc, eq, gt, inArray, lt, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  WebhookTriggerDelivery,
  WebhookTriggerDeliveryStatus,
  WebhookTriggerReference,
} from "@/types/webhook-trigger";
import TaskModel from "./task";

const table = schema.webhookTriggerDeliveriesTable;

/** Statuses that count as a run for the cooldown: started, or about to. */
const RUN_STATUSES: WebhookTriggerDeliveryStatus[] = [
  "queued",
  "dispatching",
  "started",
  "completed",
  "uncertain",
];

export type WebhookDeliveryAdmission =
  | { outcome: "queued"; deliveryId: string }
  | { outcome: "ignored_cooldown"; deliveryId: string }
  | { outcome: "duplicate" };

class WebhookTriggerDeliveryModel {
  /**
   * Records a verified delivery and queues its run, in one transaction. A
   * per-trigger lock serializes the duplicate and cooldown checks with the
   * insert, so two concurrent deliveries can never both start a run.
   */
  static async admit(params: {
    triggerId: string;
    organizationId: string;
    deliveryId: string | null;
    reference: WebhookTriggerReference;
    referenceHash: string;
    groupKey: string;
    dedupWindowSeconds: number | null;
    cooldownSeconds: number | null;
    actorUserId: string;
    agentId: string;
    message: string;
  }): Promise<WebhookDeliveryAdmission> {
    return db.transaction(async (tx) => {
      await tx.execute(
        sql`select pg_advisory_xact_lock(hashtextextended(${`webhook_trigger:${params.triggerId}`}, 0))`,
      );
      if (params.deliveryId !== null) {
        const [seen] = await tx
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              eq(table.triggerId, params.triggerId),
              eq(table.deliveryId, params.deliveryId),
            ),
          )
          .limit(1);
        if (seen) return { outcome: "duplicate" };
      } else if (params.dedupWindowSeconds) {
        const [seen] = await tx
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              eq(table.triggerId, params.triggerId),
              eq(table.referenceHash, params.referenceHash),
              gt(
                table.createdAt,
                sql`now() - make_interval(secs => ${params.dedupWindowSeconds})`,
              ),
            ),
          )
          .limit(1);
        if (seen) return { outcome: "duplicate" };
      }

      let coolingDown = false;
      if (params.cooldownSeconds) {
        const [recent] = await tx
          .select({ id: table.id })
          .from(table)
          .where(
            and(
              eq(table.triggerId, params.triggerId),
              eq(table.groupKey, params.groupKey),
              inArray(table.status, RUN_STATUSES),
              gt(
                table.createdAt,
                sql`now() - make_interval(secs => ${params.cooldownSeconds})`,
              ),
            ),
          )
          .limit(1);
        coolingDown = recent !== undefined;
      }

      const [row] = await tx
        .insert(table)
        .values({
          triggerId: params.triggerId,
          organizationId: params.organizationId,
          deliveryId: params.deliveryId,
          referenceHash: params.referenceHash,
          groupKey: params.groupKey,
          status: coolingDown ? "ignored_cooldown" : "queued",
          actorUserId: params.actorUserId,
          agentId: params.agentId,
          message: params.message,
          reference: params.reference,
        })
        .returning({ id: table.id });
      await tx
        .update(schema.webhookTriggersTable)
        .set({ lastDeliveryAt: sql`now()` })
        .where(eq(schema.webhookTriggersTable.id, params.triggerId));
      if (coolingDown) {
        return { outcome: "ignored_cooldown", deliveryId: row.id };
      }
      await TaskModel.create(
        {
          taskType: "webhook_trigger_delivery_execute",
          payload: { deliveryId: row.id },
        },
        tx,
      );
      return { outcome: "queued", deliveryId: row.id };
    });
  }

  /**
   * Takes a queued delivery for starting. A delivery found already
   * dispatching was being started by a worker that stopped, so whether its
   * run began is unknown: it is marked uncertain and never started again.
   */
  static async claim(id: string): Promise<
    | { claimed: true; delivery: WebhookTriggerDelivery }
    | {
        claimed: false;
        status: WebhookTriggerDeliveryStatus | "missing";
      }
  > {
    const [claimed] = await db
      .update(table)
      .set({ status: "dispatching" })
      .where(and(eq(table.id, id), eq(table.status, "queued")))
      .returning();
    if (claimed) {
      return { claimed: true, delivery: claimed as WebhookTriggerDelivery };
    }
    const [uncertain] = await db
      .update(table)
      .set({
        status: "uncertain",
        error: "A worker stopped while starting this run",
      })
      .where(and(eq(table.id, id), eq(table.status, "dispatching")))
      .returning({ id: table.id });
    if (uncertain) return { claimed: false, status: "uncertain" };
    const [row] = await db
      .select({ status: table.status })
      .from(table)
      .where(eq(table.id, id));
    return { claimed: false, status: row?.status ?? "missing" };
  }

  static async settle(params: {
    id: string;
    status: Extract<
      WebhookTriggerDeliveryStatus,
      "started" | "completed" | "failed"
    >;
    taskId?: string;
    error?: string;
  }): Promise<void> {
    await db
      .update(table)
      .set({
        status: params.status,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        error: params.error ?? null,
      })
      .where(
        and(
          eq(table.id, params.id),
          inArray(table.status, ["dispatching", "started"]),
        ),
      );
  }

  /** The trigger's deliveries, newest first. */
  static async listForTrigger(params: {
    triggerId: string;
    limit: number;
  }): Promise<WebhookTriggerDelivery[]> {
    const rows = await db
      .select()
      .from(table)
      .where(eq(table.triggerId, params.triggerId))
      .orderBy(desc(table.createdAt), desc(table.id))
      .limit(params.limit);
    return rows as WebhookTriggerDelivery[];
  }

  static async deleteOlderThan(cutoff: Date): Promise<number> {
    const deleted = await db
      .delete(table)
      .where(lt(table.createdAt, cutoff))
      .returning({ id: table.id });
    return deleted.length;
  }
}

export default WebhookTriggerDeliveryModel;
