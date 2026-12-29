// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.

import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

vi.mock("@/auth");
vi.mock("@/cache-manager");

// The M-Files connector beta gate is on for this whole file; the disabled
// state is pinned by disabled.mfiles-vaf-add-on.route.test.ts.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    kb: { mfilesConnectorEnabled: true },
  }),
);

describe("GET /api/mfiles-vaf-add-on/distribution", () => {
  let app: FastifyInstanceWithZod;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    // Any GitHub call would be a regression: distribution never looks
    // outside the image.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("Not Found", { status: 404 })),
    );
    const organization = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, organization.id);

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organization.id;
      (request as typeof request & { user: User }).user = user;
    });

    const { default: mfilesVafAddOnRoutes } =
      await import("./mfiles-vaf-add-on.routes");
    await app.register(mfilesVafAddOnRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  function probe() {
    return app.inject({
      method: "GET",
      url: "/api/mfiles-vaf-add-on/distribution",
    });
  }

  test("offers no download link outside the image", async () => {
    const response = await probe();
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ packageDownloadUrl: null });
    expect(fetch).not.toHaveBeenCalled();
  });

  function fetchBootstrap() {
    return app.inject({ method: "GET", url: "/api/mfiles-vaf-add-on/script" });
  }

  test("package route 404s when the image carries no package", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/mfiles-vaf-add-on/package",
    });
    expect(response.statusCode).toBe(404);
  });

  test("script bootstrap runs installer defaults when nothing resolves", async () => {
    const response = await fetchBootstrap();
    expect(response.statusCode).toBe(200);
    expect(response.body).not.toContain("PackageUrl");
    expect(response.body).not.toContain("Ref =");
    expect(response.body).toContain(
      "& ([scriptblock]::Create($installer)) @vafAddOnParams",
    );
    expect(fetch).not.toHaveBeenCalled();
  });
});
