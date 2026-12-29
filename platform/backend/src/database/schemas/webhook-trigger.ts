import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  WebhookSignatureScheme,
  WebhookTriggerHmac,
  WebhookTriggerDeliveryStatus,
  WebhookTriggerFields,
  WebhookTriggerFilters,
  WebhookTriggerReference,
} from "@/types/webhook-trigger";
import a2aTasksTable from "./a2a-task";
import agentsTable from "./agent";
import secretsTable from "./secret";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

/**
 * A signed HTTP endpoint that starts an agent run. Its id is the URL's last
 * segment; the signing secret, not the id, is what authenticates a sender.
 */
export const webhookTriggersTable = pgTable(
  "webhook_triggers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    name: text("name").notNull(),
    agentId: uuid("agent_id")
      .notNull()
      .references(() => agentsTable.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    /** The actor when the trigger runs as a person. */
    actingUserId: text("actor_user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    /** The actor when the trigger runs as a service account. */
    actingServiceAccountId: uuid("actor_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "cascade" },
    ),
    /**
     * Who the trigger runs as, as a principal id: the user's id, or
     * `service-account:<id>`. Computed; write the two columns above.
     */
    actorUserId: text("actor_id")
      .notNull()
      .generatedAlwaysAs(
        sql`coalesce(actor_user_id, 'service-account:' || actor_service_account_id::text)`,
      ),
    signatureScheme: text("signature_scheme")
      .$type<WebhookSignatureScheme>()
      .notNull(),
    /** Set exactly when the scheme is `hmac_sha256`. */
    hmac: jsonb("hmac").$type<WebhookTriggerHmac>(),
    /** Null until a secret is set; a trigger without one answers 404. */
    secretId: uuid("secret_id").references(() => secretsTable.id, {
      onDelete: "set null",
    }),
    /** The secret a rotation replaced, still accepted until it expires. */
    previousSecretId: uuid("previous_secret_id").references(
      () => secretsTable.id,
      { onDelete: "set null" },
    ),
    previousSecretExpiresAt: timestamp("previous_secret_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    instructions: text("instructions").notNull(),
    fields: jsonb("fields").$type<WebhookTriggerFields>().notNull().default({}),
    filters: jsonb("filters")
      .$type<WebhookTriggerFilters>()
      .notNull()
      .default({}),
    /**
     * Without a sender delivery id, a delivery whose field values match one
     * accepted within this window is a duplicate. Null: no such check.
     */
    dedupWindowSeconds: integer("dedup_window_seconds"),
    /** Field names whose values make a cooldown group. Empty: one group. */
    groupFields: text("group_fields").array().notNull().default([]),
    /** After a run starts, its group's next deliveries are ignored this long. */
    cooldownSeconds: integer("cooldown_seconds"),
    lastDeliveryAt: timestamp("last_delivery_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("webhook_triggers_organization_id_idx").on(table.organizationId),
    index("webhook_triggers_agent_id_idx").on(table.agentId),
    index("webhook_triggers_actor_service_account_id_idx").on(
      table.actingServiceAccountId,
    ),
    check(
      "webhook_triggers_hmac_check",
      sql`(${table.signatureScheme} = 'hmac_sha256') = (${table.hmac} is not null)`,
    ),
    check(
      "webhook_triggers_one_actor_check",
      sql`num_nonnulls(${table.actingUserId}, ${table.actingServiceAccountId}) = 1`,
    ),
  ],
);

/**
 * One accepted delivery. The run's message is frozen here when the delivery
 * is accepted, so a later edit of the trigger never changes what it runs.
 */
export const webhookTriggerDeliveriesTable = pgTable(
  "webhook_trigger_deliveries",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    triggerId: uuid("trigger_id")
      .notNull()
      .references(() => webhookTriggersTable.id, { onDelete: "cascade" }),
    organizationId: text("organization_id").notNull(),
    /** The sender's delivery id, when its scheme has one. */
    deliveryId: text("delivery_id"),
    /**
     * SHA-256 of what the sender signed. The same digest twice is one
     * delivery replayed, whatever unsigned delivery id it carries.
     */
    signedDigest: text("signed_digest").notNull(),
    /** SHA-256 of the canonical field values, for the dedup window. */
    referenceHash: text("reference_hash").notNull(),
    /** Canonical JSON of the group field values. */
    groupKey: text("group_key").notNull(),
    status: text("status").$type<WebhookTriggerDeliveryStatus>().notNull(),
    actorUserId: text("actor_id").notNull(),
    agentId: uuid("agent_id").notNull(),
    message: text("message").notNull(),
    reference: jsonb("reference").$type<WebhookTriggerReference>().notNull(),
    taskId: uuid("task_id").references(() => a2aTasksTable.id, {
      onDelete: "set null",
    }),
    error: text("error"),
    /** When a worker took the delivery to start its run. */
    claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }),
    /** When its run began; kept if the run then fails. */
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("webhook_trigger_deliveries_delivery_id_idx")
      .on(table.triggerId, table.deliveryId)
      .where(sql`${table.deliveryId} is not null`),
    uniqueIndex("webhook_trigger_deliveries_signed_digest_idx").on(
      table.triggerId,
      table.signedDigest,
    ),
    index("webhook_trigger_deliveries_trigger_group_idx").on(
      table.triggerId,
      table.groupKey,
      table.createdAt,
    ),
    index("webhook_trigger_deliveries_trigger_created_idx").on(
      table.triggerId,
      table.createdAt,
    ),
    index("webhook_trigger_deliveries_created_at_idx").on(table.createdAt),
  ],
);
