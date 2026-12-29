// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  and,
  desc,
  eq,
  gt,
  inArray,
  isNotNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  WebhookTriggerDelivery,
  WebhookTriggerDeliveryStatus,
  WebhookTriggerReference,
} from "@/types/webhook-trigger";
import TaskModel from "./task";

const table = schema.webhookTriggerDeliveriesTable;

/** Deliveries about to run: they hold their group until they do. */
const PENDING_STATUSES: WebhookTriggerDeliveryStatus[] = [
  "queued",
  "dispatching",
];

/**
 * Deliveries whose run began, or may have. A failed one counts too when its
 * run had begun.
 */
const RAN_STATUSES: WebhookTriggerDeliveryStatus[] = [
  "started",
  "completed",
  "uncertain",
];

/**
 * How long a worker may take to start a claimed delivery's run. A claim
 * older than this belongs to a worker that stopped.
 */
const CLAIM_LEASE_SECONDS = 10 * 60;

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
    signedDigest: string;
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
      // The same signed bytes, or the same sender id, is the same delivery.
      const [seen] = await tx
        .select({ id: table.id })
        .from(table)
        .where(
          and(
            eq(table.triggerId, params.triggerId),
            params.deliveryId === null
              ? eq(table.signedDigest, params.signedDigest)
              : or(
                  eq(table.signedDigest, params.signedDigest),
                  eq(table.deliveryId, params.deliveryId),
                ),
          ),
        )
        .limit(1);
      if (seen) return { outcome: "duplicate" };
      if (params.dedupWindowSeconds) {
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
              or(
                inArray(table.status, PENDING_STATUSES),
                and(
                  or(
                    inArray(table.status, RAN_STATUSES),
                    isNotNull(table.startedAt),
                  ),
                  // The cooldown runs from when the run began, not from
                  // when its delivery arrived.
                  gt(
                    sql`coalesce(${table.startedAt}, ${table.claimedAt}, ${table.createdAt})`,
                    sql`now() - make_interval(secs => ${params.cooldownSeconds})`,
                  ),
                ),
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
          signedDigest: params.signedDigest,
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
   * Takes a queued delivery for starting. A delivery claimed by another
   * worker within the lease is left to it. One whose claim is older was being
   * started by a worker that stopped, so whether its run began is unknown: it
   * is marked uncertain and never started again.
   */
  static async claim(id: string): Promise<
    | { claimed: true; delivery: WebhookTriggerDelivery }
    | {
        claimed: false;
        status: WebhookTriggerDeliveryStatus | "missing";
        /** Set when this call marked the delivery uncertain. */
        uncertain?: WebhookTriggerDelivery;
      }
  > {
    const [claimed] = await db
      .update(table)
      .set({ status: "dispatching", claimedAt: sql`now()` })
      .where(and(eq(table.id, id), eq(table.status, "queued")))
      .returning();
    if (claimed) {
      return { claimed: true, delivery: claimed as WebhookTriggerDelivery };
    }
    const [uncertain] = await db
      .update(table)
      .set({ status: "uncertain", error: STOPPED_WORKER_ERROR })
      .where(and(eq(table.id, id), staleClaim()))
      .returning();
    if (uncertain) {
      return {
        claimed: false,
        status: "uncertain",
        uncertain: uncertain as WebhookTriggerDelivery,
      };
    }
    const [row] = await db
      .select({ status: table.status })
      .from(table)
      .where(eq(table.id, id));
    return { claimed: false, status: row?.status ?? "missing" };
  }

  /** Marks every delivery left dispatching past the lease uncertain. */
  static async markStaleClaimsUncertain(): Promise<WebhookTriggerDelivery[]> {
    const marked = await db
      .update(table)
      .set({ status: "uncertain", error: STOPPED_WORKER_ERROR })
      .where(staleClaim())
      .returning();
    return marked as WebhookTriggerDelivery[];
  }

  /**
   * Moves a delivery on from one of the `from` statuses. Throws when it is
   * no longer in one, such as one marked uncertain after its lease ran out.
   */
  static async settle(params: {
    id: string;
    from: WebhookTriggerDeliveryStatus[];
    status: Extract<
      WebhookTriggerDeliveryStatus,
      "started" | "completed" | "failed"
    >;
    taskId?: string;
    error?: string;
  }): Promise<void> {
    const updated = await db
      .update(table)
      .set({
        status: params.status,
        ...(params.status === "started" ? { startedAt: sql`now()` } : {}),
        ...(params.taskId ? { taskId: params.taskId } : {}),
        error: params.error ?? null,
      })
      .where(and(eq(table.id, params.id), inArray(table.status, params.from)))
      .returning({ id: table.id });
    if (updated.length !== 1) {
      throw new Error(
        `Webhook trigger delivery ${params.id} is no longer ${params.from.join(" or ")}`,
      );
    }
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

const STOPPED_WORKER_ERROR = "A worker stopped while starting this run";

function staleClaim() {
  return and(
    eq(table.status, "dispatching"),
    lt(
      table.claimedAt,
      sql`now() - make_interval(secs => ${CLAIM_LEASE_SECONDS})`,
    ),
  );
}

export default WebhookTriggerDeliveryModel;
