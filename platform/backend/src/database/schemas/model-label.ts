import {
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import labelKeyTable from "./label-key";
import labelValueTable from "./label-value";
import modelsTable from "./model";
import organizationsTable from "./organization";

/**
 * Key/value labels attached to models.
 *
 * The model catalog is shared by the whole deployment, but its labels are not:
 * each organization labels a model for itself, so one organization's labels
 * (the IaC lock's among them) never reach another. (modelId, organizationId,
 * key_id) is unique, so within an organization a model carries at most one
 * value per key. It is a unique index, not a primary key: drizzle-kit emits a
 * changed composite primary key before the column it gains. Keys and values live in the shared
 * `label_keys`/`label_values` tables.
 */
const modelLabelsTable = pgTable(
  "model_labels",
  {
    modelId: uuid("model_id")
      .notNull()
      .references(() => modelsTable.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    keyId: uuid("key_id")
      .notNull()
      .references(() => labelKeyTable.id, { onDelete: "cascade" }),
    valueId: uuid("value_id")
      .notNull()
      .references(() => labelValueTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("model_labels_model_organization_key_idx").on(
      table.modelId,
      table.organizationId,
      table.keyId,
    ),
    index("model_labels_organization_id_idx").on(table.organizationId),
  ],
);

export default modelLabelsTable;
