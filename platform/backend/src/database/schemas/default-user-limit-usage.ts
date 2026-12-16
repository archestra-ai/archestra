import {
  bigint,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

/**
 * Running totals of the spend that counts toward default user limits, per user
 * and hour, so the check before each request reads a few rows per hour of the
 * limit's window instead of every call the user made in it.
 *
 * Database triggers on `interactions` and `interaction_billing` keep both
 * tables equal to sums over those rows (see the migration that created them):
 * an insert, an update of a counted column or a delete moves the row's amount
 * from one total to another. A call counts when it has a user, is metered, is
 * not billed to a team, has no enforced billing receipt and its media cost is
 * not unavailable; a receipt counts when it has an organization and a user, is
 * enforced, metered and not billed to a team. Readers apply everything else
 * (model scope, environment or the agent's organization, the window and the
 * user's last reset) as they do on the raw rows, and read raw rows for the part
 * of a window that does not start on the hour.
 *
 * Rows of hours older than any window are pruned (`LimitModel.pruneDefault
 * UserLimitUsage`), and changes to such old calls are not counted. No foreign
 * keys: ids are copied from the source rows, like `llm_usage_hourly`.
 */
export const defaultUserLimitInteractionUsageTable = pgTable(
  "default_user_limit_interaction_usage",
  {
    userId: text("user_id").notNull(),
    hour: timestamp("hour", { mode: "date" }).notNull(),
    profileId: uuid("profile_id"),
    environmentId: uuid("environment_id"),
    model: varchar("model"),
    /** Sum of `cost` of the calls whose cost is known. */
    cost: numeric("cost").notNull().default("0"),
    inputTokens: bigint("input_tokens", { mode: "number" })
      .notNull()
      .default(0),
    outputTokens: bigint("output_tokens", { mode: "number" })
      .notNull()
      .default(0),
    /** Tokens of the calls stored without a cost, priced when read. */
    unpricedInputTokens: bigint("unpriced_input_tokens", { mode: "number" })
      .notNull()
      .default(0),
    unpricedOutputTokens: bigint("unpriced_output_tokens", { mode: "number" })
      .notNull()
      .default(0),
  },
  (table) => [
    unique("default_user_limit_interaction_usage_key")
      .on(
        table.userId,
        table.hour,
        table.profileId,
        table.environmentId,
        table.model,
      )
      .nullsNotDistinct(),
    index("default_user_limit_interaction_usage_hour_idx").on(table.hour),
  ],
);

/**
 * The billing receipt half of the totals above, split by the models the
 * receipts charged. A row with `issues` and no model counts the receipts with
 * those issues, so a reader can tell whether the spend includes estimates.
 */
export const defaultUserLimitReceiptUsageTable = pgTable(
  "default_user_limit_receipt_usage",
  {
    organizationId: text("organization_id").notNull(),
    userId: text("user_id").notNull(),
    hour: timestamp("hour", { mode: "date" }).notNull(),
    environmentId: uuid("environment_id"),
    model: text("model"),
    modelAliases: jsonb("model_aliases"),
    issues: jsonb("issues"),
    cost: numeric("cost").notNull().default("0"),
    inputTokens: bigint("input_tokens", { mode: "number" })
      .notNull()
      .default(0),
    outputTokens: bigint("output_tokens", { mode: "number" })
      .notNull()
      .default(0),
    receipts: integer("receipts").notNull().default(0),
  },
  (table) => [
    unique("default_user_limit_receipt_usage_key")
      .on(
        table.organizationId,
        table.userId,
        table.hour,
        table.environmentId,
        table.model,
        table.modelAliases,
        table.issues,
      )
      .nullsNotDistinct(),
    index("default_user_limit_receipt_usage_hour_idx").on(table.hour),
  ],
);

/**
 * Where the totals start. Written once, by the migration that added them, on a
 * database that already held calls: hours before `counted_from` are read from
 * raw rows. No row means the totals cover every hour.
 */
export const defaultUserLimitUsageStateTable = pgTable(
  "default_user_limit_usage_state",
  {
    id: integer("id").primaryKey(),
    countedFrom: timestamp("counted_from", { mode: "date" }).notNull(),
  },
);
