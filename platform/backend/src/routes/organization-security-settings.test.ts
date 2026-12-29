import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import BlobProviderModel from "@/models/blob-provider";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

vi.mock("@/auth");

import { hasPermission } from "@/auth";

describe("PATCH /api/organization/security-settings", () => {
  let app: FastifyInstanceWithZod;
  let adminUser: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue({ success: true, error: null });

    adminUser = await makeAdmin();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(adminUser.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { user: User; organizationId: string }
      ).user = adminUser;
      (
        request as typeof request & { user: User; organizationId: string }
      ).organizationId = organizationId;
    });

    registerAuditLogHook(app);
    const { default: organizationRoutes } = await import("./organization");
    await app.register(organizationRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const patch = (payload: Record<string, unknown>) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/security-settings",
      payload,
    });

  describe("fileStorageBlobProviderId", () => {
    const bucket = (organizationId: string) =>
      BlobProviderModel.create({
        organizationId,
        name: "files",
        config: {
          type: "s3",
          bucket: "files",
          region: "us-east-1",
          keyPrefix: "",
          endpoint: null,
          forcePathStyle: false,
          authMethod: "default_chain",
          roleArn: null,
          externalId: null,
        },
        secretId: null,
      });

    test("files go to the database until a blob provider is picked, and again after null", async () => {
      expect(
        await OrganizationModel.getFileStorageBlobProviderId(organizationId),
      ).toBeNull();
      const provider = await bucket(organizationId);

      const picked = await patch({ fileStorageBlobProviderId: provider.id });
      expect(picked.statusCode).toBe(200);
      expect(picked.json().fileStorageBlobProviderId).toBe(provider.id);

      const cleared = await patch({ fileStorageBlobProviderId: null });
      expect(cleared.statusCode).toBe(200);
      expect(
        await OrganizationModel.getFileStorageBlobProviderId(organizationId),
      ).toBeNull();
    });

    test("another organization's blob provider is not found", async ({
      makeOrganization,
    }) => {
      const foreign = await bucket((await makeOrganization()).id);

      const response = await patch({ fileStorageBlobProviderId: foreign.id });

      expect(response.statusCode).toBe(404);
      expect(
        await OrganizationModel.getFileStorageBlobProviderId(organizationId),
      ).toBeNull();
    });

    test("leaving it out keeps the current choice", async () => {
      const provider = await bucket(organizationId);
      await patch({ fileStorageBlobProviderId: provider.id });

      await patch({ allowChatFileUploads: false });

      expect(
        await OrganizationModel.getFileStorageBlobProviderId(organizationId),
      ).toBe(provider.id);
    });
  });

  test("uploads and the built-in browser default on, and administrators can disable and re-enable the browser", async () => {
    expect(
      (await OrganizationModel.getById(organizationId))?.allowChatFileUploads,
    ).toBe(true);
    expect(
      (await OrganizationModel.getById(organizationId))?.playwrightMcpEnabled,
    ).toBe(true);
    expect((await patch({ playwrightMcpEnabled: false })).statusCode).toBe(200);
    expect(
      (await OrganizationModel.getById(organizationId))?.playwrightMcpEnabled,
    ).toBe(false);
    expect(
      (await patch({ playwrightMcpEnabled: true })).json().playwrightMcpEnabled,
    ).toBe(true);
  });

  test("non-administrators cannot change browser policy even when allowed to update other settings", async ({
    makeUser,
    makeMember,
  }) => {
    adminUser = await makeUser();
    await makeMember(adminUser.id, organizationId, { role: "member" });
    expect((await patch({ playwrightMcpEnabled: false })).statusCode).toBe(403);
    expect(
      (await OrganizationModel.getById(organizationId))?.playwrightMcpEnabled,
    ).toBe(true);
    expect((await patch({ allowChatFileUploads: false })).statusCode).toBe(200);
  });

  test("LLM proxy requests need a platform credential until an admin opts out", async () => {
    expect(
      await OrganizationModel.allowsUnauthenticatedLlmProxyRequests(
        organizationId,
      ),
    ).toBe(false);

    const response = await patch({
      allowUnauthenticatedLlmProxyRequests: true,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().allowUnauthenticatedLlmProxyRequests).toBe(true);
    expect(
      await OrganizationModel.allowsUnauthenticatedLlmProxyRequests(
        organizationId,
      ),
    ).toBe(true);

    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data).toHaveLength(1);
      expect(data[0]).toMatchObject({
        action: "organization.security_settings_updated",
        outcome: "success",
        before: { allowUnauthenticatedLlmProxyRequests: false },
        after: { allowUnauthenticatedLlmProxyRequests: true },
      });
    });
  });

  test("media in logs is off by default, and an administrator can turn it on, audited", async () => {
    expect(await OrganizationModel.keepsMediaInLogs({ organizationId })).toBe(
      false,
    );

    const response = await patch({ keepMediaInLogs: true });

    expect(response.statusCode).toBe(200);
    expect(response.json().keepMediaInLogs).toBe(true);
    expect(await OrganizationModel.keepsMediaInLogs({ organizationId })).toBe(
      true,
    );
    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data[0]).toMatchObject({
        action: "organization.security_settings_updated",
        before: { keepMediaInLogs: false },
        after: { keepMediaInLogs: true },
      });
    });
  });

  test("blocking unpriced models is off by default, and an administrator can turn it on, audited", async () => {
    expect(
      (await OrganizationModel.getById(organizationId))?.blockUnpricedModels,
    ).toBe(false);

    const response = await patch({ blockUnpricedModels: true });

    expect(response.statusCode).toBe(200);
    expect(response.json().blockUnpricedModels).toBe(true);
    await vi.waitFor(async () => {
      const { data } = await AuditLogModel.findPaginated({
        organizationId,
        resourceType: "organization",
        limit: 10,
        offset: 0,
      });
      expect(data[0]).toMatchObject({
        action: "organization.security_settings_updated",
        before: { blockUnpricedModels: false },
        after: { blockUnpricedModels: true },
      });
    });
  });
});
