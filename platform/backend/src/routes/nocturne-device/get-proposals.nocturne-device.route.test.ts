import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import {
  bearer,
  nocturneDeviceApp,
  proposeTo,
  signedInDevice,
} from "./nocturne-device.test-helpers";

describe("GET /api/nocturne-device/proposals", () => {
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
      url: "/api/nocturne-device/proposals",
      headers: bearer(token),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };

  test("lists the caller's own personal changes to files in their home folder, with what to write", async () => {
    const rule = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    await proposeTo(ctx, { user: ctx.alice, target: "CLAUDE.md" });
    await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/settings.json",
      changeKind: "setup",
    });
    await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      withBob: true,
    });
    const bobs = await proposeTo(ctx, {
      user: ctx.bob,
      target: "~/.claude/skills/push/SKILL.md",
      changeKind: "skill_edit",
    });

    expect(await list(ctx.alice)).toEqual([
      {
        id: rule,
        changeKind: "rule",
        target: "~/.claude/CLAUDE.md",
        why: "Pushes went out unasked.",
        edits: [{ old: "", new: "- Ask before you push.\n" }],
        references: [],
        supportPieces: 2,
        corpusPieces: 5,
        url: expect.stringMatching(new RegExp(`/nocturne/proposals/${rule}$`)),
        apply: null,
        admission: null,
      },
    ]);
    expect(
      (await list(ctx.bob)).map((item: { id: string }) => item.id),
    ).toEqual([bobs]);
  });

  test("a proposal labeled bad is not listed", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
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

  test("a call without a device key, or with one Archestra does not know, is refused", async () => {
    const none = await app.inject({
      method: "GET",
      url: "/api/nocturne-device/proposals",
    });
    expect(none.statusCode).toBe(401);
    const unknown = await app.inject({
      method: "GET",
      url: "/api/nocturne-device/proposals",
      headers: bearer("archestra_dev_unknown"),
    });
    expect(unknown.statusCode).toBe(401);
  });
});
