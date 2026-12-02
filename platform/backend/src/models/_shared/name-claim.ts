/**
 * A name claim: what a save records in `resource_name_claims` to hold its name
 * against another save made at the same moment.
 *
 * Each resource's name check reads the rows and then writes, so two saves of
 * one name can both pass it. Saves that ran the check also write a normalized
 * comparison digest (`name_key`) into `resource_name_claims` inside the same
 * transaction; `resource_name_claims_name_key_uidx` refuses the second save.
 *
 * Existing resource tables stay untouched. Writers that do not pass a claim
 * (an earlier release, setup/bootstrap flows) write no claim row, and stale
 * claims left behind by direct updates or cascading deletes are evicted when
 * verified against the live resource row.
 */

import { createHash } from "node:crypto";
import { type RESOURCE_NAME_RULES, resourceNameKey } from "@archestra/shared";
import { and, eq, ne, sql } from "drizzle-orm";
import type { PgColumn } from "drizzle-orm/pg-core";
import { schema, type Transaction } from "@/database";

export type ResourceNameClaimKind =
  | keyof typeof RESOURCE_NAME_RULES
  | "providerKey";

/**
 * What `resource_name_claims.name_key` stores to hold `name`, or null for a
 * blank name, which holds nothing. `hashedScope` is the part of the scope of
 * uniqueness that is not a column of `resource_name_claims_name_key_uidx`.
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

/** Hashed scope components for a provider key within its organization. */
export function providerKeyNameClaimScope(params: {
  id?: string;
  provider: string;
  scope?: string | null;
  userId: string | null | undefined;
  baseUrl: string | null | undefined;
}): string[] {
  const ownerSlot =
    params.userId ??
    (params.scope === "personal" ? `ownerless:${params.id ?? ""}` : "");
  return [params.provider, ownerSlot, providerKeyBaseUrlKey(params.baseUrl)];
}

/**
 * Handed from a name check to the write: "take" when the check looked for a
 * conflict, the original spelling when the name still has the key it had, so it
 * was not checked. A write that gets none writes no claim.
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

/** Record a claim on insert when the caller ran the name check. */
export async function syncNameClaimOnInsert(
  tx: Transaction,
  params: {
    kind: ResourceNameClaimKind;
    resourceId: string;
    organizationId: string;
    name: string;
    claim: NameClaim | undefined;
    hashedScope?: readonly string[];
  },
): Promise<void> {
  if (!params.claim) return;
  await takeNameClaim(tx, params);
}

/**
 * Sync a row's claim on an update that touches its name (or Base URL).
 *
 * `"take"` reserves the new key (freeing any previous key held by this row).
 * `"keep"` (or an unchecked update) preserves an existing matching claim on
 * this row, clears any stale claim on this row, and never inserts a new claim
 * for legacy unclaimed rows.
 */
export async function syncNameClaimOnUpdate(
  tx: Transaction,
  params: {
    kind: ResourceNameClaimKind;
    resourceId: string;
    organizationId: string;
    name: string;
    claim: NameClaim | undefined;
    hashedScope?: readonly string[];
  },
): Promise<void> {
  if (params.claim === "take") {
    await takeNameClaim(tx, params);
    return;
  }
  const expectedKey = nameClaimKey(params.name, params.hashedScope);
  if (expectedKey === null) {
    await releaseNameClaim(tx, params);
    return;
  }
  await tx
    .delete(schema.resourceNameClaimsTable)
    .where(
      and(
        eq(schema.resourceNameClaimsTable.resourceKind, params.kind),
        eq(schema.resourceNameClaimsTable.resourceId, params.resourceId),
        ne(schema.resourceNameClaimsTable.nameKey, expectedKey),
      ),
    );
}

/** Remove a row's claim when the row is deleted. */
export async function releaseNameClaim(
  tx: Transaction,
  params: {
    kind: ResourceNameClaimKind;
    resourceId: string;
  },
): Promise<void> {
  await tx
    .delete(schema.resourceNameClaimsTable)
    .where(
      and(
        eq(schema.resourceNameClaimsTable.resourceKind, params.kind),
        eq(schema.resourceNameClaimsTable.resourceId, params.resourceId),
      ),
    );
}

// === Internal helpers

const NAME_KEY_VERSION = 2;

async function takeNameClaim(
  tx: Transaction,
  params: {
    kind: ResourceNameClaimKind;
    resourceId: string;
    organizationId: string;
    name: string;
    hashedScope?: readonly string[];
  },
): Promise<void> {
  const { kind, resourceId, organizationId, name, hashedScope } = params;
  const nameKey = nameClaimKey(name, hashedScope);
  if (nameKey === null) {
    await releaseNameClaim(tx, { kind, resourceId });
    return;
  }

  const [existing] = await tx
    .select({ resourceId: schema.resourceNameClaimsTable.resourceId })
    .from(schema.resourceNameClaimsTable)
    .where(
      and(
        eq(schema.resourceNameClaimsTable.organizationId, organizationId),
        eq(schema.resourceNameClaimsTable.resourceKind, kind),
        eq(schema.resourceNameClaimsTable.nameKey, nameKey),
      ),
    );

  if (
    existing &&
    existing.resourceId !== resourceId &&
    !(await isLiveNameClaimHolder(tx, {
      kind,
      resourceId: existing.resourceId,
      organizationId,
      nameKey,
    }))
  ) {
    await tx
      .delete(schema.resourceNameClaimsTable)
      .where(
        and(
          eq(schema.resourceNameClaimsTable.resourceKind, kind),
          eq(schema.resourceNameClaimsTable.resourceId, existing.resourceId),
          eq(schema.resourceNameClaimsTable.organizationId, organizationId),
          eq(schema.resourceNameClaimsTable.nameKey, nameKey),
        ),
      );
  }

  await tx
    .insert(schema.resourceNameClaimsTable)
    .values({
      resourceKind: kind,
      resourceId,
      organizationId,
      nameKey,
    })
    .onConflictDoUpdate({
      target: [
        schema.resourceNameClaimsTable.resourceKind,
        schema.resourceNameClaimsTable.resourceId,
      ],
      set: {
        organizationId,
        nameKey,
      },
    });
}

