import NocturneRunModel from "@/models/nocturne-run";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("GET /api/nocturne/runs", () => {
  const ctx = useNocturneTestApp();

  test("runs are numbered 1, 2, ... in each organization, the newest listed first", async ({
    makeOrganization,
  }) => {
    const first = await ctx.makeRun();
    const second = await ctx.makeRun("queued");
    const elsewhere = await NocturneRunModel.create({
      organizationId: (await makeOrganization()).id,
      startedByUserId: null,
      pipelineVersion: "4f2c9a1",
    });

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/nocturne/runs",
      headers: ctx.as(ctx.member),
    });

    expect(elsewhere.seq).toBe(1);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        id: second,
        seq: 2,
        pipelineVersion: "4f2c9a1",
        status: "queued",
        startedByName: "Ada",
      }),
      expect.objectContaining({ id: first, seq: 1 }),
    ]);
  });
});
