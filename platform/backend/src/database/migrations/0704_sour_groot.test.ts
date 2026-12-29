// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import fs from "node:fs";
import path from "node:path";
import { and, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import ServiceAccountModel from "@/models/service-account";
import { describe, expect, test } from "@/test";

const migration = fs.readFileSync(
  path.join(__dirname, "0704_sour_groot.sql"),
  "utf8",
);

/**
 * The migration's backfill: providers for the issuers credentials name, then
 * each credential pointed at its own. The test database already has the
 * columns, so a credential starts on a placeholder provider.
 */
async function runBackfill() {
  for (const statement of migration.split("--> statement-breakpoint")) {
    if (
      statement.includes('INSERT INTO "workload_identity_providers"') ||
      statement.includes('SET "provider_id"')
    )
      await db.execute(sql.raw(statement));
  }
}

const GITHUB = "https://token.actions.githubusercontent.com";
const CLUSTER = "https://oidc.cluster.acme.example";

describe("workload identity providers from existing federated credentials", () => {
  test("a well-known issuer gets its usual name, any other its host, and both kinds of credential trust it", async ({
    makeOrganization,
    makeUser,
    makeWorkloadIdentityProvider,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const author = await makeUser();
    const placeholder = await makeWorkloadIdentityProvider(organizationId, {
      issuer: "https://placeholder.example",
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId,
      name: "terraform",
      role: "member",
      createdBy: null,
    });
    const { oauthClient } = await ManagedOauthClientModel.create({
      organizationId,
      name: "evals",
      scopes: ["mcp"],
      authorId: author.id,
    });
    const common = {
      organizationId,
      providerId: placeholder.id,
      audience: "https://archestra.example.com",
      claimConditions: {},
    };
    const [saCredential] = await db
      .insert(schema.serviceAccountFederatedCredentialsTable)
      .values({
        ...common,
        serviceAccountId: serviceAccount.id,
        name: "infra",
        issuer: GITHUB,
        subject: "repo:acme/infra:ref:refs/heads/main",
      })
      .returning();
    await db.insert(schema.oauthClientFederatedCredentialsTable).values([
      {
        ...common,
        oauthClientId: oauthClient.id,
        name: "nightly evals",
        issuer: GITHUB,
        subject: "repo:acme/evals:ref:refs/heads/main",
      },
      {
        ...common,
        oauthClientId: oauthClient.id,
        name: "cluster job",
        issuer: CLUSTER,
        subject: "system:serviceaccount:evals:runner",
      },
    ]);

    await runBackfill();

    const providers = await db
      .select()
      .from(schema.workloadIdentityProvidersTable)
      .where(
        and(
          eq(
            schema.workloadIdentityProvidersTable.organizationId,
            organizationId,
          ),
          eq(
            schema.workloadIdentityProvidersTable.keySource,
            "issuer_metadata",
          ),
        ),
      );
    const byIssuer = Object.fromEntries(
      providers.map((provider) => [provider.issuer, provider]),
    );
    expect(byIssuer[GITHUB]?.name).toBe("GitHub Actions");
    expect(byIssuer[CLUSTER]?.name).toBe("oidc.cluster.acme.example");

    const [sa] = await db
      .select()
      .from(schema.serviceAccountFederatedCredentialsTable)
      .where(
        eq(schema.serviceAccountFederatedCredentialsTable.id, saCredential.id),
      );
    expect(sa.providerId).toBe(byIssuer[GITHUB]?.id);
    const clients = await db
      .select()
      .from(schema.oauthClientFederatedCredentialsTable)
      .where(
        eq(
          schema.oauthClientFederatedCredentialsTable.oauthClientId,
          oauthClient.id,
        ),
      );
    expect(
      Object.fromEntries(clients.map((row) => [row.name, row.providerId])),
    ).toEqual({
      "nightly evals": byIssuer[GITHUB]?.id,
      "cluster job": byIssuer[CLUSTER]?.id,
    });
  });
});
