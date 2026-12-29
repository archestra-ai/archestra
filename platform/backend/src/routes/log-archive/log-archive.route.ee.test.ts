import {
  type Action,
  ADMIN_ROLE_NAME,
  MEMBER_ROLE_NAME,
  type Resource,
} from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { userHasPermission } from "@/auth/utils";
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import BlobProviderModel from "@/models/blob-provider";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import logArchiveRoutes from "./log-archive.routes.ee";

describe("log archive routes", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
    config.logArchive.afterDays = 35;
    config.enterpriseFeatures.core = true;
    app = await buildApp(
      () => user,
      () => organizationId,
    );
  });

  afterEach(async () => {
    await app.close();
  });

  test("starts with no provider and shows the deployment's archive age", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/organization/log-archive",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      blobProviderId: null,
      afterDays: 35,
      lastRunAt: null,
      lastRunStatus: null,
      lastRunError: null,
      archived: { interactions: 0, mcpToolCalls: 0 },
    });
  });

  test("picking a provider saves it and is audited as an organization change", async () => {
    const provider = await makeProvider(organizationId);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/log-archive",
      payload: { blobProviderId: provider },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().blobProviderId).toBe(provider);
    await drainBackgroundWork();
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: organizationId,
      action: "organization.log_archive_settings_updated" as never,
      limit: 10,
      offset: 0,
    });
    expect(data).toHaveLength(1);
    expect(data[0].after).toMatchObject({ blobProviderId: provider });

    const cleared = await app.inject({
      method: "PATCH",
      url: "/api/organization/log-archive",
      payload: { blobProviderId: null },
    });
    expect(cleared.json().blobProviderId).toBeNull();
  });

  test("picking a provider needs the enterprise license", async () => {
    const provider = await makeProvider(organizationId);
    config.enterpriseFeatures.core = false;
    enterpriseTier.setUserCountForTesting(9999);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/log-archive",
      payload: { blobProviderId: provider },
    });

    expect(response.statusCode).toBe(403);
  });

  test("members can't change it", async ({ makeUser, makeMember }) => {
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: MEMBER_ROLE_NAME });
    user = member;
    const provider = await makeProvider(organizationId);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/log-archive",
      payload: { blobProviderId: provider },
    });

    expect(response.statusCode).toBe(403);
  });
});

async function makeProvider(organizationId: string): Promise<string> {
  const row = await BlobProviderModel.create({
    organizationId,
    name: `bucket-${crypto.randomUUID()}`,
    config: {
      type: "s3",
      bucket: "archive",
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
  return row.id;
}

/** Real DB-backed RBAC from the endpoint permission map, plus the audit hook. */
async function buildApp(
  getUser: () => User,
  getOrganizationId: () => string,
): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    const user = getUser();
    const organizationId = getOrganizationId();
    Object.assign(request, { user, organizationId });
    const routeId = request.routeOptions.schema?.operationId;
    const required = routeId
      ? requiredEndpointPermissionsMap[
          routeId as keyof typeof requiredEndpointPermissionsMap
        ]
      : undefined;
    for (const [resource, actions] of Object.entries(required ?? {})) {
      for (const action of (actions ?? []) as Action[]) {
        if (
          !(await userHasPermission(
            user.id,
            organizationId,
            resource as Resource,
            action,
          ))
        ) {
          throw new ApiError(403, "Forbidden");
        }
      }
    }
  });
  registerAuditLogHook(app);
  await app.register(logArchiveRoutes);
  return app;
}
