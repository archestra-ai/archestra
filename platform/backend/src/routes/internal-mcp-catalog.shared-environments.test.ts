import { topResourcePermissionPreset } from "@archestra/shared";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { InternalMcpCatalogModel } from "@/models";
import InternalMcpCatalogSharedEnvironmentModel from "@/models/internal-mcp-catalog-shared-environment";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { createEnvironment } from "@/services/environments/environment";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  createRestrictedEnvironment,
  grantEnvironmentUse,
} from "@/test/environments";
import type { User } from "@/types";

/**
 * Sharing an MCP server with further environments through
 * POST and PUT /api/internal_mcp_catalog (`sharedEnvironmentIds`).
 *
 * The harness mirrors internal-mcp-catalog.restricted-environment.test.ts:
 * real PGlite, identity injected on the onRequest hook, and a plain member as
 * the caller, so every permission the feature asks for is one the test grants.
 */
describe("Internal MCP Catalog - shared environments", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: user.id } }) as never,
    );

    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organizationId, { role: "member" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: unknown }).user = user;
      (request as typeof request & { organizationId: string }).organizationId =
        organizationId;
    });

    const { default: routes } = await import("./internal-mcp-catalog");
    await app.register(routes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  const environment = (name: string) =>
    createEnvironment({ organizationId, data: { name } });

  function body(
    name: string,
    fields: {
      environmentId?: string | null;
      sharedEnvironmentIds?: string[];
      serverUrl?: string;
    },
  ) {
    return {
      name,
      serverType: "remote" as const,
      serverUrl: "https://example.com/mcp",
      ...fields,
    };
  }

  const uniqueName = () => `shared-env-${crypto.randomUUID().slice(0, 8)}`;

  /** Creates a server and lets the caller change what it runs. */
  async function createServer(
    name: string,
    fields: Parameters<typeof body>[1],
  ): Promise<string> {
    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(name, fields),
    });
    expect(response.statusCode).toBe(200);
    const id = response.json().id as string;
    const entry = {
      organizationId,
      resource: "mcpRegistry" as const,
      scope: id,
    };
    const previous = await ResourcePermissionPolicyModel.find(entry);
    await ResourcePermissionPolicyModel.replace({
      ...entry,
      revision: previous?.revision ?? 0,
      grants: [
        {
          subject: { type: "user", id: user.id },
          actions: [...topResourcePermissionPreset("mcpRegistry").actions],
        },
      ],
    });
    return id;
  }

  const update = (id: string, payload: ReturnType<typeof body>) =>
    app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${id}`,
      payload,
    });

  test("a server is created shared, and the set is returned on read", async () => {
    const home = await environment("Home");
    const other = await environment("Other");
    const name = uniqueName();

    const created = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(name, {
        environmentId: home.id,
        sharedEnvironmentIds: [other.id],
      }),
    });

    expect(created.statusCode).toBe(200);
    expect(created.json().sharedEnvironmentIds).toEqual([other.id]);
    const read = await app.inject({
      method: "GET",
      url: `/api/internal_mcp_catalog/${created.json().id}`,
    });
    expect(read.json().sharedEnvironmentIds).toEqual([other.id]);

    // The registry list builds its rows field by field.
    const registry = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog/registry/search?limit=20&offset=0",
      payload: {},
    });
    expect(registry.statusCode).toBe(200);
    const row = (registry.json().data as Array<{ id: string }>).find(
      (item) => item.id === created.json().id,
    );
    expect(row).toMatchObject({ sharedEnvironmentIds: [other.id] });
  });

  test("a server that is not shared reads as an empty set", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(uniqueName(), { environmentId: null }),
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().sharedEnvironmentIds).toEqual([]);
  });

  test("an update replaces the set, [] stops sharing, and leaving the field out keeps it", async () => {
    const one = await environment("One");
    const two = await environment("Two");
    const name = uniqueName();
    const id = await createServer(name, { environmentId: null });

    const shared = await update(
      id,
      body(name, { sharedEnvironmentIds: [one.id, two.id] }),
    );
    expect(shared.statusCode).toBe(200);
    expect(shared.json().sharedEnvironmentIds.sort()).toEqual(
      [one.id, two.id].sort(),
    );

    const untouched = await update(id, body(name, {}));
    expect(untouched.statusCode).toBe(200);
    expect(untouched.json().sharedEnvironmentIds.sort()).toEqual(
      [one.id, two.id].sort(),
    );

    const narrowed = await update(
      id,
      body(name, { sharedEnvironmentIds: [two.id] }),
    );
    expect(narrowed.json().sharedEnvironmentIds).toEqual([two.id]);

    const cleared = await update(id, body(name, { sharedEnvironmentIds: [] }));
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().sharedEnvironmentIds).toEqual([]);
  });

  test("the server's own environment cannot be one it is shared with", async () => {
    const home = await environment("Home");
    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(uniqueName(), {
        environmentId: home.id,
        sharedEnvironmentIds: [home.id],
      }),
    });
    expect(response.statusCode).toBe(400);
  });

  test("sharing with an environment of another organization is refused", async ({
    makeOrganization,
  }) => {
    const elsewhere = await createEnvironment({
      organizationId: (await makeOrganization()).id,
      data: { name: "Elsewhere" },
    });
    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(uniqueName(), { sharedEnvironmentIds: [elsewhere.id] }),
    });
    expect(response.statusCode).toBe(404);
  });

  test("sharing with a restricted environment takes a grant on it; keeping an existing share does not", async () => {
    const restricted = await createRestrictedEnvironment({
      organizationId,
      data: { name: "Prod" },
    });
    const name = uniqueName();
    const id = await createServer(name, { environmentId: null });

    const refused = await update(
      id,
      body(name, { sharedEnvironmentIds: [restricted.id] }),
    );
    expect(refused.statusCode).toBe(403);
    expect(
      await InternalMcpCatalogSharedEnvironmentModel.getEnvironmentIds(id),
    ).toEqual([]);

    await grantEnvironmentUse({
      organizationId,
      environmentId: restricted.id,
      userId: user.id,
    });
    const allowed = await update(
      id,
      body(name, { sharedEnvironmentIds: [restricted.id] }),
    );
    expect(allowed.statusCode).toBe(200);

    // Someone without the grant can still save the server as it is.
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "environment",
      scope: restricted.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "environment",
      scope: restricted.id,
      revision: policy?.revision ?? 0,
      grants: [],
    });
    const kept = await update(
      id,
      body(name, { sharedEnvironmentIds: [restricted.id] }),
    );
    expect(kept.statusCode).toBe(200);
    expect(kept.json().sharedEnvironmentIds).toEqual([restricted.id]);
  });

  test("a name already used in an environment blocks sharing a same-named server with it", async () => {
    const home = await environment("Home");
    const other = await environment("Other");
    const name = uniqueName();
    await createServer(name, { environmentId: other.id });
    const id = await createServer(name, { environmentId: home.id });

    const response = await update(
      id,
      body(name, { environmentId: home.id, sharedEnvironmentIds: [other.id] }),
    );
    expect(response.statusCode).toBe(409);
  });

  test("a server shared with an environment holds its name there against new servers", async () => {
    const home = await environment("Home");
    const other = await environment("Other");
    const name = uniqueName();
    await createServer(name, {
      environmentId: home.id,
      sharedEnvironmentIds: [other.id],
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: body(name, { environmentId: other.id }),
    });
    expect(response.statusCode).toBe(409);
  });

  test("moving a server into an environment it is shared with drops that share", async () => {
    const home = await environment("Home");
    const other = await environment("Other");
    const third = await environment("Third");
    const name = uniqueName();
    const id = await createServer(name, {
      environmentId: home.id,
      sharedEnvironmentIds: [other.id, third.id],
    });

    const moved = await update(id, body(name, { environmentId: other.id }));

    expect(moved.statusCode).toBe(200);
    expect(moved.json().environmentId).toBe(other.id);
    expect(moved.json().sharedEnvironmentIds).toEqual([third.id]);
  });

  test("a remote server cannot be shared with an environment whose network policy blocks its URL", async () => {
    const sealed = await createEnvironment({
      organizationId,
      data: {
        name: "Sealed",
        networkPolicy: {
          egressMode: "restricted",
          domainPreset: "none",
          allowedDomains: ["allowed.example.org"],
          allowedCidrs: [],
        },
      },
    });
    const name = uniqueName();
    const id = await createServer(name, { environmentId: null });

    const response = await update(
      id,
      body(name, { sharedEnvironmentIds: [sealed.id] }),
    );

    expect(response.statusCode).toBe(400);
    expect(
      (await InternalMcpCatalogModel.findById(id, { expandSecrets: false }))
        ?.sharedEnvironmentIds,
    ).toEqual([]);

    // A URL the environment allows can be shared, and cannot then be changed
    // to one it blocks.
    const allowedUrl = "https://allowed.example.org/mcp";
    const shared = await update(
      id,
      body(name, { serverUrl: allowedUrl, sharedEnvironmentIds: [sealed.id] }),
    );
    expect(shared.statusCode).toBe(200);
    const repointed = await update(
      id,
      body(name, { serverUrl: "https://example.com/mcp" }),
    );
    expect(repointed.statusCode).toBe(400);
    expect(
      (await InternalMcpCatalogModel.findById(id, { expandSecrets: false }))
        ?.serverUrl,
    ).toBe(allowedUrl);
  });
});
