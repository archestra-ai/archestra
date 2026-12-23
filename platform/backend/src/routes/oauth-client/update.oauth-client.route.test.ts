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

test("the A2A trace mode defaults to session, is kept when an update omits it, and needs the a2a scope", async ({
  makeMember,
  makeAgent,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const agent = await makeAgent({
    organizationId: ctx.organizationId,
    agentType: "agent",
  });
  const created = await ctx.app.inject({
    method: "POST",
    url: "/api/oauth-clients",
    payload: {
      name: "Orchestrator",
      scopes: ["a2a"],
      allowedGatewayIds: [agent.id],
    },
  });
  expect(created.statusCode, created.body).toBe(200);
  expect(created.json().a2aTraceMode).toBe("session");
  expect(
    await ManagedOauthClientModel.continuesCallerTrace(created.json().clientId),
  ).toBe(false);
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${created.json().id}`,
      payload: { name: "Orchestrator", scopes: ["a2a"], ...payload },
    });

  const optedIn = await update({ a2aTraceMode: "caller" });
  expect(optedIn.statusCode, optedIn.body).toBe(200);
  expect(optedIn.json().a2aTraceMode).toBe("caller");

  const renamed = await update({ name: "Orchestrator v2" });
  expect(renamed.json().a2aTraceMode).toBe("caller");
  expect(
    await ManagedOauthClientModel.continuesCallerTrace(created.json().clientId),
  ).toBe(true);

  const withoutA2a = await update({
    scopes: ["mcp"],
    a2aTraceMode: "caller",
  });
  expect(withoutA2a.statusCode, withoutA2a.body).toBe(400);
  expect(withoutA2a.json().error.message).toContain("requires the a2a scope");
});

test("a client keeping its model pools may drop its last provider key", async ({
  makeMember,
  makeSecret,
  makeLlmProviderApiKey,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
  const secret = await makeSecret();
  const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
    provider: "openai",
  });
  const pool = await ModelPoolModel.create({
    organizationId: ctx.organizationId,
    input: {
      name: "kept-pool",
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
    modelPoolIds: [pool.id],
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: { name: oauthClient.name, scopes: ["llm:proxy"], ...payload },
    });

  // The omitted pools stay on the client, so it still reaches the proxy.
  const dropped = await update({ providerApiKeys: [] });
  expect(dropped.statusCode, dropped.body).toBe(200);
  expect(dropped.json()).toMatchObject({
    providerApiKeys: [],
    modelPoolIds: [pool.id],
  });
  expect((await update({ modelPoolIds: [] })).statusCode).toBe(400);
});

test("removing or replacing a bound service account, or rotating its secret, needs the bound account's management", async ({
  makeMember,
  makeAgent,
  makeServiceAccount,
}) => {
  await makeMember(ctx.user.id, ctx.organizationId, { role: "member" });
  const agent = await makeAgent({
    organizationId: ctx.organizationId,
    agentType: "agent",
  });
  const bound = await makeServiceAccount(ctx.organizationId);
  const other = await makeServiceAccount(ctx.organizationId);
  const { oauthClient } = await ManagedOauthClientModel.create({
    organizationId: ctx.organizationId,
    authorId: ctx.user.id,
    name: "Bound client",
    scopes: ["a2a"],
    allowedGatewayIds: [agent.id],
    serviceAccountId: bound.id,
  });
  const update = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: `/api/oauth-clients/${oauthClient.id}`,
      payload: {
        name: "Bound client",
        scopes: ["a2a"],
        allowedGatewayIds: [agent.id],
        ...payload,
      },
    });
  const rotate = () =>
    ctx.app.inject({
      method: "POST",
      url: `/api/oauth-clients/${oauthClient.id}/rotate-secret`,
    });

  for (const response of [
    await update({ serviceAccountId: null }),
    await update({ serviceAccountId: other.id }),
    await rotate(),
  ])
    expect(response.statusCode, response.body).toBe(403);
  expect(
    (
      await ManagedOauthClientModel.findById({
        id: oauthClient.id,
        organizationId: ctx.organizationId,
      })
    )?.serviceAccountId,
  ).toBe(bound.id);
  const renamed = await update({ name: "Renamed bound client" });
  expect(renamed.statusCode, renamed.body).toBe(200);
  expect(renamed.json().serviceAccountId).toBe(bound.id);

  await grantRoleEverywhere({
    organizationId: ctx.organizationId,
    resource: "serviceAccount",
    roleId: "member",
    actions: ["update"],
  });
  const rotated = await rotate();
  expect(rotated.statusCode, rotated.body).toBe(200);
  expect(rotated.json().clientSecret).toEqual(expect.any(String));
  const unbound = await update({ serviceAccountId: null });
  expect(unbound.statusCode, unbound.body).toBe(200);
  expect(unbound.json().serviceAccountId).toBeNull();
});
