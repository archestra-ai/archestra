/**
 * A name claim: what a row stores to hold its name against another save made
 * at the same moment.
 *
 * The name check of a resource reads the rows and then writes, so two saves of
 * one name can both pass it. A save that ran the check therefore writes, with
 * the name, a digest of the name's comparison key (`name_key`) and the exact
 * name the digest was computed from (`name_key_source`). A partial unique index
 * per table covers a row only while `name_key_source` equals `name`, so the
 * second of two such saves is refused by the database.
 *
 * The key is computed here and nowhere else: PostgreSQL only compares stored
 * bytes. A writer that does not know the columns (an earlier release, a system
 * flow) writes no claim. When it renames a row, a trigger clears the old
 * claim so a later rename back cannot reactivate it.
 */

import { createHash } from "node:crypto";
import { resourceNameKey } from "@archestra/shared";
import { eq, type SQL, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";

/**
 * What a row stores in `name_key` to hold `name`, or null for a blank name,
 * which holds nothing. `hashedScope` is the part of the scope of uniqueness
 * that is not a column of the index.
 *
 * @public — the tests pin the stored format and compare each stored key with it
 */
export function nameClaimKey(
  name: string,
  hashedScope: readonly string[] = [],
): string | null {
  const key = resourceNameKey(name);
  if (key === "") return null;
  const digest = createHash("sha256")
    .update(JSON.stringify([...hashedScope, key]))
    .digest("hex");
  return `v${NAME_KEY_VERSION}:${digest}`;
}

/** A provider key's Base URL as its name check compares it. */
export function providerKeyBaseUrlKey(
  baseUrl: string | null | undefined,
): string {
  return (baseUrl ?? "").trim().replace(/\/+$/, "");
}

/**
 * Handed from a name check to the write: "take" when the check looked for a
 * conflict, the original spelling when the name still has the key it had, so it was not
 * checked. A write that gets none leaves the claim columns alone.
 */
export type NameClaim = "take" | { keep: string };

export function nameClaimAfterCheck(
  check: { checked: true } | { checked: false; storedName: string },
): NameClaim {
  return check.checked ? "take" : { keep: check.storedName };
}

/** A grandfathered spelling may only be written back to the row it was read from. */
export function keptNameCondition(
  column: PgColumn,
  claim: NameClaim | undefined,
) {
  return typeof claim === "object" ? eq(column, claim.keep) : undefined;
}

/** The claim columns of an insert. Empty without a claim: they stay NULL. */
export function nameClaimForInsert(params: {
  name: string;
  claim: NameClaim | undefined;
  hashedScope?: readonly string[];
}): { nameKey?: string | null; nameKeySource?: string | null } {
  if (!params.claim) return {};
  return taken(params.name, params.hashedScope);
}

/**
 * The claim columns of an update that sets `name`. Empty without a claim: if
 * the name then changes, the stored claim stops counting by itself.
 *
 * "keep" never writes a new key, so it can never be refused by the index: a
 * row that holds the claim of this name keeps it under the new spelling, and
 * any other row ends with none (one saved before the rule, or renamed since
 * the check by another writer). The database decides which on the row as it
 * is when it writes.
 */
export function nameClaimForRename(params: {
  columns: { name: PgColumn; nameKey: PgColumn; nameKeySource: PgColumn };
  name: string;
  claim: NameClaim | undefined;
  hashedScope?: readonly string[];
}): {
  nameKey?: string | null | SQL;
  nameKeySource?: string | null | SQL;
} {
  const { columns, name, claim } = params;
  if (!claim) return {};
  if (claim === "take") return taken(name, params.hashedScope);
  const key = nameClaimKey(name, params.hashedScope);
  const holdsIt = sql`${columns.nameKeySource} = ${columns.name} and ${columns.nameKey} = ${key}::text`;
  return {
    nameKey: sql`case when ${holdsIt} then ${columns.nameKey} end`,
    nameKeySource: sql`case when ${holdsIt} then ${name}::text end`,
  };
}

/**
 * A provider key's claim on insert. The Base URL is part of the scope, so its
 * normalized form is in the digest and the exact value is stored beside it.
 */
export function providerKeyNameClaimForInsert(params: {
  name: string;
  baseUrl: string | null | undefined;
  claim: NameClaim | undefined;
}): ProviderKeyClaimColumns<never> {
  if (!params.claim) return {};
  return providerKeyTaken(params.name, params.baseUrl ?? null);
}

/**
 * A provider key's claim on an update that sets its name or its Base URL.
 * `name` and `baseUrl` are what the row will hold after the update.
 */
export function providerKeyNameClaimForUpdate(params: {
  columns: {
    name: PgColumn;
    baseUrl: PgColumn;
    nameKey: PgColumn;
    nameKeySource: PgColumn;
    nameKeyBaseUrlSource: PgColumn;
  };
  name: string;
  baseUrl: string | null;
  claim: NameClaim | undefined;
}): ProviderKeyClaimColumns<SQL> {
  const { columns, name, baseUrl, claim } = params;
  if (!claim) return {};
  if (claim === "take") return providerKeyTaken(name, baseUrl);
  const key = nameClaimKey(name, [providerKeyBaseUrlKey(baseUrl)]);
  const holdsIt = sql`${columns.nameKeySource} = ${columns.name} and ${columns.nameKeyBaseUrlSource} is not distinct from ${columns.baseUrl} and ${columns.nameKey} = ${key}::text`;
  return {
    nameKey: sql`case when ${holdsIt} then ${columns.nameKey} end`,
    nameKeySource: sql`case when ${holdsIt} then ${name}::text end`,
    nameKeyBaseUrlSource: sql`case when ${holdsIt} then ${baseUrl}::text end`,
  };
}

/** The claim columns, which are server-side bookkeeping and never leave the server. */
const NAME_CLAIM_COLUMNS = [
  "nameKey",
  "nameKeySource",
  "nameKeyBaseUrlSource",
] as const;

/** A row without its claim columns, for audit snapshots. */
export function withoutNameClaim<Row extends object>(
  row: Row,
): Omit<Row, (typeof NAME_CLAIM_COLUMNS)[number]> {
  const copy = { ...row } as Record<string, unknown>;
  for (const column of NAME_CLAIM_COLUMNS) delete copy[column];
  return copy as Omit<Row, (typeof NAME_CLAIM_COLUMNS)[number]>;
}

// === Internal helpers

/**
 * Raise when `resourceNameKey`, or a resource's hashed scope, would give a
 * stored name another key. Keys of two versions are never equal, so rows saved
 * under the old rule are covered by the name check alone until they are next
 * renamed, and no migration is needed.
 */
const NAME_KEY_VERSION = 2;

type ProviderKeyClaimColumns<Expression> = {
  nameKey?: string | null | Expression;
  nameKeySource?: string | null | Expression;
  nameKeyBaseUrlSource?: string | null | Expression;
};

/** A blank name holds nothing, so both columns are NULL. */
function taken(
  name: string,
  hashedScope: readonly string[] | undefined,
): { nameKey: string | null; nameKeySource: string | null } {
  const nameKey = nameClaimKey(name, hashedScope);
  return { nameKey, nameKeySource: nameKey === null ? null : name };
}

function providerKeyTaken(
  name: string,
  baseUrl: string | null,
): {
  nameKey: string | null;
  nameKeySource: string | null;
  nameKeyBaseUrlSource: string | null;
} {
  const nameKey = nameClaimKey(name, [providerKeyBaseUrlKey(baseUrl)]);
  return nameKey === null
    ? { nameKey: null, nameKeySource: null, nameKeyBaseUrlSource: null }
    : { nameKey, nameKeySource: name, nameKeyBaseUrlSource: baseUrl };
}
