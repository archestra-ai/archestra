import { getTableName, sql } from "drizzle-orm";
import { getTableConfig, PgDialect, type PgTable } from "drizzle-orm/pg-core";
import db, { schema } from "@/database";
import { beforeEach, describe, expect, test } from "@/test";
import { resourceNameClaimsMigration as migration } from "@/test/resource-name-claims-migration";
import {
  InsertLlmProviderApiKeySchema,
  InsertOrganizationRoleSchema,
  InsertServiceAccountSchema,
  InsertTeamSchema,
  PublicBlobProviderSchema,
  ReadEnvironmentSchema,
  SelectBlobProviderSchema,
  SelectEnvironmentSchema,
  SelectLlmProviderApiKeySchema,
  SelectRuntimeCredentialDefinitionSchema,
  SelectServiceAccountSchema,
  SelectTeamSchema,
  UpdateLlmProviderApiKeySchema,
  UpdateOrganizationRoleSchema,
  UpdateRuntimeCredentialDefinitionSchema,
  UpdateTeamSchema,
} from "@/types";

/** The eight tables that take a name claim, with the index each one gets. */
const CLAIMED_TABLES: Array<{
  table: PgTable;
  /** The index as PostgreSQL describes it once the migration has run. */
  indexDefinition: string;
}> = [
  {
    table: schema.organizationRolesTable,
    indexDefinition:
      "CREATE UNIQUE INDEX organization_role_name_key_uidx ON public.organization_role USING btree (organization_id, name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.teamsTable,
    indexDefinition:
      "CREATE UNIQUE INDEX team_name_key_uidx ON public.team USING btree (organization_id, name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.serviceAccountsTable,
    indexDefinition:
      "CREATE UNIQUE INDEX service_accounts_name_key_uidx ON public.service_accounts USING btree (organization_id, name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.oauthClientsTable,
    indexDefinition:
      "CREATE UNIQUE INDEX oauth_client_name_key_uidx ON public.oauth_client USING btree (name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.environmentsTable,
    indexDefinition:
      "CREATE UNIQUE INDEX environments_name_key_uidx ON public.environments USING btree (organization_id, name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.runtimeCredentialDefinitionsTable,
    indexDefinition:
      "CREATE UNIQUE INDEX credential_definitions_name_key_uidx ON public.credential_definitions USING btree (organization_id, name_key) WHERE (name_key_source = name)",
  },
  {
    table: schema.blobProvidersTable,
    indexDefinition:
      "CREATE UNIQUE INDEX blob_providers_name_key_uidx ON public.blob_providers USING btree (organization_id, name_key) WHERE (name_key_source = (name)::text)",
  },
  {
    table: schema.llmProviderApiKeysTable,
    indexDefinition:
      "CREATE UNIQUE INDEX chat_api_keys_name_key_uidx ON public.chat_api_keys USING btree (organization_id, provider, COALESCE(user_id, ''::text), name_key) WHERE ((name_key_source = name) AND (NOT (name_key_base_url_source IS DISTINCT FROM base_url)))",
  },
];

const CLAIM_COLUMNS = [
  "name_key",
  "name_key_source",
  "name_key_base_url_source",
];

const tableNames = CLAIMED_TABLES.map(({ table }) => getTableName(table));

/**
 * The migration's own statements. PGlite cannot build an index concurrently,
 * and the test connection has no batch transaction to leave and reopen, so
 * the transaction and lock-timeout statements are left out.
 */
async function migrate() {
  for (const part of migration.split("--> statement-breakpoint")) {
    const statement = part.replace(/^\s*--[^\n]*\n/gm, "").trim();
    if (
      !/^(ALTER TABLE|CREATE UNIQUE INDEX|CREATE OR REPLACE|DO)\b/.test(
        statement,
      )
    )
      continue;
    await db.execute(sql.raw(statement.replace(/\bCONCURRENTLY\s+/, "")));
  }
}

/** The schema as an installation has it before this migration. */
async function removeClaimSchema() {
  for (const name of tableNames) {
    await db.execute(
      sql.raw(`DROP TRIGGER IF EXISTS clear_stale_name_claim ON "${name}"`),
    );
    await db.execute(sql.raw(`DROP INDEX IF EXISTS "${name}_name_key_uidx"`));
    for (const column of CLAIM_COLUMNS) {
      await db.execute(
        sql.raw(`ALTER TABLE "${name}" DROP COLUMN IF EXISTS "${column}"`),
      );
    }
  }
}

/**
 * Names an installation can hold today: exact repeats where no index stops
 * them, repeats that differ in case only, a blank name, untrimmed names.
 */
