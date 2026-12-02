import { eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import ModelPoolModel from "@/models/model-pool";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { resolveOauthClientProviderMappings } from "@/services/oauth-client-providers";
import { expect, test } from "@/test";
import { ensureAutoRouter } from "@/test/auto-routing";
import { useRouteTestApp } from "@/test/route-test-app";
import { grantRoleEverywhere } from "@/test/wildcard-grants";
import routes from "./oauth-client.routes";

const ctx = useRouteTestApp(routes);

test("enabling needs wildcard authority, unchanged automatic access survives rename, and disabling restores only explicit mappings", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "member" });
  const secret = await makeSecret();
  const explicit = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const automatic = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "gemini",
    isPrimary: true,
  });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Selected providers",
    providerApiKeys: [{ provider: "openai", providerApiKeyId: explicit.id }],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: oauthClient.name, scopes: ["llm:proxy"], ...payload },
    });
  expect((await update({ includeFutureProviders: true })).statusCode).toBe(403);
  expect(
    (
      await ManagedOauthClientModel.findById({
        id: oauthClient.id,
        organizationId: ctx.organizationId,
      })
    )?.includeFutureProviders,
  ).toBe(false);
  await grantRoleEverywhere({
    organizationId: ctx.organizationId,
    resource: "llmProviderApiKey",
    roleId: "member",
    actions: ["use"],
  });
  const enabled = await update({ includeFutureProviders: true });
  expect(enabled.statusCode, enabled.body).toBe(200);
  expect(
    (await resolveOauthClientProviderMappings(enabled.json())).map(
      (key) => key.providerApiKeyId,
    ),
  ).toEqual([explicit.id, automatic.id]);
  const policyKey = {
    organizationId: ctx.organizationId,
    resource: "llmProviderApiKey",
    scope: "*",
  } as const;
  const policy = await ResourcePermissionPolicyModel.find(policyKey);
  await ResourcePermissionPolicyModel.replace({
    ...policyKey,
    revision: policy?.revision ?? 0,
    grants: [],
  });
  const renamed = await update({ name: "Renamed automatic" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json().includeFutureProviders).toBe(true);
  expect((await update({ includeFutureProviders: true })).statusCode).toBe(200);
  const disabled = await update({ includeFutureProviders: false });
  expect(disabled.statusCode, disabled.body).toBe(200);
  expect(disabled.json().includeFutureProviders).toBe(false);
  expect(
    (await resolveOauthClientProviderMappings(disabled.json())).map(
      (key) => key.providerApiKeyId,
    ),
  ).toEqual([explicit.id]);
  expect((await update({ includeFutureProviders: true })).statusCode).toBe(403);
});

test("an automatic-only client may rename without mappings but disabling it requires selected keys", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Automatic only",
    includeFutureProviders: true,
    providerApiKeys: [],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: "Updated automatic", scopes: ["llm:proxy"], ...payload },
    });
  const renamed = await update({});
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json()).toMatchObject({
    includeFutureProviders: true,
    providerApiKeys: [],
  });
  expect((await update({ includeFutureProviders: false })).statusCode).toBe(
    400,
  );
  expect((await update({ scopes: ["mcp"] })).statusCode).toBe(400);
  const secret = await makeSecret();
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const selected = await update({
    includeFutureProviders: false,
    providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
  });
  expect(selected.statusCode, selected.body).toBe(200);
  expect(selected.json()).toMatchObject({
    includeFutureProviders: false,
    providerApiKeys: [{ providerApiKeyId: key.id }],
  });
});

test("provider mode changes produce non-secret audit diffs", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const secret = await makeSecret({ secret: { apiKey: "sk-audit-secret" } });
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Audited mode",
    providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
  });
  registerAuditLogHook(ctx.app);
  const response = await ctx.app.inject({
    method: "PUT",
    url: `/api/oauth-clients/${oauthClient.id}`,
    payload: {
      name: oauthClient.name,
      scopes: ["llm:proxy"],
      includeFutureProviders: true,
    },
  });
  expect(response.statusCode, response.body).toBe(200);
  await vi.waitFor(async () => {
    const audits = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, oauthClient.id));
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({
      action: "oauthClient.updated",
      before: { includeFutureProviders: false },
      after: { includeFutureProviders: true },
    });
    expect(JSON.stringify(audits)).not.toContain("sk-audit-secret");
  });
});

test("model pools are kept on the client and need permission to change", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  const member = await makeMember(ctx.user.id, ctx.organizationId, {
    role: "member",
  });
  const secret = await makeSecret();
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const pool = await ModelPoolModel.create({
    organizationId: ctx.organizationId,
    input: {
      name: "gpt-pool",
      members: [
        {
          providerApiKeyId: key.id,
          modelId: "gpt-4o",
          priority: 1,
          weight: 1,
          enabled: true,
        },
      ],
    },
  });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Pool client",
    providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: oauthClient.name, scopes: ["llm:proxy"], ...payload },
    });

  expect((await update({ modelPoolIds: [pool.id] })).statusCode).toBe(403);
  await db
    .update(schema.membersTable)
    .set({ role: "admin" })
    .where(eq(schema.membersTable.id, member.id));
  const granted = await update({ modelPoolIds: [pool.id] });
  expect(granted.statusCode, granted.body).toBe(200);
  expect(granted.json().modelPoolIds).toEqual([pool.id]);
  // Omitted on another edit, the pools stay.
  const renamed = await update({ name: "Renamed pool client" });
  expect(renamed.json().modelPoolIds).toEqual([pool.id]);
  expect(
    (await update({ modelPoolIds: [crypto.randomUUID()] })).statusCode,
  ).toBe(400);
});

