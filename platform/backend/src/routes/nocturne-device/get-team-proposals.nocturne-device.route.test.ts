import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import {
  bearer,
  nocturneDeviceApp,
  proposeTo,
  signedInDevice,
} from "./nocturne-device.test-helpers";

describe("GET /api/nocturne-device/proposals/team", () => {
  const ctx = useNocturneTestApp();
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    app = await nocturneDeviceApp();
  });

  afterEach(async () => {
    await app.close();
  });

  const list = async (user: { id: string }) => {
    const { token } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: user.id,
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/nocturne-device/proposals/team",
      headers: bearer(token),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  test("lists the team's proposals to everyone in the organization, and no personal one", async () => {
    await proposeTo(ctx, { user: ctx.alice, target: "~/.claude/CLAUDE.md" });
    const team = await proposeTo(ctx, {
      user: ctx.alice,
      target: "platform/AGENTS.md",
      withBob: true,
    });

    const expected = [
      {
        id: team,
        changeKind: "rule",
        target: "platform/AGENTS.md",
        why: "Pushes went out unasked.",
        edits: [{ old: "", new: "- Ask before you push.\n" }],
        references: [],
        supportPieces: 2,
        corpusPieces: 5,
        url: expect.stringMatching(new RegExp(`/nocturne/proposals/${team}$`)),
        apply: null,
        admission: null,
        repo: "github.com/archestra-ai/archestra",
        peopleCount: 2,
      },
    ];
    expect(await list(ctx.alice)).toEqual(expected);
    expect(await list(ctx.carol)).toEqual(expected);
  });

  test("a dismissed proposal is not listed", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "platform/AGENTS.md",
      withBob: true,
    });
    const labeled = await ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/labels",
      headers: ctx.as(ctx.alice),
      payload: {
        targetType: "proposal",
        targetId: id,
        label: "bad",
        feedback: "Too generic",
      },
    });
    expect(labeled.statusCode, labeled.body).toBe(200);
    expect(await list(ctx.alice)).toEqual([]);
  });

  test("a call without a device key is refused", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/nocturne-device/proposals/team",
    });
    expect(response.statusCode).toBe(401);
  });
});
