import { sql } from "drizzle-orm";
import {
  bigserial,
  boolean,
  index,
  inet,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  AuditActorType,
  AuditableSnapshot,
  AuditEventName,
  AuditOutcome,
} from "@/types/audit-log";
import organizationsTable from "./organization";
import usersTable from "./user";

const auditLogsTable = pgTable(
  "audit_logs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** Monotonic counter, postgres-assigned. Tiebreaks same-millisecond rows. */
    eventSequence: bigserial("event_sequence", { mode: "number" }).notNull(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** When the audited action happened (stamped in preHandler / at better-auth callsite). */
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    /** When the audit row was persisted. */
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    /** FK still targets user.id for v1; actorType disambiguates session vs api_key actors. */
    actorId: text("actor_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    actorType: text("actor_type").$type<AuditActorType>().notNull(),
    actorName: text("actor_name"),
    actorEmail: text("actor_email"),
    /**
     * The real human behind the action when the actor was an impersonated
     * session: actorId names who the action ran AS, this names who was
     * actually at the keyboard. Null for non-impersonated actions.
     */
    impersonatedBy: text("impersonated_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    action: text("action").$type<AuditEventName>().notNull(),
    outcome: text("outcome").$type<AuditOutcome>().notNull(),
    resourceType: text("resource_type"),
    resourceId: text("resource_id"),
    /** Denormalized resource name as of event time; never updated on rename. */
    resourceName: text("resource_name"),
    before: jsonb("before").$type<AuditableSnapshot>(),
    after: jsonb("after").$type<AuditableSnapshot>(),
    httpMethod: text("http_method"),
    httpPath: text("http_path"),
    httpRoute: text("http_route"),
    httpStatus: integer("http_status"),
    requestId: text("request_id"),
    sourceIp: inet("source_ip"),
    userAgent: text("user_agent"),
    /**
     * Written while audit OTLP export is active and cleared once the
     * destination accepts the event (observability/audit-log-export.ts), so
     * an outage or restart resends it instead of losing it. Rows written while
     * export was off stay false: enabling export does not replay history.
     */
    exportPending: boolean("export_pending").notNull().default(false),
  },
  (table) => [
    // Primary list query with same-ms tiebreak.
    index("audit_logs_org_created_at_seq_idx").on(
      table.organizationId,
      table.createdAt.desc(),
      table.eventSequence.desc(),
    ),
    // Actor filter.
    index("audit_logs_org_actor_created_at_idx").on(
      table.organizationId,
      table.actorId,
      table.createdAt.desc(),
    ),
    // "Who touched X" query.
    index("audit_logs_org_resource_idx").on(
      table.organizationId,
      table.resourceType,
      table.resourceId,
    ),
    // The resource picker's option list: each resource's latest name, read as
    // an index-only scan. The actor is kept for callers scoped to their own
    // events.
    index("audit_logs_org_resource_latest_idx")
      .on(
        table.organizationId,
        table.resourceType,
        table.resourceId,
        table.createdAt.desc(),
        table.eventSequence.desc(),
        table.resourceName,
        table.actorId,
      )
      .where(sql`${table.resourceId} IS NOT NULL`),
    // resourceId filter without a resourceType (the UI's resource picker) —
    // audit_logs_org_resource_idx can't serve it past the org prefix.
    index("audit_logs_org_resource_id_created_at_idx").on(
      table.organizationId,
      table.resourceId,
      table.createdAt.desc(),
    ),
    // Action filter.
    index("audit_logs_org_action_created_at_idx").on(
      table.organizationId,
      table.action,
      table.createdAt.desc(),
    ),
    // Outcome filter ("show me all denied attempts").
    index("audit_logs_org_outcome_created_at_idx").on(
      table.organizationId,
      table.outcome,
      table.createdAt.desc(),
    ),
    // Retention sweep.
    index("audit_logs_created_at_idx").on(table.createdAt),
    // The export worker's queue, oldest first. Empty once export catches up.
    index("audit_logs_export_pending_seq_idx")
      .on(table.eventSequence)
      .where(sql`${table.exportPending}`),
  ],
);

export default auditLogsTable;