/**
 * Verify whether `resourceId` still exists in its resource table and still
 * holds `(organizationId, nameKey)`. Claims left behind by raw SQL updates,
 * older releases, or cascading deletes fail this check and are evicted.
 */
async function isLiveNameClaimHolder(
  tx: Transaction,
  params: {
    kind: ResourceNameClaimKind;
    resourceId: string;
    organizationId: string;
    nameKey: string;
  },
): Promise<boolean> {
  const live = await readLiveClaimSubject(tx, params.kind, params.resourceId);
  if (!live || live.organizationId !== params.organizationId) return false;
  return nameClaimKey(live.name, live.hashedScope) === params.nameKey;
}

async function readLiveClaimSubject(
  tx: Transaction,
  kind: ResourceNameClaimKind,
  resourceId: string,
): Promise<{
  organizationId: string;
  name: string;
  hashedScope?: readonly string[];
} | null> {
  switch (kind) {
    case "role": {
      const [row] = await tx
        .select({
          organizationId: schema.organizationRolesTable.organizationId,
          name: schema.organizationRolesTable.name,
        })
        .from(schema.organizationRolesTable)
        .where(eq(schema.organizationRolesTable.id, resourceId));
      return row ?? null;
    }
    case "team": {
      const [row] = await tx
        .select({
          organizationId: schema.teamsTable.organizationId,
          name: schema.teamsTable.name,
        })
        .from(schema.teamsTable)
        .where(eq(schema.teamsTable.id, resourceId));
      return row ?? null;
    }
    case "serviceAccount": {
      const [row] = await tx
        .select({
          organizationId: schema.serviceAccountsTable.organizationId,
          name: schema.serviceAccountsTable.name,
        })
        .from(schema.serviceAccountsTable)
        .where(sql`${schema.serviceAccountsTable.id}::text = ${resourceId}`);
      return row ?? null;
    }
    case "oauthClient": {
      const [row] = await tx
        .select({
          organizationId: sql<
            string | null
          >`${schema.oauthClientsTable.metadata}->>'organizationId'`,
          name: schema.oauthClientsTable.name,
        })
        .from(schema.oauthClientsTable)
        .where(
          and(
            eq(schema.oauthClientsTable.id, resourceId),
            sql`${schema.oauthClientsTable.metadata}->>'type' IN ('managed_oauth_client', 'llm_oauth_client', 'mcp_oauth_client')`,
          ),
        );
      if (!row?.organizationId) return null;
      return { organizationId: row.organizationId, name: row.name ?? "" };
    }
    case "environment": {
      const [row] = await tx
        .select({
          organizationId: schema.environmentsTable.organizationId,
          name: schema.environmentsTable.name,
        })
        .from(schema.environmentsTable)
        .where(sql`${schema.environmentsTable.id}::text = ${resourceId}`);
      return row ?? null;
    }
    case "credential": {
      const [row] = await tx
        .select({
          organizationId:
            schema.runtimeCredentialDefinitionsTable.organizationId,
          name: schema.runtimeCredentialDefinitionsTable.name,
        })
        .from(schema.runtimeCredentialDefinitionsTable)
        .where(
          sql`${schema.runtimeCredentialDefinitionsTable.id}::text = ${resourceId}`,
        );
      return row ?? null;
    }
    case "blobProvider": {
      const [row] = await tx
        .select({
          organizationId: schema.blobProvidersTable.organizationId,
          name: schema.blobProvidersTable.name,
        })
        .from(schema.blobProvidersTable)
        .where(sql`${schema.blobProvidersTable.id}::text = ${resourceId}`);
      return row ?? null;
    }
    case "providerKey": {
      const [row] = await tx
        .select({
          id: schema.llmProviderApiKeysTable.id,
          organizationId: schema.llmProviderApiKeysTable.organizationId,
          name: schema.llmProviderApiKeysTable.name,
          provider: schema.llmProviderApiKeysTable.provider,
          scope: schema.llmProviderApiKeysTable.scope,
          userId: schema.llmProviderApiKeysTable.userId,
          baseUrl: schema.llmProviderApiKeysTable.baseUrl,
        })
        .from(schema.llmProviderApiKeysTable)
        .where(sql`${schema.llmProviderApiKeysTable.id}::text = ${resourceId}`);
      if (!row) return null;
      return {
        organizationId: row.organizationId,
        name: row.name,
        hashedScope: providerKeyNameClaimScope(row),
      };
    }
  }
}
