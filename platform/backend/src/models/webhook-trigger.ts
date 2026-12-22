// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { and, desc, eq, inArray } from "drizzle-orm";
import db, { schema } from "@/database";
import { notDeleted } from "@/database/schemas/soft-deletable-table";
import type {
  WebhookSignatureScheme,
  WebhookTrigger,
  WebhookTriggerFields,
  WebhookTriggerFilters,
} from "@/types/webhook-trigger";
import { ownerColumnValues } from "./principal-owner";

export type WebhookTriggerValues = {
  name: string;
  agentId: string;
  enabled: boolean;
  signatureScheme: WebhookSignatureScheme;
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

  static async findById(
    id: string,
    organizationId?: string,
  ): Promise<WebhookTrigger | null> {
    const [row] = await db
      .select()
      .from(table)
      .where(
        organizationId
          ? and(eq(table.id, id), eq(table.organizationId, organizationId))
          : eq(table.id, id),
      );
    return (row as WebhookTrigger | undefined) ?? null;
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

  static async update(
    id: string,
    organizationId: string,
    patch: Partial<WebhookTriggerValues & WebhookTriggerSecretColumns>,
  ): Promise<WebhookTrigger | null> {
    const [row] = await db
      .update(table)
      .set(patch)
      .where(and(eq(table.id, id), eq(table.organizationId, organizationId)))
      .returning();
    return (row as WebhookTrigger | undefined) ?? null;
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
