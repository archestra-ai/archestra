import { McpRuntimeTierSettingsSchema } from "@archestra/shared";
import { vi } from "vitest";
import { withDbTransaction } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import InternalMcpCatalogModel from "@/models/internal-mcp-catalog";
import McpServerModel from "@/models/mcp-server";
import OrganizationModel from "@/models/organization";
import { prepareMcpRuntimeTierChange } from "@/services/mcp-runtime-tier-settings";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { registerRoutePermissions } from "@/test/route-permissions";
import type { User } from "@/types";

vi.mock("@/auth");

import { hasPermission } from "@/auth";

describe("Independent MCP runtime tiers", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;
  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();
    vi.mocked(hasPermission).mockResolvedValue({ success: true, error: null });
    user = await makeAdmin();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId, { role: "admin" });
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    registerRoutePermissions(app);
    await app.register((await import("./organization")).default);
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });
  const tier = (
    name: string,
    cpuRequest = 0.1,
    extra: Record<string, unknown> = {},
  ) => ({
    name,
    cpuRequest,
    cpuLimit: null,
    memoryRequestMiB: 128,
    memoryLimitMiB: 512,
    ...extra,
  });
  const patch = (tiers: ReturnType<typeof tier>[] | null) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/mcp-runtime-tiers",
      headers: { "content-type": "application/json" },
      payload: tiers === null ? "null" : { tiers },
    });
  test("MCP tiers have small defaults and do not follow Agent Runtime settings", async () => {
    const read = await app.inject({
      method: "GET",
      url: "/api/organization/mcp-runtime-tiers",
    });
    expect(read.statusCode).toBe(200);
    expect(read.json().tiers[0]).toMatchObject(tier("S"));
    await OrganizationModel.patch(organizationId, {
      agentRuntimeTiers: {
        tiers: [
          {
            name: "Agent only",
            cpuRequest: 8,
            cpuLimit: null,
            warmSpares: 0,
            workspaceGiB: null,
          },
        ],
        defaultTier: "Agent only",
      },
    });
    expect(
      await InternalMcpCatalogModel.resolveRuntimeResources(
        { command: "node", runtimeTier: "S" },
        organizationId,
      ),
    ).toMatchObject({ cpuRequest: 0.1, memoryRequestMiB: 128 });
    await expect(
      InternalMcpCatalogModel.resolveRuntimeResources(
        { command: "node", runtimeTier: "Agent only" },
        organizationId,
      ),
    ).rejects.toThrow("not one of");
    const response = await patch([tier("MCP only")]);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (await OrganizationModel.getById(organizationId))?.agentRuntimeTiers,
    ).toMatchObject({ defaultTier: "Agent only" });
  });
  test("reset restores MCP defaults without changing Agent Runtime settings", async () => {
    expect((await patch([tier("Custom")])).statusCode).toBe(200);
    const reset = await patch(null);
    expect(reset.statusCode, reset.body).toBe(200);
    expect(
      reset.json().tiers.map((entry: { name: string }) => entry.name),
    ).toEqual(["S", "M", "L"]);
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers,
    ).toBeNull();
  });
  test("references block removal/reset, canonicalize Unicode case-insensitively, and resolve current resources", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    expect((await patch([tier("Small"), tier("İnce", 0.5)])).statusCode).toBe(
      200,
    );
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "i\u0307nce" },
    });
    expect(catalog.localConfig?.runtimeTier).toBe("İnce");
    const updated = await InternalMcpCatalogModel.update(catalog.id, {
      localConfig: { command: "node", runtimeTier: "İNCE" },
    });
    expect(updated?.localConfig?.runtimeTier).toBe("İnce");
    const install = await makeMcpServer({
      catalogId: catalog.id,
      serverType: "local",
    });
    expect((await patch([tier("Small")])).statusCode).toBe(400);
    expect((await patch(null)).statusCode).toBe(400);
    const renamed = await patch([
      tier("Small"),
      tier("Renamed", 0.75, {
        previousName: "İnce",
        memoryRequestMiB: 64,
        memoryLimitMiB: 256,
      }),
    ]);
    expect(renamed.statusCode, renamed.body).toBe(200);
    const saved = await InternalMcpCatalogModel.findById(catalog.id);
    expect(saved?.localConfig?.runtimeTier).toBe("Renamed");
    expect((await McpServerModel.findById(install.id))?.reinstallRequired).toBe(
      true,
    );
    expect(
      await InternalMcpCatalogModel.resolveRuntimeResources(
        { runtimeTier: "renamed" },
        organizationId,
      ),
    ).toEqual({
      cpuRequest: 0.75,
      cpuLimit: null,
      memoryRequestMiB: 64,
      memoryLimitMiB: 256,
    });
  });
  test("case-only edits and default reset preserve canonical references and memory overrides", async ({
    makeInternalMcpCatalog,
  }) => {
    expect((await patch([tier("s")])).statusCode).toBe(200);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "S" },
    });
    for (const [name, previousName] of [
      ["S", "s"],
      ["s", undefined],
    ] as const) {
      const response = await patch([
        tier(name, 0.1, {
          previousName,
          memoryRequestMiB: undefined,
          memoryLimitMiB: undefined,
        }),
      ]);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().tiers[0]).toMatchObject({
        name,
        memoryRequestMiBOverride: 128,
        memoryLimitMiBOverride: 512,
      });
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
          ?.runtimeTier,
      ).toBe(name);
    }
    expect((await patch(null)).statusCode).toBe(200);
    expect(
      (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
        ?.runtimeTier,
    ).toBe("S");
    expect((await patch([tier("M")])).statusCode).toBe(400);
  });
  test("renaming onto a deleted in-use name is rejected, but a swap retains both tier identities", async ({
    makeInternalMcpCatalog,
  }) => {
    expect((await patch([tier("A", 0.1), tier("B", 2)])).statusCode).toBe(200);
    const a = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "a" },
    });
    const b = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "b" },
    });
    const before = (await OrganizationModel.getById(organizationId))
      ?.mcpRuntimeTiers;
    const collision = await patch([tier("B", 0.1, { previousName: "A" })]);
    expect(collision.statusCode, collision.body).toBe(400);
    expect(collision.body).toContain("MCP tier B is used by");
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers,
    ).toEqual(before);
    expect(
      (await InternalMcpCatalogModel.findById(b.id))?.localConfig?.runtimeTier,
    ).toBe("B");
    const swap = await patch([
      tier("B", 0.1, { previousName: "A" }),
      tier("A", 2, { previousName: "B" }),
    ]);
    expect(swap.statusCode, swap.body).toBe(200);
    expect(
      (await InternalMcpCatalogModel.findById(a.id))?.localConfig?.runtimeTier,
    ).toBe("B");
    expect(
      (await InternalMcpCatalogModel.findById(b.id))?.localConfig?.runtimeTier,
    ).toBe("A");
    expect(
      await InternalMcpCatalogModel.resolveRuntimeResources(
        { runtimeTier: "A" },
        organizationId,
      ),
    ).toMatchObject({ cpuRequest: 2 });
    expect(
      await InternalMcpCatalogModel.resolveRuntimeResources(
        { runtimeTier: "B" },
        organizationId,
      ),
    ).toMatchObject({ cpuRequest: 0.1 });
  });
  test("reusing a renamed tier's name with different casing creates a distinct tier", async ({
    makeInternalMcpCatalog,
  }) => {
    expect((await patch([tier("A")])).statusCode).toBe(200);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "A" },
    });
    const response = await patch([
      tier("a", 2),
      tier("B", 0.1, { previousName: "a" }),
    ]);
    expect(response.statusCode, response.body).toBe(200);
    expect(
      (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
        ?.runtimeTier,
    ).toBe("B");
    expect((await patch([tier("a", 2)])).statusCode).toBe(400);
  });
  test("CPU/RAM resize flags single/shared and empty YAML, not default/custom deployments", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
  }) => {
    const create = (extra: Record<string, unknown> = {}) =>
      makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        localConfig: { command: "node", runtimeTier: "S" },
        ...extra,
      });
    const single = await create();
    const install = await makeMcpServer({
      catalogId: single.id,
      serverType: "local",
    });
    const shared = await create({ multitenant: true });
    const empty = await create({ deploymentSpecYaml: "" });
    const emptyInstall = await makeMcpServer({
      catalogId: empty.id,
      serverType: "local",
    });
    const emptyShared = await create({
      deploymentSpecYaml: "",
      multitenant: true,
    });
    const custom = await create({ deploymentSpecYaml: "kind: Deployment" });
    const customInstall = await makeMcpServer({
      catalogId: custom.id,
      serverType: "local",
    });
    const defaults = await create({ localConfig: { command: "node" } });
    const defaultInstall = await makeMcpServer({
      catalogId: defaults.id,
      serverType: "local",
    });
    // Agent tier edits must never flag MCP workloads with the same tier name.
    const agentEdit = await app.inject({
      method: "PATCH",
      url: "/api/organization/agent-settings",
      payload: {
        agentRuntimeTiers: {
          tiers: [
            {
              name: "Agent only",
              cpuRequest: 3,
              cpuLimit: null,
              pooled: false,
            },
          ],
          defaultTier: "Agent only",
        },
      },
    });
    expect(agentEdit.statusCode, agentEdit.body).toBe(200);
    expect((await McpServerModel.findById(install.id))?.reinstallRequired).toBe(
      false,
    );
    const changed = await patch([
      tier("S", 0.1, { memoryRequestMiB: 64, memoryLimitMiB: 256 }),
      tier("M", 0.5),
      tier("L", 1),
    ]);
    expect(changed.statusCode, changed.body).toBe(200);
    for (const id of [install.id, emptyInstall.id])
      expect(await McpServerModel.findById(id)).toMatchObject({
        reinstallRequired: true,
        reinstallReason: "restart",
      });
    for (const id of [shared.id, emptyShared.id])
      expect(
        (await InternalMcpCatalogModel.findById(id))?.catalogReinstallRequired,
      ).toBe(true);
    for (const id of [customInstall.id, defaultInstall.id])
      expect((await McpServerModel.findById(id))?.reinstallRequired).toBe(
        false,
      );
  });
  test("blank memory stays derived through save/read/CPU edits; omission preserves explicit overrides", async () => {
    const save = (cpu: number, extra: Record<string, unknown>) =>
      patch([tier("Custom", cpu, extra)]);
    const initial = await save(0.5, {
      memoryRequestMiB: null,
      memoryLimitMiB: null,
    });
    expect(initial.statusCode, initial.body).toBe(200);
    expect(initial.json().tiers[0]).toMatchObject({
      memoryRequestMiB: 1024,
      memoryLimitMiB: 2048,
    });
    expect(initial.json().tiers[0]).not.toHaveProperty(
      "memoryRequestMiBOverride",
    );
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers
        ?.tiers[0].memoryRequestMiB,
    ).toBeNull();
    const edited = await save(1, {
      memoryRequestMiB: undefined,
      memoryLimitMiB: undefined,
    });
    expect(edited.statusCode, edited.body).toBe(200);
    expect(edited.json().tiers[0]).toMatchObject({
      memoryRequestMiB: 2048,
      memoryLimitMiB: 4096,
    });
    const overridden = await save(1, {
      memoryRequestMiB: 64,
      memoryLimitMiB: 128,
    });
    expect(overridden.json().tiers[0]).toMatchObject({
      memoryRequestMiBOverride: 64,
      memoryLimitMiBOverride: 128,
    });
    const preserved = await save(2, {
      memoryRequestMiB: undefined,
      memoryLimitMiB: undefined,
    });
    expect(preserved.json().tiers[0]).toMatchObject({
      memoryRequestMiB: 64,
      memoryLimitMiB: 128,
    });
    const cleared = await save(2, {
      memoryRequestMiB: null,
      memoryLimitMiB: null,
    });
    expect(cleared.json().tiers[0]).toMatchObject({
      memoryRequestMiB: 4096,
      memoryLimitMiB: 8192,
    });
    expect(cleared.json().tiers[0]).not.toHaveProperty(
      "memoryLimitMiBOverride",
    );
  });
  // PGlite queues transactions. Gate after a real row lock to deterministically
  // exercise both transaction orders, without timing-dependent sleeps.
  const holdNextTierLock = () => {
    const actual = OrganizationModel.lockRowForUpdate.bind(OrganizationModel);
    let entered!: () => void;
    let release!: () => void;
    const locked = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const unlocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let first = true;
    vi.spyOn(OrganizationModel, "lockRowForUpdate").mockImplementation(
      async (id, tx) => {
        await actual(id, tx);
        if (first) {
          first = false;
          entered();
          await unlocked;
        }
      },
    );
    return { locked, release };
  };
  const writeTiers = (tiers: ReturnType<typeof tier>[]) =>
    withDbTransaction(async (tx) => {
      const prepared = await prepareMcpRuntimeTierChange({
        organizationId,
        input: McpRuntimeTierSettingsSchema.parse({ tiers }),
        tx,
      });
      await prepared.write(tx);
      return OrganizationModel.patchInTransaction({
        id: organizationId,
        data: { mcpRuntimeTiers: prepared.settings },
        tx,
      });
    });
  for (const operation of ["create", "update"] as const) {
    for (const first of ["catalog", "tiers"] as const) {
      test(`serializes ${operation} against tier removal (${first} first)`, async ({
        makeInternalMcpCatalog,
      }) => {
        const existing =
          operation === "update"
            ? await makeInternalMcpCatalog({
                organizationId,
                serverType: "local",
                localConfig: { command: "node" },
              })
            : undefined;
        const catalogWrite = () =>
          operation === "create"
            ? InternalMcpCatalogModel.create(
                {
                  name: "Concurrent server",
                  serverType: "local",
                  localConfig: { command: "node", runtimeTier: "S" },
                },
                { organizationId, authorId: user.id },
              )
            : InternalMcpCatalogModel.update(existing?.id ?? "", {
                localConfig: { command: "node", runtimeTier: "S" },
              });
        const tierWrite = () => writeTiers([tier("M", 0.5), tier("L", 1)]);
        const gate = holdNextTierLock();
        const firstWrite = first === "catalog" ? catalogWrite() : tierWrite();
        await gate.locked;
        const secondWrite = first === "catalog" ? tierWrite() : catalogWrite();
        // Attach rejection handlers before releasing the first writer.
        const results = Promise.allSettled([firstWrite, secondWrite]);
        gate.release();
        const [winner, loser] = await results;
        expect(winner.status).toBe("fulfilled");
        expect(loser.status).toBe("rejected");
        if (loser.status === "rejected")
          expect(String(loser.reason)).toContain(
            first === "catalog" ? "is used by" : "not one of",
          );
        const stored = (await OrganizationModel.getById(organizationId))
          ?.mcpRuntimeTiers;
        if (first === "catalog") expect(stored).toBeNull();
        else
          expect(stored?.tiers.map((entry) => entry.name)).toEqual(["M", "L"]);
      });
    }
  }
  test("a queued rename reads current tiers and rejects stale previousName", async ({
    makeInternalMcpCatalog,
  }) => {
    await writeTiers([tier("Old")]);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "Old" },
    });
    const gate = holdNextTierLock();
    const first = writeTiers([tier("New", 0.1, { previousName: "Old" })]);
    await gate.locked;
    const second = writeTiers([tier("Other", 0.1, { previousName: "Old" })]);
    const results = Promise.allSettled([first, second]);
    gate.release();
    const [winner, loser] = await results;
    expect(winner.status).toBe("fulfilled");
    expect(loser.status).toBe("rejected");
    if (loser.status === "rejected")
      expect(String(loser.reason)).toContain("Unknown previous MCP tier Old");
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers
        ?.tiers[0].name,
    ).toBe("New");
    expect(
      (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
        ?.runtimeTier,
    ).toBe("New");
  });
  test("the organizationSettings:update permission alone gates the tiers", async ({
    makeUser,
    makeMember,
  }) => {
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "member" });
    const allowed = await patch([tier("Small")]);
    expect(allowed.statusCode, allowed.body).toBe(200);

    vi.mocked(hasPermission).mockResolvedValue({
      success: false,
      error: new Error("Forbidden"),
    });
    expect((await patch([tier("Large")])).statusCode).toBe(403);
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers
        ?.tiers[0].name,
    ).toBe("Small");
  });
  test("rejects overflow in derived RAM without saving settings", async () => {
    const before = (await OrganizationModel.getById(organizationId))
      ?.mcpRuntimeTiers;
    const response = await patch([
      tier("Huge", 1, {
        memoryRequestMiB: Number.MAX_SAFE_INTEGER,
        memoryLimitMiB: null,
      }),
    ]);
    expect(response.statusCode, response.body).toBe(400);
    expect(
      (await OrganizationModel.getById(organizationId))?.mcpRuntimeTiers,
    ).toEqual(before);
  });
  test("memory has an upper bound on save, with a message, and exactly the bound is accepted", async () => {
    const atBound = 1024 * 1024;
    for (const [memory, message] of [
      [
        { memoryRequestMiB: 99_999_999 * 1024, memoryLimitMiB: null },
        "Tier Huge: the memory request is at most 1024 GiB",
      ],
      [
        { memoryRequestMiB: 1024, memoryLimitMiB: atBound + 1 },
        "Tier Huge: the memory limit is at most 1024 GiB",
      ],
    ] as const) {
      const response = await patch([tier("Small"), tier("Huge", 1, memory)]);
      expect(response.statusCode, response.body).toBe(400);
      expect(response.json().error.message).toBe(message);
    }

    const accepted = await patch([
      tier("Huge", 1, { memoryRequestMiB: atBound, memoryLimitMiB: atBound }),
    ]);
    expect(accepted.statusCode, accepted.body).toBe(200);
  });
  test("a tier stored above the bound is still read, and does not stop a change to another tier", async () => {
    await OrganizationModel.patch(organizationId, {
      mcpRuntimeTiers: {
        tiers: [
          {
            name: "Legacy",
            cpuRequest: 1,
            cpuLimit: null,
            memoryRequestMiB: 99_999_999 * 1024,
            memoryLimitMiB: null,
          },
        ],
      },
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/organization/mcp-runtime-tiers",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().tiers[0]).toMatchObject({
      name: "Legacy",
      memoryRequestMiB: 99_999_999 * 1024,
    });

    // The whole list is saved at once: the stored amount rides along.
    const legacy = tier("Legacy", 1, {
      memoryRequestMiB: 99_999_999 * 1024,
      memoryLimitMiB: null,
    });
    const added = await patch([legacy, tier("Small")]);
    expect(added.statusCode, added.body).toBe(200);
    expect(added.json().tiers.map((t: { name: string }) => t.name)).toEqual([
      "Small",
      "Legacy",
    ]);

    // Changing it to another amount out of range is refused; in range is not.
    const stillTooBig = await patch([
      { ...legacy, memoryRequestMiB: 88_888_888 * 1024 },
      tier("Small"),
    ]);
    expect(stillTooBig.statusCode).toBe(400);
    const fixed = await patch([
      { ...legacy, memoryRequestMiB: 2048 },
      tier("Small"),
    ]);
    expect(fixed.statusCode, fixed.body).toBe(200);
  });
  test("rejects invalid resources, ambiguous names and agent-only settings", async () => {
    for (const tiers of [
      [tier("S", 0.01)],
      [tier("S", 1, { cpuLimit: 0.5 })],
      [tier("S", 1, { memoryRequestMiB: 513 })],
      [tier("S"), tier("s")],
      [tier("S", 1, { pooled: true })],
      [tier("S", 1, { workspaceGiB: 10 })],
    ])
      expect((await patch(tiers)).statusCode).toBe(400);
  });
});
