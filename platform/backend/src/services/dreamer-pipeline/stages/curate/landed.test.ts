import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DreamerApplyModel from "@/models/dreamer-apply";
import {
  bearer,
  dreamerDeviceApp,
  proposeTo,
  signedInDevice,
} from "@/routes/dreamer-device/dreamer-device.test-helpers";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";
import { landedProposals } from "./landed";

const REPO = "github.com/archestra-ai/archestra";

describe("landedProposals of a person", () => {
  const ctx = useDreamerTestApp();
  let app: FastifyInstanceWithZod;
  let aliceToken: string;

  beforeEach(async () => {
    app = await dreamerDeviceApp();
    ({ token: aliceToken } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  const click = (id: string, action: "apply" | "undo") =>
    ctx.app.inject({
      method: "POST",
      url: `/api/dreamer/proposals/${id}/${action}`,
      headers: ctx.as(ctx.alice),
    });

  const report = (
    id: string,
    action: "apply" | "undo",
    payload: Record<string, unknown>,
  ) =>
    app.inject({
      method: "PUT",
      url: `/api/dreamer-device/proposals/${id}/${action}`,
      headers: bearer(aliceToken),
      payload,
    });

  /** Alice's personal proposal, applied on her computer. */
  const applied = async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    expect((await click(id, "apply")).statusCode).toBe(200);
    const done = await report(id, "apply", { state: "done" });
    expect(done.statusCode, done.body).toBe(200);
    return id;
  };

  const landed = (
    scope: { repo: string; owner: null } | { repo: null; owner: string },
    organizationId = ctx.organizationId,
  ) => landedProposals({ organizationId, scope });

  const appliedAtOf = async (id: string) =>
    (
      await DreamerApplyModel.findForProposal({
        organizationId: ctx.organizationId,
        proposalId: id,
      })
    )?.ref?.appliedAt;

  test("a personal change is its owner's alone: never the repo's, another person's, or another organization's", async ({
    makeOrganization,
  }) => {
    await applied();

    expect(await landed({ repo: null, owner: ctx.alice.id })).toMatchObject([
      { wire: { change: "rule" } },
    ]);
    expect(await landed({ repo: REPO, owner: null })).toEqual([]);
    expect(await landed({ repo: null, owner: ctx.bob.id })).toEqual([]);
    const other = await makeOrganization();
    expect(await landed({ repo: null, owner: ctx.alice.id }, other.id)).toEqual(
      [],
    );
  });

  test("a personal proposal that also cites another person is in no one's list", async () => {
    const runId = await ctx.makeRun();
    const cite = (user: { id: string }) => ({
      pieceKey: `${user.id}-${runId}`,
      userId: user.id,
      canonicalRepo: REPO,
      day: "2026-12-01",
    });
    const id = await ctx.makeProposal({
      runId,
      scope: "personal",
      target: "~/.claude/CLAUDE.md",
      citations: [cite(ctx.alice), cite(ctx.bob)],
      insightIds: [],
    });
    await DreamerApplyModel.saveDeviceResult({
      organizationId: ctx.organizationId,
      proposalId: id,
      sink: "archestra_cli",
      userId: ctx.alice.id,
      result: { state: "done" },
    });

    expect(await landed({ repo: null, owner: ctx.alice.id })).toEqual([]);
    expect(await landed({ repo: null, owner: ctx.bob.id })).toEqual([]);
  });

  test("a change landed when the computer applied it, stays landed through a failed undo, and is gone once undone", async () => {
    const id = await applied();
    const appliedAt = await appliedAtOf(id);
    expect(appliedAt).toEqual(expect.any(String));
    const owner = { repo: null, owner: ctx.alice.id } as const;
    expect(await landed(owner)).toMatchObject([
      { wire: { merged_at: appliedAt } },
    ]);

    expect((await click(id, "undo")).json()).toMatchObject({
      state: "undoing",
    });
    const failed = await report(id, "undo", {
      state: "failed",
      error: "You changed ~/.claude/CLAUDE.md since.",
    });
    expect(failed.json()).toMatchObject({ state: "done" });
    expect(await landed(owner)).toMatchObject([
      { wire: { merged_at: appliedAt } },
    ]);

    expect((await click(id, "undo")).json()).toMatchObject({
      state: "undoing",
    });
    expect((await report(id, "undo", { state: "done" })).json()).toBeNull();
    expect(await landed(owner)).toEqual([]);
  });
});
