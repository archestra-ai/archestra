import { randomUUID } from "node:crypto";
import { ADMIN_ROLE_NAME, EDITOR_ROLE_NAME, RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { hasPermission } from "@/auth";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";
import type {
  ExternalConsultBackend,
  ExternalConsultRole,
} from "@/types/openappa-external-consults";
import routes from "./openappa-external-consults.routes";

describe("GET /api/openappa/external-consult-sources", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let caller: User;
  beforeEach(async ({ makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user: caller, organizationId });
    });
    app.addHook("preHandler", async (request) => {
      const required =
        requiredEndpointPermissionsMap[
          RouteId.GetOpenappaExternalConsultSources
        ];
      if (!required) throw new ApiError(403, "route not in permissions map");
      const { success } = await hasPermission(
        required,
        request.headers,
        undefined,
        { userId: caller.id, organizationId },
      );
      if (!success) throw new ApiError(403, "Forbidden");
    });
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  const sources = async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/openappa/external-consult-sources",
    });
    return { status: response.statusCode, body: response.json() };
  };

  test("lists each consulted external once, by name, with the role and backend it was asked in", async ({
    makeUser,
    makeMember,
    makeOrganization,
  }) => {
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
    await seedConsult({ organizationId, externalName: "github" });
    await seedConsult({ organizationId, externalName: "github" });
    await seedConsult({
      organizationId,
      externalName: "archestra.llm-annotator",
      role: "annotator",
      backend: "archestra",
    });
    await seedConsult({
      organizationId,
      externalName: "approve",
      role: "authority",
      backend: "hitl",
    });
    // Another organization's externals stay out.
    const other = await makeOrganization();
    await seedConsult({ organizationId: other.id, externalName: "elsewhere" });

    const { status, body } = await sources();
    expect(status).toBe(200);
    expect(body.data).toEqual([
      { externalName: "approve", role: "authority", backend: "hitl" },
      {
        externalName: "archestra.llm-annotator",
        role: "annotator",
        backend: "archestra",
      },
      { externalName: "github", role: "context_provider", backend: "url" },
    ]);
  });

  test("without guardrailsLog:admin a reader sees only the externals of their own sessions", async ({
    makeUser,
    makeMember,
  }) => {
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: EDITOR_ROLE_NAME });
    await seedConsult({
      organizationId,
      externalName: "mine",
      callerId: `user:${caller.id}`,
    });
    await seedConsult({ organizationId, externalName: "theirs" });

    const { body } = await sources();
    expect(
      body.data.map((row: { externalName: string }) => row.externalName),
    ).toEqual(["mine"]);
  });

  test("lists only the externals consulted in the last 30 days", async ({
    makeUser,
    makeMember,
  }) => {
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: ADMIN_ROLE_NAME });
    await seedConsult({ organizationId, externalName: "recent", daysAgo: 29 });
    await seedConsult({ organizationId, externalName: "stale", daysAgo: 31 });

    const { body } = await sources();
    expect(
      body.data.map((row: { externalName: string }) => row.externalName),
    ).toEqual(["recent"]);
  });

  test("needs guardrailsLog:read", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const role = await makeCustomRole(organizationId, {
      permission: { log: ["read", "admin"] },
    });
    caller = await makeUser();
    await makeMember(caller.id, organizationId, { role: role.role });

    expect((await sources()).status).toBe(403);
  });
});

async function seedConsult(params: {
  organizationId: string;
  externalName: string;
  role?: ExternalConsultRole;
  backend?: ExternalConsultBackend;
  callerId?: string;
  daysAgo?: number;
}) {
  const createdAt = new Date(
    Date.now() - (params.daysAgo ?? 0) * 24 * 60 * 60 * 1000,
  );
  await db.insert(schema.openappaExternalConsultsTable).values({
    id: randomUUID(),
    organizationId: params.organizationId,
    sessionId: "session",
    callerId: params.callerId ?? "user:someone-else",
    createdAt,
    startedAt: createdAt,
    durationMs: 12,
    role: params.role ?? "context_provider",
    externalName: params.externalName,
    backend: params.backend ?? "url",
    request: { version: 1 },
    outcome: "answered",
    answer: { verdict: "ok" },
    rawResponse: null,
    httpStatus: 200,
    diagnostics: null,
    root: "root",
    trajectory: "trajectory",
    callId: randomUUID(),
  });
}
