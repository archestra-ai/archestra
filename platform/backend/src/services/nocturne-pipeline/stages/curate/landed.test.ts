import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import NocturneApplyModel from "@/models/nocturne-apply";
import {
  bearer,
  nocturneDeviceApp,
  proposeTo,
  signedInDevice,
} from "@/routes/nocturne-device/nocturne-device.test-helpers";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import { landedProposals } from "./landed";

const REPO = "github.com/archestra-ai/archestra";

describe("landedProposals of a person", () => {
  const ctx = useNocturneTestApp();
  let app: FastifyInstanceWithZod;
  let aliceToken: string;

  beforeEach(async () => {
    app = await nocturneDeviceApp();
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
      url: `/api/nocturne/proposals/${id}/${action}`,
      headers: ctx.as(ctx.alice),
    });

  const report = (
    id: string,
    action: "apply" | "undo",
    payload: Record<string, unknown>,
  ) =>
    app.inject({
      method: "PUT",
      url: `/api/nocturne-device/proposals/${id}/${action}`,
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
      await NocturneApplyModel.findForProposal({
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
    await NocturneApplyModel.saveDeviceResult({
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

describe("landedProposals of a repository", () => {
  const ctx = useNocturneTestApp();

  /** A team proposal of the repository, its pull request as `ref` says. */
  const opened = async (ref: Record<string, unknown>) => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "AGENTS.md",
      withBob: true,
    });
    await db.insert(schema.nocturneAppliesTable).values({
      organizationId: ctx.organizationId,
      proposalId: id,
      sink: "pull_request",
      state: "done",
      // No link to check on a host: the stored state is all there is.
      url: null,
      ref: { repo: "archestra-ai/archestra", number: 1, ...ref },
      userId: ctx.alice.id,
    });
    return id;
  };

  test("its merged pull requests, newest first by instant, each with the pieces it cites; an open one is not landed", async () => {
    const earlier = await opened({
      state: "merged",
      mergedAt: "2026-12-10T10:00:00+05:00",
    });
    const later = await opened({
      state: "merged",
      mergedAt: "2026-12-10T06:00:00Z",
    });
    await opened({ state: "open" });

    const landed = await landedProposals({
      organizationId: ctx.organizationId,
      scope: { repo: REPO, owner: null },
    });

    expect(
      landed.map((item) => [item.proposalId, item.wire.merged_at]),
    ).toEqual([
      [later, "2026-12-10T06:00:00Z"],
      [earlier, "2026-12-10T10:00:00+05:00"],
    ]);
    expect(landed.map((item) => item.pieces.length)).toEqual([2, 2]);
  });
});