test("auto routers are kept on the client and need permission to change", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  const member = await makeMember(ctx.user.id, ctx.organizationId, {
    role: "member",
  });
  const secret = await makeSecret();
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const router = await ensureAutoRouter(ctx.organizationId);
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Router client",
    providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: oauthClient.name, scopes: ["llm:proxy"], ...payload },
    });

  expect((await update({ autoRouterIds: [router.id] })).statusCode).toBe(403);
  await db
    .update(schema.membersTable)
    .set({ role: "admin" })
    .where(eq(schema.membersTable.id, member.id));
  const granted = await update({ autoRouterIds: [router.id] });
  expect(granted.statusCode, granted.body).toBe(200);
  expect(granted.json().autoRouterIds).toEqual([router.id]);
  // Omitted on another edit, the routers stay.
  const renamed = await update({ name: "Renamed router client" });
  expect(renamed.json().autoRouterIds).toEqual([router.id]);
  expect(
    (await update({ autoRouterIds: [crypto.randomUUID()] })).statusCode,
  ).toBe(400);
});

test("an icon is kept when an update omits it and cleared by null", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const secret = await makeSecret();
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Nightly evals",
    icon: "🧪",
    providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
  });
  expect(oauthClient.icon).toBe("🧪");
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: "Nightly evals", scopes: ["llm:proxy"], ...payload },
    });

  const renamed = await update({ name: "Evals" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json().icon).toBe("🧪");

  const changed = await update({ icon: "🤖" });
  expect(changed.json().icon).toBe("🤖");

  const cleared = await update({ icon: null });
  expect(cleared.statusCode, cleared.body).toBe(200);
  expect(cleared.json().icon).toBeNull();
});

test("an update applies the name and redirect URI rules to what changes, and keeps what was stored", async ({
  makeMember,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Taken",
    scopes: ["mcp"],
  });
  // Saved before the rules: a name another client has, and a redirect URI no
  // sign-in can use.
  await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Twin",
    scopes: ["mcp"],
  });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Twin",
    grantType: "authorization_code",
    scopes: ["mcp"],
    redirectUris: ["javascript:alert(1)"],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: {
        name: "Twin",
        scopes: ["mcp"],
        grantType: "authorization_code",
        redirectUris: ["javascript:alert(1)"],
        ...payload,
      },
    });

  const unchanged = await update({ scopes: ["mcp", "a2a"] });
  expect(unchanged.statusCode, unchanged.body).toBe(200);
  expect(unchanged.json()).toMatchObject({
    name: "Twin",
    redirectUris: ["javascript:alert(1)"],
  });

  const renamedOntoAnother = await update({ name: " taken " });
  expect(renamedOntoAnother.statusCode).toBe(409);
  expect(renamedOntoAnother.json().error.message).toBe(
    'An OAuth client named "Taken" already exists',
  );

  const blank = await update({ name: "   " });
  expect(blank.statusCode).toBe(400);
  expect(blank.json().error.message).toBe("Name is required");

  const newBadUri = await update({
    redirectUris: ["javascript:alert(1)", "data:text/html,x"],
  });
  expect(newBadUri.statusCode).toBe(400);
  expect(newBadUri.json().error.message).toBe(
    'Redirect URI "data:text/html,x" is not accepted. A redirect URI cannot start with data:.',
  );

  const fixed = await update({
    name: "Fixed",
    redirectUris: ["https://app.example.com/callback"],
  });
  expect(fixed.statusCode, fixed.body).toBe(200);
  expect(fixed.json()).toMatchObject({
    name: "Fixed",
    redirectUris: ["https://app.example.com/callback"],
  });
});

test("a client whose stored name is blank saves its other fields, and takes a real name when one is sent", async ({
  makeMember,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Taken",
    scopes: ["mcp"],
  });
  // Saved before the name rule: the API accepted a name of spaces.
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "   ",
    grantType: "authorization_code",
    scopes: ["mcp"],
    redirectUris: ["https://app.example.com/callback"],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: {
        name: "   ",
        scopes: ["mcp"],
        grantType: "authorization_code",
        redirectUris: ["https://app.example.com/callback"],
        ...payload,
      },
    });

  // The stored name sent back, as it is or trimmed, is left alone.
  const otherField = await update({ scopes: ["mcp", "a2a"] });
  expect(otherField.statusCode, otherField.body).toBe(200);
  expect(otherField.json()).toMatchObject({
    name: "   ",
    scopes: ["mcp", "a2a"],
  });
  const trimmed = await update({ name: "", icon: "🔑" });
  expect(trimmed.statusCode, trimmed.body).toBe(200);
  expect(trimmed.json()).toMatchObject({ name: "   ", icon: "🔑" });

  // A name that changes is held against the rule.
  const taken = await update({ name: "taken" });
  expect(taken.statusCode).toBe(409);
  expect(taken.json().error.message).toBe(
    'An OAuth client named "Taken" already exists',
  );
  const tooLong = await update({ name: "x".repeat(257) });
  expect(tooLong.statusCode).toBe(400);
  expect(tooLong.json().error.message).toBe(
    "Name must be at most 256 characters",
  );

  const named = await update({ name: "  Named at last " });
  expect(named.statusCode, named.body).toBe(200);
  expect(named.json().name).toBe("Named at last");
  // Once it has a name, a blank one is a change, and refused.
  const blankAgain = await update({ name: "   " });
  expect(blankAgain.statusCode).toBe(400);
  expect(blankAgain.json().error.message).toBe("Name is required");
});

test("an update still refuses a field the client does not have", async ({
  makeMember,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Strict",
    scopes: ["mcp"],
  });

  const response = await ctx.app.inject({
    method: "PUT",
    url: `/api/oauth-clients/${oauthClient.id}`,
    payload: { name: "Strict", scopes: ["mcp"], notAField: true },
  });

  expect(response.statusCode).toBe(400);
});
