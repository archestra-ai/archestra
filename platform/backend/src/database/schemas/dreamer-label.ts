import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { DreamerLabelTarget, DreamerLabelValue } from "@/types/dreamer";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Dreamer: whether an insight, lesson or proposal is good or bad. One label
 * per item, shared by everyone who sees it: the last writer's stands.
 */
const dreamerLabelsTable = pgTable(
  "dreamer_labels",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    targetType: text("target_type").$type<DreamerLabelTarget>().notNull(),
    /** The insight, lesson or proposal, by `targetType`. */
    targetId: uuid("target_id").notNull(),
    label: text("label").$type<DreamerLabelValue>().notNull(),
    /** What is wrong with the item; never empty for `bad`. */
    feedback: text("feedback").notNull().default(""),
    /** Who set the label last. Nulled rather than cascaded. */
    userId: text("user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("dreamer_labels_org_target_uidx").on(
      table.organizationId,
      table.targetType,
      table.targetId,
    ),
  ],
);

export default dreamerLabelsTable;