async function seedNamesSavedBeforeTheRule(organizationId: string) {
  const org = sql`${organizationId}`;
  await db.execute(sql`
    INSERT INTO team (id, name, organization_id, created_at, updated_at) VALUES
      ('t1', 'M Team 01', ${org}, now(), now()),
      ('t2', 'M Team 01', ${org}, now(), now()),
      ('t3', 'm team 01', ${org}, now(), now()),
      ('t4', '', ${org}, now(), now()),
      ('t5', '  Padded  ', ${org}, now(), now())`);
  await db.execute(sql`
    INSERT INTO organization_role (id, organization_id, role, name, permission) VALUES
      ('r1', ${org}, 'ops', 'Ops', '{}'),
      ('r2', ${org}, 'ops_2', 'ops', '{}'),
      ('r3', ${org}, 'padded', ' Padded ', '{}')`);
  await db.execute(sql`
    INSERT INTO service_accounts (organization_id, name, role) VALUES
      (${org}, 'Deploy bot', 'member'),
      (${org}, 'deploy BOT', 'member')`);
  await db.execute(sql`
    INSERT INTO oauth_client (id, client_id, name, redirect_uris, metadata) VALUES
      ('c1', 'client-1', 'M OAuth 1', '{}', ${JSON.stringify({ organizationId })}::jsonb),
      ('c2', 'client-2', 'M OAuth 1', '{}', ${JSON.stringify({ organizationId })}::jsonb),
      ('c3', 'client-3', '', '{}', ${JSON.stringify({ organizationId })}::jsonb),
      ('c4', 'client-4', NULL, '{}', NULL)`);
  await db.execute(sql`
    INSERT INTO environments (organization_id, name) VALUES
      (${org}, 'Default'), (${org}, 'default'), (${org}, 'Staging ')`);
  await db.execute(sql`
    INSERT INTO credential_definitions (organization_id, key, name) VALUES
      (${org}, 'deploy-key', 'Deploy key'),
      (${org}, 'deploy-key-2', 'Deploy key')`);
  await db.execute(sql`
    INSERT INTO blob_providers (organization_id, name, type, config) VALUES
      (${org}, 'Exports', 's3', '{}'), (${org}, 'EXPORTS', 's3', '{}')`);
  await db.execute(sql`
    INSERT INTO chat_api_keys (organization_id, name, provider, base_url) VALUES
      (${org}, 'Shared key', 'openai', NULL),
      (${org}, 'Shared key', 'openai', NULL),
      (${org}, 'shared KEY', 'openai', 'https://example.test/v1/')`);
}

/** Every row of the eight tables, as an order-independent list of id and name. */
async function storedNames(): Promise<string[]> {
  const rows: string[] = [];
  for (const name of tableNames) {
    const result = await db.execute(
      sql.raw(`SELECT id::text AS id, name FROM "${name}"`),
    );
    for (const row of result.rows) {
      rows.push(`${name}/${row.id}/${JSON.stringify(row.name)}`);
    }
  }
  return rows.sort();
}

async function rowsHoldingAClaim(): Promise<number> {
  let total = 0;
  for (const name of tableNames) {
    const result = await db.execute(
      sql.raw(
        `SELECT count(*)::int AS claimed FROM "${name}" WHERE name_key IS NOT NULL OR name_key_source IS NOT NULL`,
      ),
    );
    total += Number(result.rows[0]?.claimed);
  }
  return total;
}

async function nameIndexes(): Promise<
  Array<{ definition: string; valid: boolean }>
> {
  const result = await db.execute(sql`
    SELECT pg_get_indexdef(i.indexrelid) AS definition, i.indisvalid AS valid
    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid
    WHERE c.relname LIKE '%\\_name\\_key\\_uidx'
    ORDER BY c.relname`);
  return result.rows.map((row) => ({
    definition: String(row.definition),
    valid: row.valid === true,
  }));
}

