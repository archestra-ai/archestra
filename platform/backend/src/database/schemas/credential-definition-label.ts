import { pgTable, primaryKey, timestamp, uuid } from "drizzle-orm/pg-core";
import labelKeyTable from "./label-key";
import labelValueTable from "./label-value";
import runtimeCredentialDefinitionsTable from "./runtime-credential-definition";

/**
 * Key/value labels attached to runtime credential definitions, at most one
 * value per key. They carry the lock for objects managed as code.
 */
const credentialDefinitionLabelsTable = pgTable(
  "credential_definition_labels",
  {
    credentialDefinitionId: uuid("credential_definition_id")
      .notNull()
      .references(() => runtimeCredentialDefinitionsTable.id, {
        onDelete: "cascade",
      }),
    keyId: uuid("key_id")
      .notNull()
      .references(() => labelKeyTable.id, { onDelete: "cascade" }),
    valueId: uuid("value_id")
      .notNull()
      .references(() => labelValueTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.credentialDefinitionId, table.keyId] }),
  ],
);

export default credentialDefinitionLabelsTable;
