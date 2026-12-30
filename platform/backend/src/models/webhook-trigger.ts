// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type {
  WebhookSignatureScheme,
  WebhookTrigger,
  WebhookTriggerHmac,
  WebhookTriggerFields,
  WebhookTriggerFilters,
} from "@/types/webhook-trigger";
import { ownedBy, ownerColumnValues } from "./principal-owner";

export type WebhookTriggerValues = {
  name: string;
  agentId: string;
  enabled: boolean;
  signatureScheme: WebhookSignatureScheme;
  hmac: WebhookTriggerHmac | null;
  instructions: string;
  fields: WebhookTriggerFields;
  filters: WebhookTriggerFilters;
  dedupWindowSeconds: number | null;
  groupFields: string[];
  cooldownSeconds: number | null;
};

export type WebhookTriggerSecretColumns = {
  secretId: string | null;
  previousSecretId: string | null;
  previousSecretExpiresAt: Date | null;
};

const table = schema.webhookTriggersTable;

class WebhookTriggerModel {
  static async create(
    params: WebhookTriggerValues & {
      organizationId: string;
      /** A principal id: a user's id, or `service-account:<id>`. */
      actorUserId: string;
      secretId: string | null;
    },
  ): Promise<WebhookTrigger> {
    const { actorUserId, ...values } = params;
    const owner = ownerColumnValues(actorUserId);
    const [row] = await db
      .insert(table)
      .values({
        ...values,
        actingUserId: owner.userId,
        actingServiceAccountId: owner.serviceAccountId,
      })
      .returning();
    return row as WebhookTrigger;
  }

  /** A trigger on an agent that still exists. */
  static async findById(
    id: string,
    organizationId?: string,
  ): Promise<WebhookTrigger | null> {
    const [row] = await db
      .select({ trigger: table })
      .from(table)
      .innerJoin(
        schema.agentsTable,
        and(
          eq(table.agentId, schema.agentsTable.id),
          notDeleted(schema.agentsTable),
        ),
      )
      .where(
        organizationId
          ? and(eq(table.id, id), eq(table.organizationId, organizationId))
          : eq(table.id, id),
      );
    return (row?.trigger as WebhookTrigger | undefined) ?? null;
  }

  /** The organization's triggers on agents that still exist, newest first. */
  static async list(params: {
    organizationId: string;
    agentIds?: string[];
  }): Promise<WebhookTrigger[]> {
    if (params.agentIds?.length === 0) return [];
    const rows = await db
      .select({ trigger: table })
      .from(table)
      .innerJoin(
        schema.agentsTable,
        and(
          eq(table.agentId, schema.agentsTable.id),
          notDeleted(schema.agentsTable),
        ),
      )
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          params.agentIds ? inArray(table.agentId, params.agentIds) : undefined,
        ),
      )
      .orderBy(desc(table.createdAt), desc(table.id));
    return rows.map((row) => row.trigger as WebhookTrigger);
  }

  /**
   * With `expected`, applies only while the trigger still holds that
   * secret; null when it does not (or the trigger is gone).
   */
  static async update(
    id: string,
    organizationId: string,
    patch: Partial<WebhookTriggerValues & WebhookTriggerSecretColumns>,
    expected?: { secretId: string | null },
  ): Promise<WebhookTrigger | null> {
    const [row] = await db
      .update(table)
      .set(patch)
      .where(
        and(
          eq(table.id, id),
          eq(table.organizationId, organizationId),
          expected
            ? expected.secretId === null
              ? isNull(table.secretId)
              : eq(table.secretId, expected.secretId)
            : undefined,
        ),
      )
      .returning();
    return (row as WebhookTrigger | undefined) ?? null;
  }

  /**
   * Forgets every replaced secret past its grace period and returns their
   * ids, for the caller to delete.
   */
  static async clearExpiredPreviousSecrets(): Promise<string[]> {
    return db.transaction(async (tx) => {
      const expired = await tx
        .select({ id: table.id, previousSecretId: table.previousSecretId })
        .from(table)
        .where(
          and(
            isNotNull(table.previousSecretId),
            lt(table.previousSecretExpiresAt, sql`now()`),
          ),
        )
        .for("update");
      if (expired.length === 0) return [];
      await tx
        .update(table)
        .set({ previousSecretId: null, previousSecretExpiresAt: null })
        .where(
          inArray(
            table.id,
            expired.map((row) => row.id),
          ),
        );
      return expired.flatMap((row) =>
        row.previousSecretId ? [row.previousSecretId] : [],
      );
    });
  }

  /**
   * Make another person the one a trigger runs as, and pause it: it would
   * otherwise start running with that person's access before they agreed to
   * it. False when it no longer runs as `previousActorId`.
   */
  static async handOff(params: {
    id: string;
    organizationId: string;
    previousActorId: string;
    actorId: string;
  }): Promise<boolean> {
    const triggers = table;
    const rows = await db
      .update(triggers)
      .set({
        actingUserId: params.actorId,
        actingServiceAccountId: null,
        enabled: false,
      })
      .where(
        and(
          eq(triggers.id, params.id),
          eq(triggers.organizationId, params.organizationId),
          ownedBy(
            {
              userId: triggers.actingUserId,
              serviceAccountId: triggers.actingServiceAccountId,
            },
            params.previousActorId,
          ),
        ),
      )
      .returning({ id: triggers.id });
    return rows.length === 1;
  }

  static async delete(
    id: string,
    organizationId: string,
  ): Promise<WebhookTrigger | null> {
    const [row] = await db
      .delete(table)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .returning();
    return (row as WebhookTrigger | undefined) ?? null;
  }

  /** What the audit log records of a trigger: never its secrets. */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const trigger = await WebhookTriggerModel.findById(id, organizationId);
    if (!trigger) return null;
    return {
      id: trigger.id,
      name: trigger.name,
      agentId: trigger.agentId,
      enabled: trigger.enabled,
      actorUserId: trigger.actorUserId,
      signatureScheme: trigger.signatureScheme,
      hmac: trigger.hmac,
      hasSecret: trigger.secretId !== null,
      previousSecretExpiresAt: trigger.previousSecretExpiresAt,
      instructions: trigger.instructions,
      fields: trigger.fields,
      filters: trigger.filters,
      dedupWindowSeconds: trigger.dedupWindowSeconds,
      groupFields: trigger.groupFields,
      cooldownSeconds: trigger.cooldownSeconds,
    };
  }
}

export default WebhookTriggerModel;