describe("adding name claims to an installation that already has names", () => {
  beforeEach(async () => {
    await removeClaimSchema();
  });

  test("keeps every row and every name, and leaves no row holding a claim", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await seedNamesSavedBeforeTheRule(org.id);
    const before = await storedNames();
    expect(before).toHaveLength(24);

    await migrate();

    expect(await storedNames()).toEqual(before);
    expect(await rowsHoldingAClaim()).toBe(0);
    expect(await nameIndexes()).toEqual(
      CLAIMED_TABLES.map(({ indexDefinition }) => ({
        definition: indexDefinition,
        valid: true,
      })).sort((a, b) => a.definition.localeCompare(b.definition)),
    );
  });

  test("can be run again on a database that already has the columns and indexes", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await seedNamesSavedBeforeTheRule(org.id);
    await migrate();
    const afterFirstRun = await storedNames();

    await migrate();

    expect(await storedNames()).toEqual(afterFirstRun);
    expect(await nameIndexes()).toHaveLength(CLAIMED_TABLES.length);
  });

  test("a row an earlier release writes or renames is never held by an index", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await migrate();
    const organizationId = sql`${org.id}`;
    // A new release claimed the name; an earlier release knows no claim.
    await db.execute(sql`
      INSERT INTO team (id, name, organization_id, created_at, updated_at, name_key, name_key_source)
      VALUES ('claimed', 'Ops', ${organizationId}, now(), now(), 'v1:ops', 'Ops')`);

    // Its insert of the same name is not refused,
    await db.execute(sql`
      INSERT INTO team (id, name, organization_id, created_at, updated_at)
      VALUES ('legacy', 'Ops', ${organizationId}, now(), now())`);
    // and its rename of the claimed row lets the claim go by itself.
    await db.execute(
      sql`UPDATE team SET name = 'Platform' WHERE id = 'claimed'`,
    );
    await db.execute(sql`
      INSERT INTO team (id, name, organization_id, created_at, updated_at, name_key, name_key_source)
      VALUES ('next', 'Ops', ${organizationId}, now(), now(), 'v1:ops', 'Ops')`);

    // Going back to its original spelling cannot revive the earlier claim.
    await db.execute(sql`UPDATE team SET name = 'Ops' WHERE id = 'claimed'`);
    expect(
      (await db.execute(sql`SELECT name_key FROM team WHERE id = 'claimed'`))
        .rows[0].name_key,
    ).toBeNull();

    // Two rows that both claim one name are what the index refuses.
    await expect(
      db.execute(sql`
        INSERT INTO team (id, name, organization_id, created_at, updated_at, name_key, name_key_source)
        VALUES ('second', 'ops', ${organizationId}, now(), now(), 'v1:ops', 'ops')`),
    ).rejects.toMatchObject({
      cause: expect.objectContaining({ constraint: "team_name_key_uidx" }),
    });
  });
});

// The migration text is finished by hand (it builds the indexes concurrently),
// so nothing else compares it with what the Drizzle schema declares.
describe("the name claim indexes in the Drizzle schema", () => {
  const dialect = new PgDialect();

  test.for(CLAIMED_TABLES)("$indexDefinition", ({ table, indexDefinition }) => {
    const name = getTableName(table);
    const index = getTableConfig(table).indexes.find(
      (candidate) => candidate.config.name === `${name}_name_key_uidx`,
    );

    expect(index?.config.unique).toBe(true);
    const where = index?.config.where
      ? dialect.sqlToQuery(index.config.where).sql
      : "";
    // The same predicate the database reports, before PostgreSQL rewrites it.
    expect(where.replaceAll(`"${name}".`, "").replaceAll('"', "")).toBe(
      name === "chat_api_keys"
        ? "name_key_source = name AND name_key_base_url_source IS NOT DISTINCT FROM base_url"
        : "name_key_source = name",
    );
    // Names are compared by a key the application computes. An index that
    // folds or trims a name in SQL would disagree with it for some scripts.
    expect(indexDefinition).not.toMatch(/lower\(|normalize\(|btrim\(|regexp/i);
  });
});

// The request and response schemas of these tables are derived from the
// Drizzle tables, so a new column joins the API unless it is left out. A
// claim a client could read or send would no longer be the server's.
describe("the name claim columns stay out of the API", () => {
  test.for(
    Object.entries({
      SelectTeamSchema,
      InsertTeamSchema,
      UpdateTeamSchema,
      InsertOrganizationRoleSchema,
      UpdateOrganizationRoleSchema,
      SelectServiceAccountSchema,
      InsertServiceAccountSchema,
      SelectEnvironmentSchema,
      ReadEnvironmentSchema,
      SelectRuntimeCredentialDefinitionSchema,
      UpdateRuntimeCredentialDefinitionSchema,
      SelectBlobProviderSchema,
      PublicBlobProviderSchema,
      SelectLlmProviderApiKeySchema,
      InsertLlmProviderApiKeySchema,
      UpdateLlmProviderApiKeySchema,
    }),
  )("%s", ([, apiSchema]) => {
    const fields = Object.keys(apiSchema.shape);
    expect(fields).toContain("name");
    expect(fields.filter((field) => field.startsWith("nameKey"))).toEqual([]);
  });
});
