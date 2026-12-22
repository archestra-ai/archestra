import { pipelineVersion } from "@archestra/nocturne-rs";
import { calculatePaginationMeta } from "@archestra/shared";
import {
  type NocturneApply,
  NocturneApplySchema,
  type NocturneDeviceProposal,
  type NocturneDeviceTeamProposal,
  type NocturneEntry,
  type NocturneInsight,
  type NocturneInsightDetail,
  type NocturneInsightSummary,
  type NocturneLabel,
  type NocturneLabelTarget,
  type NocturneLabelValue,
  type NocturnePeople,
  type NocturneProposal,
  type NocturneProposalDetail,
  type NocturneRecord,
  type NocturneRun,
  type NocturneTrajectory,
  type NocturneTrajectorySummary,
  type PutNocturneDeviceApplyBody,
} from "@archestra/shared/nocturne";
import config from "@/config";
import { GitHostError } from "@/git-hosts/git-host-client";
import logger from "@/logging";
import CodingSessionModel from "@/models/coding-session";
import NocturneApplyModel, {
  type NocturneApplyRow,
} from "@/models/nocturne-apply";
import { nocturneEvidence, nocturnePieceId } from "@/models/nocturne-evidence";
import {
  type NocturneIntentEvidence,
  intentPromptsOf,
  sameIntent,
} from "@/models/nocturne-feedback";
import NocturneInsightModel from "@/models/nocturne-insight";
import NocturneLabelModel from "@/models/nocturne-label";
import NocturneProposalModel, {
  type NocturneProposalIdentity,
} from "@/models/nocturne-proposal";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneRunModel from "@/models/nocturne-run";
import NocturneTrajectoryModel from "@/models/nocturne-trajectory";
import type {
  NocturneOwnerFilter,
  NocturneViewer,
} from "@/models/nocturne-visibility";
import { checkApplies } from "@/services/nocturne-apply-check";
import {
  deviceApplies,
  nocturneDeviceSink,
} from "@/services/nocturne-device-sink";
import { nocturneCore } from "@/services/nocturne-pipeline/core";
import {
  nocturnePullRequestSink,
  pullRequestStateOf,
} from "@/services/nocturne-pull-request-sink";
import {
  type NocturneFinishedApply,
  type NocturneSink,
  NocturneSinkError,
  type NocturneSinkProposal,
  type NocturneSinkResult,
} from "@/services/nocturne-sink";
import { taskQueueService } from "@/task-queue";
import { ApiError } from "@/types";

type RecordRow = Awaited<
  ReturnType<typeof NocturneRecordModel.findEntrySources>
>[number];
type InsightRow = Awaited<
  ReturnType<typeof NocturneInsightModel.findByIds>
>[number];
type ProposalRow = Awaited<
  ReturnType<typeof NocturneProposalModel.findAll>
>[number];
type EntryRef = { recordId: string; entryId: string };

/**
 * Nocturne: a run (`services/nocturne-job.ts`) mines one record per piece of
 * an uploaded coding session, groups their tasks and problems into insights,
 * and writes proposals from them. This service
 * serves the chain to the organization; the visibility rule itself lives in
 * `models/nocturne-visibility.ts`.
 */
class NocturneService {
  async listRecords(params: {
    caller: NocturneViewer;
    limit: number;
    offset: number;
    owner?: NocturneOwnerFilter;
  }) {
    const viewer = params.caller;
    const { rows, total } = await NocturneRecordModel.findPage({
      viewer,
      limit: params.limit,
      offset: params.offset,
      owner: params.owner,
    });
    return {
      data: rows.map((row) => ({
        ...row,
        userName: nameFor(viewer, row.userId, row.userName),
      })),
      pagination: calculatePaginationMeta(total, params),
    };
  }

  async getRecord(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneRecord> {
    const viewer = params.caller;
    const record = await NocturneRecordModel.findById({
      viewer,
      id: params.id,
    });
    if (!record) throw new ApiError(404, "Record not found");
    const insights = await NocturneInsightModel.findForRecordEntries({
      viewer,
      recordId: record.id,
    });
    return {
      ...record,
      userName: nameFor(viewer, record.userId, record.userName),
      tasks: record.tasks.map((task) => ({
        ...task,
        insight: insights.get(task.id) ?? null,
      })),
      problems: record.problems.map((problem) => ({
        ...problem,
        insight: insights.get(problem.id) ?? null,
      })),
    };
  }

  /**
   * Queue a run over each person's newest `sessions` sessions, or over all
   * of them. One run at a time: refused while another is queued or running.
   */
  async startRun(params: {
    caller: NocturneViewer;
    sessions?: number;
  }): Promise<NocturneRun> {
    const { caller } = params;
    const run = await queueRunIfIdle({
      organizationId: caller.organizationId,
      userId: caller.userId,
      sessions: params.sessions ?? null,
    });
    if (!run) {
      throw new ApiError(
        409,
        "A run is already in progress. Start another when it ends.",
      );
    }
    return this.getRun({ caller, id: run.id });
  }

  /**
   * Called when a person's transcript arrives: once `AUTO_RUN_SESSIONS` of
   * their sessions arrived since the organization's last run was started, a
   * run over all sessions is queued, in the person's name. Throttled: the
   * run waits `AUTO_RUN_DELAY_MS` for the rest of the upload, so a person's
   * first upload of hundreds of sessions does not start a run per 50.
   * Nothing while another run is queued or running: the next transcript
   * after it asks again.
   */
  async startRunAfterUploads(owner: {
    organizationId: string;
    userId: string;
  }): Promise<void> {
    const arrived = await CodingSessionModel.countNewSinceLastRun(owner);
    if (arrived < AUTO_RUN_SESSIONS) return;
    const run = await queueRunIfIdle({
      ...owner,
      sessions: null,
      scheduledFor: new Date(Date.now() + AUTO_RUN_DELAY_MS),
    });
    if (!run) return;
    logger.info(
      { organizationId: owner.organizationId, runId: run.id, arrived },
      "Nocturne run started after session uploads",
    );
  }

  /**
   * Stop a queued or running run: it fails, and its worker, whose claim goes
   * with it, stops at its next write or model call; its Miner batches are
   * deleted at once (`NocturneRunModel.stop`). Records the Miner wrote stay,
   * so the next run reuses them.
   */
  async stopRun(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneRun> {
    const run = await this.getRun(params);
    if (!(await NocturneRunModel.stop(run.id))) {
      throw new ApiError(409, "The run has already ended");
    }
    return this.getRun(params);
  }

  /**
   * Delete the caller's own record, for good: its session never comes back
   * as evidence, and leaves every proposal it is cited in (a proposal left
   * with none is deleted). Only its person may; anyone else gets 404.
   */
  async deleteRecord(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<void> {
    const { organizationId, userId } = params.caller;
    const pieceKey = await NocturneRecordModel.findOwnPieceKey({
      organizationId,
      userId,
      id: params.id,
    });
    if (pieceKey === null) throw new ApiError(404, "Record not found");
    await nocturneEvidence.retract({
      organizationId,
      userId,
      pieceKey,
      reason: "deleted",
    });
  }

  /**
   * Delete all runs' data and, with `records`, every mined record, for the
   * whole organization (`nocturneEvidence.clean`); the route lets only its
   * admins. Refused while a run is queued or running.
   */
  async cleanData(params: {
    caller: NocturneViewer;
    records: boolean;
  }): Promise<void> {
    const { caller, records } = params;
    const { organizationId, userId } = caller;
    const outcome = await nocturneEvidence.clean({ organizationId, records });
    if (outcome === "run_in_progress") {
      throw new ApiError(409, "A run is in progress. Stop it first.");
    }
    logger.info({ organizationId, userId, records }, "Nocturne data cleaned");
  }

  /**
   * The people the owner filter offers: for a nocturne admin, everyone with a
   * record, names anonymized but their own; for anyone else, none.
   */
  async listPeople(params: {
    caller: NocturneViewer;
  }): Promise<NocturnePeople> {
    const viewer = params.caller;
    if (!viewer.admin) {
      return { userId: viewer.userId, admin: false, people: [] };
    }
    const people = await NocturneRecordModel.findPeople(viewer.organizationId);
    return {
      userId: viewer.userId,
      admin: true,
      people: people
        .map(({ userId, name }) => ({
          userId,
          name: nameFor(viewer, userId, name),
        }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    };
  }

  async listRuns(params: { caller: NocturneViewer }): Promise<NocturneRun[]> {
    const runs = await NocturneRunModel.findAll({
      organizationId: params.caller.organizationId,
    });
    return runs.map((run) => withStarterName(params.caller, run));
  }

  async getRun(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneRun> {
    const run = await NocturneRunModel.findById({
      organizationId: params.caller.organizationId,
      id: params.id,
    });
    if (!run) throw new ApiError(404, "Run not found");
    return withStarterName(params.caller, run);
  }

  /** A run's curator trajectories; nocturne admins only, as they quote sessions. */
  async listTrajectories(params: {
    caller: NocturneViewer;
    runId: string;
  }): Promise<NocturneTrajectorySummary[]> {
    requireAdmin(params.caller);
    return NocturneTrajectoryModel.findForRun({
      organizationId: params.caller.organizationId,
      runId: params.runId,
    });
  }

  async getTrajectory(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneTrajectory> {
    requireAdmin(params.caller);
    const trajectory = await NocturneTrajectoryModel.findById({
      organizationId: params.caller.organizationId,
      id: params.id,
    });
    if (!trajectory) throw new ApiError(404, "Trajectory not found");
    return trajectory;
  }

  async listInsights(params: {
    caller: NocturneViewer;
    runId?: string;
    owner?: NocturneOwnerFilter;
  }): Promise<NocturneInsightSummary[]> {
    const viewer = params.caller;
    const rows = await NocturneInsightModel.findAll({
      viewer,
      runId: params.runId,
      owner: params.owner,
    });
    const counted = await this.insightsWithCounts(
      viewer,
      await this.insightsWithLabels(viewer, rows),
    );
    const skipReasons = new Map(
      rows.map((row) => [row.id, row.noChange?.category ?? null]),
    );
    return counted.map((insight) => ({
      ...insight,
      skipReason: skipReasons.get(insight.id) ?? null,
    }));
  }

  async getInsight(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneInsightDetail> {
    const viewer = params.caller;
    const row = await NocturneInsightModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Insight not found");
    const [[insight], proposalRows] = await Promise.all([
      this.insightDetails({ viewer, rows: [row] }),
      NocturneProposalModel.findAll({ viewer, insightId: row.id }),
    ]);
    const [counted] = await this.insightsWithCounts(viewer, [insight]);
    return {
      ...counted,
      skipReason: row.noChange?.category ?? null,
      proposals: await presentProposals(viewer, proposalRows),
      noChange: row.noChange && {
        reason: row.noChange.reason,
        category: row.noChange.category,
      },
    };
  }

  /**
   * With a run, its proposals. Without, what is up for review: those of the
   * last run that finished or has published any (one still going publishes
   * as it goes), and the proposals of earlier runs nobody has
   * labeled yet that no newer proposal supersedes. Either way in review
   * order (see `inReviewOrder`).
   */
  async listProposals(params: {
    caller: NocturneViewer;
    runId?: string;
    owner?: NocturneOwnerFilter;
  }): Promise<NocturneProposal[]> {
    const viewer = params.caller;
    if (params.runId !== undefined) {
      const rows = await NocturneProposalModel.findAll({
        viewer,
        runId: params.runId,
        owner: params.owner,
      });
      return inReviewOrder(await presentProposals(viewer, rows));
    }
    const [lastDone, review] = await Promise.all([
      NocturneRunModel.findLastDone(viewer.organizationId),
      ProposalReview.load(viewer, params.owner),
    ]);
    const lastSeq = review.candidates.reduce(
      (last, { runSeq }) => Math.max(last, runSeq),
      lastDone?.seq ?? 0,
    );
    const ofLastRun = new Set(
      review.candidates.flatMap(({ id, runSeq }) =>
        runSeq === lastSeq ? [id] : [],
      ),
    );
    const proposals = await review.present(
      review.candidates.flatMap(({ id, ownerKept }) =>
        ownerKept && (ofLastRun.has(id) || !review.isSuperseded(id))
          ? [id]
          : [],
      ),
    );
    return inReviewOrder(
      proposals.filter(
        (proposal) => ofLastRun.has(proposal.id) || proposal.label === null,
      ),
    );
  }

  /**
   * A proposal with each insight it was made from, under it those of its
   * entries the proposal's live citations name, and the people and repos
   * they come from.
   */
  async getProposal(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneProposalDetail> {
    const viewer = params.caller;
    const row = await NocturneProposalModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Proposal not found");
    const [[proposal], insightIds, refs] = await Promise.all([
      presentProposals(viewer, [row]),
      NocturneProposalModel.findInsightIds(row.id),
      NocturneProposalModel.findCitedInsightEntries(row.id),
    ]);
    const [insights, entries] = await Promise.all([
      NocturneInsightModel.findByIds({
        organizationId: viewer.organizationId,
        ids: insightIds,
      }),
      this.resolveEntries({ viewer, refs }),
    ]);
    return {
      ...proposal,
      insights: insights.map((insight) => ({
        id: insight.id,
        title: insight.what,
        entries: pickEntries(
          entries,
          refs.filter((ref) => ref.insightId === insight.id),
        ),
      })),
      ...sourcesOf([...entries.values()]),
    };
  }

  /**
   * Apply the proposal with the first Sink that accepts it. Anyone who sees
   * the proposal may apply it and sees its apply, but a personal change
   * applied on a person's computer only by that person. While an apply is
   * running or done, applying again returns it and applies nothing; a
   * failed one is tried again, and one that waits for the person's computer
   * asks it once more. A proposal labeled bad, or one a newer proposal
   * supersedes, is not applied.
   */
  async applyProposal(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneApply> {
    const viewer = params.caller;
    const proposal = await NocturneProposalModel.findById({
      viewer,
      id: params.id,
    });
    if (!proposal) throw new ApiError(404, "Proposal not found");
    const [labelled] = await withLabels(viewer, "proposal", [proposal]);
    if (labelled.label?.label === "bad") {
      throw new ApiError(400, "This proposal is labeled bad.");
    }
    const sink = sinkFor(proposal);
    if (!sink) {
      throw new ApiError(400, "This proposal can't be applied yet.");
    }
    const review = await ProposalReview.load(viewer);
    const refusal = sink.refusal({
      superseded: review.isSuperseded(proposal.id),
      callersOwn: proposal.fromViewer,
    });
    if (refusal !== null) throw new ApiError(400, refusal);
    const { claimed, apply } = await NocturneApplyModel.claimOrCurrent({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
      sink: sink.id,
      userId: viewer.userId,
      staleBefore: new Date(Date.now() - sink.staleAfterMs),
    });
    if (!claimed) return toNocturneApply(apply);
    const result = await runSink(() =>
      sink.apply({
        organizationId: viewer.organizationId,
        userId: viewer.userId,
        proposal,
      }),
    );
    // A Sink still running reports later: writing now could overwrite that.
    return toNocturneApply(
      result.state === "running" ? apply : await saveResult(apply.id, result),
    );
  }

  /**
   * Undo a personal change that the `archestra` program applied on the
   * caller's computer: the undo waits for that computer, as an apply does,
   * and the proposal can be applied again once it is undone. Only the person
   * the proposal comes from can undo it. While it is being undone, this
   * returns it and asks for nothing.
   */
  async undoProposal(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneApply> {
    const viewer = params.caller;
    if (!(await deviceProposalOf(viewer, params.id))) {
      throw new ApiError(
        400,
        "Only the person this proposal comes from can undo it.",
      );
    }
    const asked = await NocturneApplyModel.requestUndo({
      organizationId: viewer.organizationId,
      proposalId: params.id,
      sink: nocturneDeviceSink.id,
    });
    if (asked) {
      await deviceApplies.notify(viewer);
      return toNocturneApply(asked);
    }
    const current = await NocturneApplyModel.findForProposal({
      organizationId: viewer.organizationId,
      proposalId: params.id,
    });
    if (current?.state === "undoing") return toNocturneApply(current);
    throw new ApiError(
      400,
      "Only a change applied on your computer can be undone.",
    );
  }

  /**
   * Keep what the `archestra` program says of its undo of one of the
   * caller's personal proposals: undone, and then the proposal is not
   * applied anymore (null), or failed and why, and then it stays applied.
   * An undo that is not asked for anymore is left as it is.
   */
  async saveDeviceUndo(params: {
    caller: NocturneViewer;
    id: string;
    result: PutNocturneDeviceApplyBody;
  }): Promise<NocturneApply | null> {
    const viewer = params.caller;
    if (!(await deviceProposalOf(viewer, params.id))) {
      throw new ApiError(404, "No personal proposal of yours has this id.");
    }
    const current = await NocturneApplyModel.findForProposal({
      organizationId: viewer.organizationId,
      proposalId: params.id,
    });
    if (current?.state !== "undoing") {
      return current ? toNocturneApply(current) : null;
    }
    if (params.result.state === "done") {
      await NocturneApplyModel.removeUndone(current.id);
      return null;
    }
    return toNocturneApply(
      await NocturneApplyModel.update({
        id: current.id,
        state: "done",
        url: null,
        error: params.result.error ?? "It could not be undone.",
        // Still applied, since when it first landed.
        ref: current.ref,
      }),
    );
  }

  /**
   * The caller's personal proposals that the `archestra` program on their
   * computer applies (`archestra nocturne list`): those of finished runs whose
   * entries are all theirs, not labeled bad, not superseded by a newer one,
   * and not applied yet. One whose apply is running waits for the tray icon.
   */
  async listDeviceProposals(params: {
    caller: NocturneViewer;
  }): Promise<NocturneDeviceProposal[]> {
    const review = await ProposalReview.load(params.caller);
    return (await review.deviceProposals()).filter(
      (proposal) =>
        proposal.apply?.state !== "done" && proposal.apply?.state !== "undoing",
    );
  }

  /**
   * The team's proposals the `archestra` program shows (`archestra nocturne
   * list --team`): those the proposals page lists under Team, less the
   * dismissed ones.
   */
  async listDeviceTeamProposals(params: {
    caller: NocturneViewer;
  }): Promise<NocturneDeviceTeamProposal[]> {
    const proposals = await this.listProposals({
      caller: params.caller,
      owner: "shared",
    });
    return proposals
      .filter((proposal) => proposal.label?.label !== "bad")
      .map((proposal) => ({
        ...toDeviceProposal(proposal),
        // Stored canonical by the Curator.
        repo: proposal.repo,
        peopleCount: proposal.peopleCount,
      }));
  }

  /**
   * Open the pull request of a team proposal for the `archestra` program
   * (`archestra nocturne apply`), as Apply on its page does. A personal one is
   * not found: the program writes it to the person's files itself.
   */
  async openDevicePullRequest(params: {
    caller: NocturneViewer;
    id: string;
  }): Promise<NocturneApply> {
    const row = await NocturneProposalModel.findById({
      viewer: params.caller,
      id: params.id,
    });
    if (row?.scope !== "team") {
      throw new ApiError(404, "No team proposal has this id.");
    }
    return this.applyProposal(params);
  }

  /**
   * The caller's personal proposals whose Apply or Undo button was clicked
   * and that wait for their computer, as soon as there is one, or none once
   * `timeoutMs` (held at most the MCP bridge's poll wait, below the load
   * balancer's timeout) has passed. A click wakes the wait on any pod; a
   * lost wake-up is caught by the read after the wait.
   */
  async waitForDeviceApplies(params: {
    caller: NocturneViewer;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<NocturneDeviceProposal[]> {
    const { caller, signal } = params;
    const deadline =
      Date.now() + Math.min(params.timeoutMs, config.mcpBridge.pollMaxWaitMs);
    for (;;) {
      if (signal.aborted) return [];
      // Read anew at each wake: the click is what changed.
      const review = await ProposalReview.load(caller);
      const waiting = (await review.deviceProposals()).filter(
        (proposal) =>
          proposal.apply?.state === "running" ||
          proposal.apply?.state === "undoing",
      );
      if (waiting.length > 0) return waiting;
      const left = deadline - Date.now();
      if (left <= 0) return [];
      await deviceApplies.wait({ person: caller, timeoutMs: left, signal });
    }
  }

  /**
   * Keep what the `archestra` program says of its apply of one of the
   * caller's personal proposals: done, or failed and why. A proposal already
   * applied stays so, and its apply is returned.
   */
  async saveDeviceApply(params: {
    caller: NocturneViewer;
    id: string;
    result: PutNocturneDeviceApplyBody;
  }): Promise<NocturneApply> {
    const viewer = params.caller;
    if (!(await deviceProposalOf(viewer, params.id))) {
      throw new ApiError(
        404,
        "No personal proposal of yours to apply has this id.",
      );
    }
    return toNocturneApply(
      await NocturneApplyModel.saveDeviceResult({
        organizationId: viewer.organizationId,
        proposalId: params.id,
        sink: nocturneDeviceSink.id,
        userId: viewer.userId,
        result:
          params.result.state === "done"
            ? { state: "done" }
            : {
                state: "failed",
                error: params.result.error ?? "It could not be applied.",
              },
      }),
    );
  }

  /**
   * Set an item's label for everyone, with feedback when there is any. The
   * caller must be able to see the item.
   */
  async setLabel(params: {
    caller: NocturneViewer;
    targetType: NocturneLabelTarget;
    targetId: string;
    label: NocturneLabelValue;
    feedback: string;
  }) {
    await this.requireLabelTarget(params);
    const label = await NocturneLabelModel.upsert({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
      label: params.label,
      feedback: params.feedback.trim(),
      userId: params.caller.userId,
    });
    if (!label) throw labelTargetNotFound(params.targetType);
    return label;
  }

  async deleteLabel(params: {
    caller: NocturneViewer;
    targetType: NocturneLabelTarget;
    targetId: string;
  }): Promise<void> {
    await this.requireLabelTarget(params);
    await NocturneLabelModel.delete({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
    });
  }

  /** The item a label is set on, when the caller may see it. */
  private async requireLabelTarget(params: {
    caller: NocturneViewer;
    targetType: NocturneLabelTarget;
    targetId: string;
  }): Promise<void> {
    const viewer = params.caller;
    const find = {
      insight: NocturneInsightModel.findById,
      proposal: NocturneProposalModel.findById,
    }[params.targetType];
    if (!(await find({ viewer, id: params.targetId }))) {
      throw labelTargetNotFound(params.targetType);
    }
  }

  /**
   * Insights with their entries, and the quotes of those entries: a quote
   * of an entry the viewer may not see, or one that left, is not shown.
   */
  private async insightDetails(params: {
    viewer: NocturneViewer;
    rows: InsightRow[];
  }) {
    const { viewer, rows } = params;
    const insights = await this.insightsWithLabels(viewer, rows);
    const refs = await NocturneInsightModel.findEntryRefs(
      rows.map((row) => row.id),
    );
    const entries = await this.resolveEntries({ viewer, refs });
    const quotesOf = new Map(rows.map((row) => [row.id, row.quotes]));
    return insights.map((insight) => {
      const own = pickEntries(
        entries,
        refs.filter((ref) => ref.insightId === insight.id),
      );
      const shown = new Set(own.map(entryKey));
      return {
        ...insight,
        entries: own,
        quotes: (quotesOf.get(insight.id) ?? []).filter((quote) =>
          shown.has(entryKey(quote)),
        ),
      };
    });
  }

  /** The insights, each with what the insights list counts of it. */
  private async insightsWithCounts<T extends NocturneInsight>(
    viewer: NocturneViewer,
    insights: T[],
  ): Promise<
    Array<
      T & Omit<NocturneInsightSummary, keyof NocturneInsight | "skipReason">
    >
  > {
    const counts = await NocturneInsightModel.findCounts({
      viewer,
      ids: insights.map(({ id }) => id),
    });
    return insights.map((insight) => {
      const found = counts.get(insight.id);
      if (!found) throw new Error(`No counts for insight ${insight.id}`);
      return { ...insight, ...found };
    });
  }

  private async insightsWithLabels(
    viewer: NocturneViewer,
    rows: InsightRow[],
  ): Promise<NocturneInsight[]> {
    return withLabels(
      viewer,
      "insight",
      rows.map(({ team, quotes: _quotes, noChange: _noChange, ...row }) => ({
        ...row,
        scope: team ? ("team" as const) : ("personal" as const),
      })),
    );
  }

  /** The tasks and problems the refs name. */
  private async resolveEntries(params: {
    viewer: NocturneViewer;
    refs: EntryRef[];
  }): Promise<Map<string, NocturneEntry>> {
    const records = await NocturneRecordModel.findEntrySources({
      viewer: params.viewer,
      ids: [...new Set(params.refs.map((ref) => ref.recordId))],
    });
    const entries = new Map<string, NocturneEntry>();
    for (const ref of params.refs) {
      const record = records.find((row) => row.id === ref.recordId);
      const entry = record ? toEntry(params.viewer, record, ref.entryId) : null;
      if (entry) entries.set(entryKey(ref), entry);
    }
    return entries;
  }
}

export const nocturneService = new NocturneService();

/**
 * Queue the run's task: `nocturne_run_v2`, which only workers of this version
 * take.
 *
 * @public — tests queue the runs they set up.
 */
export async function enqueueNocturneRun(
  runId: string,
  scheduledFor?: Date,
): Promise<void> {
  await taskQueueService.enqueue({
    taskType: "nocturne_run_v2",
    payload: { runId },
    maxAttempts: 3,
    scheduledFor,
  });
}

// === internal ===

/**
 * A new run with its task queued, or null while another run of the
 * organization is queued or running.
 */
async function queueRunIfIdle(params: {
  organizationId: string;
  userId: string;
  sessions: number | null;
  /** When the run may start; at once when left out. */
  scheduledFor?: Date;
}): Promise<{ id: string } | null> {
  const run = await NocturneRunModel.createIfIdle({
    organizationId: params.organizationId,
    startedByUserId: params.userId,
    pipelineVersion: pipelineVersion(),
    sessionsLimit: params.sessions,
    staleAfterMs: RUN_STALE_AFTER_MS,
  });
  if (!run) return null;
  try {
    await enqueueNocturneRun(run.id, params.scheduledFor);
  } catch (error) {
    // Only while no worker took it.
    await NocturneRunModel.markFailed({
      id: run.id,
      error: "The run could not be queued",
      claim: null,
    });
    throw error;
  }
  return run;
}

/**
 * The Sinks, in the order an apply asks them: the first that accepts a
 * proposal applies it. They accept apart (a personal change on the person's
 * computer, a shared one in its repo), so a proposal shows the same Sink.
 */
const NOCTURNE_SINKS: NocturneSink[] = [
  nocturneDeviceSink,
  nocturnePullRequestSink,
];

function sinkFor(proposal: NocturneSinkProposal): NocturneSink | null {
  return NOCTURNE_SINKS.find((sink) => sink.accepts(proposal)) ?? null;
}

type ProposalCandidate = {
  id: string;
  runSeq: number;
  ownerKept: boolean;
  fromViewer: boolean;
};

/**
 * The proposals the organization's runs published as one request reads
 * them, loaded once as what tells which a newer one supersedes, decided over
 * all of them before the owner filter leaves any out. A proposal's row is
 * read only for those a caller presents. Applies are read as they are now,
 * never from here.
 */
class ProposalReview {
  private constructor(
    private readonly viewer: NocturneViewer,
    readonly candidates: ProposalCandidate[],
    private readonly superseded: Set<string>,
  ) {}

  static async load(
    viewer: NocturneViewer,
    owner?: NocturneOwnerFilter,
  ): Promise<ProposalReview> {
    const rows = await NocturneProposalModel.findPublished({
      viewer,
      owner,
    });
    const superseded = supersededAmong(rows.map((row) => row.identity));
    return new ProposalReview(
      viewer,
      rows.map(({ id, ownerKept, identity }) => ({
        id,
        runSeq: identity.runSeq,
        ownerKept,
        fromViewer: identity.citedPeople.includes(viewer.userId),
      })),
      new Set(
        rows.flatMap((row, index) => (superseded(index) ? [row.id] : [])),
      ),
    );
  }

  isSuperseded(id: string): boolean {
    return this.superseded.has(id);
  }

  /** The proposals of these ids, presented with this review's supersession. */
  async present(ids: string[]): Promise<NocturneProposal[]> {
    if (ids.length === 0) return [];
    const rows = await NocturneProposalModel.findAll({
      viewer: this.viewer,
      ids,
    });
    return this.presentRows(rows);
  }

  async presentRows(rows: ProposalRow[]): Promise<NocturneProposal[]> {
    return presentProposals(this.viewer, rows, async () => this);
  }

  /**
   * The caller's personal proposals the `archestra` program applies, with
   * their applies: their entries are all the caller's, and none is labeled
   * bad or superseded. With an id, only that one, if it is such.
   */
  async deviceProposals(id?: string): Promise<NocturneDeviceProposal[]> {
    const ids = this.candidates.flatMap((candidate) =>
      (id === undefined || candidate.id === id) &&
      candidate.fromViewer &&
      !this.isSuperseded(candidate.id)
        ? [candidate.id]
        : [],
    );
    if (ids.length === 0) return [];
    const rows = await NocturneProposalModel.findAll({
      viewer: this.viewer,
      ids,
    });
    const proposals = await this.presentRows(
      rows.filter((row) => sinkFor(row) === nocturneDeviceSink),
    );
    return proposals
      .filter((proposal) => proposal.sink === nocturneDeviceSink.id)
      .map(toDeviceProposal);
  }
}

/**
 * The proposals with their label, the Sink that can apply each, and its
 * apply. A proposal labeled bad, or one a newer proposal supersedes, has no
 * Sink: it is not up for review. Which are superseded is read over the
 * organization's whole history, so only when some proposal has a Sink to
 * lose; by default as the viewer reads it.
 */
async function presentProposals(
  viewer: NocturneViewer,
  rows: ProposalRow[],
  review: () => Promise<{ isSuperseded(id: string): boolean }> = () =>
    ProposalReview.load(viewer),
): Promise<NocturneProposal[]> {
  const [labelled, applies] = await Promise.all([
    withLabels(viewer, "proposal", rows),
    NocturneApplyModel.findForProposals({
      organizationId: viewer.organizationId,
      proposalIds: rows.map((row) => row.id),
    }).then((rows) => checkApplies(rows, NOCTURNE_SINKS)),
  ]);
  const sinks = labelled.map((proposal) =>
    proposal.label?.label === "bad" ? null : sinkFor(proposal),
  );
  const superseded = sinks.some((sink) => sink !== null)
    ? await review()
    : null;
  return labelled.map((proposal, index) => {
    const apply = applies.find((item) => item.proposalId === proposal.id);
    const shown = superseded?.isSuperseded(proposal.id) ? null : sinks[index];
    return {
      ...proposal,
      sink: shown?.id ?? null,
      apply: apply ? toNocturneApply(apply) : null,
    };
  });
}

/**
 * The order proposals are listed and stepped through, the nocturne core's
 * (`review_order`), which the frontend keeps. Sorted only once presented: the
 * helpers before pair rows with what they decided by index.
 */
function inReviewOrder(proposals: NocturneProposal[]): NocturneProposal[] {
  const order = nocturneCore.reviewOrder(
    proposals.map((proposal) => ({
      id: proposal.id,
      weight: proposal.body.weight,
      review_score: proposal.body.decision_score?.review_score ?? null,
      support_pieces: proposal.supportPieces,
    })),
  );
  return order.map((index) => proposals[index]);
}

/** The caller's personal proposal the `archestra` program applies, when `id` is one. */
async function deviceProposalOf(
  caller: NocturneViewer,
  id: string,
): Promise<NocturneDeviceProposal | null> {
  const review = await ProposalReview.load(caller);
  const [proposal] = await review.deviceProposals(id);
  return proposal ?? null;
}

/** The items, each with its current label (one query). */
async function withLabels<T extends { id: string }>(
  viewer: NocturneViewer,
  targetType: NocturneLabelTarget,
  items: T[],
): Promise<Array<T & { label: NocturneLabel | null }>> {
  const labels = await NocturneLabelModel.findForTargets({
    organizationId: viewer.organizationId,
    targetType,
    targetIds: items.map((item) => item.id),
  });
  const byTarget = new Map(labels.map((label) => [label.targetId, label]));
  return items.map((item) => {
    const found = byTarget.get(item.id);
    return {
      ...item,
      label: found
        ? {
            label: found.label,
            feedback: found.feedback,
            userId: found.userId,
            userName:
              found.userId === null || found.userName === null
                ? found.userName
                : nameFor(viewer, found.userId, found.userName),
            updatedAt: found.updatedAt,
          }
        : null,
    };
  });
}

function toDeviceProposal(proposal: NocturneProposal): NocturneDeviceProposal {
  return {
    id: proposal.id,
    changeKind: proposal.changeKind,
    target: proposal.target,
    why: proposal.body.rationale,
    edits: proposal.body.edits,
    references: proposal.body.new_skill?.references ?? [],
    supportPieces: proposal.supportPieces,
    corpusPieces: proposal.corpusPieces,
    url: new URL(
      `/nocturne/proposals/${proposal.id}`,
      config.frontendBaseUrl,
    ).toString(),
    apply: proposal.apply,
  };
}

/**
 * What the Sink returned, or a failure with a message people can read: the
 * Sink's own words, or the Git host's. Anything else is logged and told in
 * general words.
 */
async function runSink(
  fn: () => Promise<NocturneSinkResult>,
): Promise<NocturneSinkResult> {
  try {
    return await fn();
  } catch (error) {
    const known =
      error instanceof NocturneSinkError ||
      error instanceof ApiError ||
      error instanceof GitHostError;
    if (!known) logger.error({ err: error }, "A nocturne Sink failed");
    return {
      state: "failed",
      error: known
        ? error.message
        : "Something went wrong while applying it. Try again.",
    };
  }
}

function labelTargetNotFound(targetType: NocturneLabelTarget): ApiError {
  return new ApiError(404, `The ${targetType} was not found`);
}

async function saveResult(
  id: string,
  result: NocturneFinishedApply,
): Promise<NocturneApplyRow> {
  return NocturneApplyModel.update({
    id,
    ...(result.state === "done"
      ? { state: "done", url: result.url, error: null, ref: result.ref }
      : { state: "failed", url: null, error: result.error, ref: null }),
  });
}

function toNocturneApply(row: NocturneApplyRow): NocturneApply {
  // A change on the computer shows no link, whatever its row holds. A done
  // pull request whose `ref` does not say where it is was last seen open.
  return NocturneApplySchema.parse({
    ...row,
    url: row.sink === "archestra_cli" ? null : row.url,
    pullRequestState:
      row.sink === "pull_request" && row.state === "done"
        ? (pullRequestStateOf(row.ref) ?? "open")
        : null,
  });
}

/**
 * A queued or running run that has not moved for this long stopped without
 * finishing: a running one saves its state after every model call.
 */
const RUN_STALE_AFTER_MS = 60 * 60_000;
/**
 * A person's sessions that arrive since the organization's last run before
 * a run starts by itself.
 *
 * @public — tests upload this many.
 */
export const AUTO_RUN_SESSIONS = 50;
/**
 * How long an automatic run waits before it starts, for the rest of the
 * upload that started it. Well under `RUN_STALE_AFTER_MS`.
 */
const AUTO_RUN_DELAY_MS = 10 * 60_000;

/**
 * Whether the proposal at an index is superseded by one of a later run that
 * proposes what it does: of the same kind, scope and canonical repo (and,
 * for personal ones, the same people), with the same intent or fingerprint,
 * or resting mostly on the same prompts, else pieces (`sameIntent`, which
 * catches a change re-proposed under another name). A handoff is one
 * problem: only its issue (its intent key) or its very brief supersedes it,
 * never a sibling handoff of another problem on the same sessions; one
 * stored before handoffs had an issue still goes by its evidence. Indexed
 * by group, intent, fingerprint, piece and prompt, so only proposals that
 * share one are compared.
 */
function supersededAmong(
  identities: NocturneProposalIdentity[],
): (index: number) => boolean {
  const groupOf = (identity: NocturneProposalIdentity) =>
    JSON.stringify([
      identity.changeKind,
      identity.recipient,
      identity.scope,
      identity.canonicalRepo,
      identity.scope === "team" ? null : identity.citedPeople,
    ]);
  const evidence: NocturneIntentEvidence[] = identities.map((identity) => ({
    pieces: identity.pieces.map(nocturnePieceId),
    prompts: intentPromptsOf(identity.pieces),
  }));
  // A piece or a prompt the proposal rests on: a session cut anew names its
  // pieces otherwise, but not its prompts.
  const keysOf = ({ pieces, prompts }: NocturneIntentEvidence) =>
    new Set([...pieces, ...(prompts ?? [])]);
  // The newest run of each (group, intent) and (group, fingerprint), and the
  // proposals of each (group, piece).
  const newest = new Map<string, number>();
  const citing = new Map<string, number[]>();
  const note = (key: string, runSeq: number) =>
    newest.set(key, Math.max(newest.get(key) ?? runSeq, runSeq));
  identities.forEach((identity, index) => {
    const group = groupOf(identity);
    if (identity.intentKey !== null)
      note(`${group}\nintent\n${identity.intentKey}`, identity.runSeq);
    if (identity.fingerprint !== null)
      note(`${group}\nfingerprint\n${identity.fingerprint}`, identity.runSeq);
    for (const piece of keysOf(evidence[index])) {
      const key = `${group}\n${piece}`;
      citing.set(key, [...(citing.get(key) ?? []), index]);
    }
  });
  return (index) => {
    const identity = identities[index];
    const group = groupOf(identity);
    const later = (key: string) =>
      (newest.get(key) ?? identity.runSeq) > identity.runSeq;
    if (
      (identity.intentKey !== null &&
        later(`${group}\nintent\n${identity.intentKey}`)) ||
      (identity.fingerprint !== null &&
        later(`${group}\nfingerprint\n${identity.fingerprint}`))
    ) {
      return true;
    }
    if (identity.issueKeyed) return false;
    const sharing = new Set(
      [...keysOf(evidence[index])].flatMap(
        (piece) => citing.get(`${group}\n${piece}`) ?? [],
      ),
    );
    return [...sharing].some(
      (other) =>
        identities[other].runSeq > identity.runSeq &&
        sameIntent(evidence[other], evidence[index]),
    );
  };
}

/** The people and the repos the entries come from, each once, sorted. */
function sourcesOf(entries: NocturneEntry[]): {
  people: Array<{ userId: string; name: string }>;
  repos: string[];
} {
  const people = new Map<string, string>();
  for (const entry of entries) people.set(entry.userId, entry.userName);
  return {
    people: [...people]
      .map(([userId, name]) => ({ userId, name }))
      .sort((a, b) => a.name.localeCompare(b.name)),
    repos: [
      ...new Set(entries.map((entry) => entry.repo).filter(Boolean)),
    ].sort(),
  };
}

function entryKey(ref: EntryRef): string {
  return `${ref.recordId}:${ref.entryId}`;
}

/** The refs' entries that resolved, in the refs' order. */
function pickEntries(
  entries: Map<string, NocturneEntry>,
  refs: EntryRef[],
): NocturneEntry[] {
  return refs.flatMap((ref) => entries.get(entryKey(ref)) ?? []);
}

/**
 * A record's task or problem as the API shows it. Null when the record no
 * longer has it: a record sent again may name its entries differently.
 */
function toEntry(
  viewer: NocturneViewer,
  record: RecordRow,
  entryId: string,
): NocturneEntry | null {
  const source = {
    recordId: record.id,
    entryId,
    sessionId: record.sessionId,
    title: record.title,
    day: record.day,
    // One repo under any spelling of its remote (ssh vs https), so the
    // sources of an item list it once.
    repo: nocturneCore.canonicalRepo({ remote: record.repo }) ?? record.repo,
    userId: record.userId,
    userName: nameFor(viewer, record.userId, record.userName),
  };
  const task = record.tasks.find((item) => item.id === entryId);
  if (task) {
    return {
      ...source,
      kind: "task",
      text: task.did,
      quote: null,
      skill: task.skill,
      needed: null,
      steps: task.steps,
    };
  }
  const problem = record.problems.find((item) => item.id === entryId);
  if (problem) {
    return {
      ...source,
      kind: "problem",
      text: problem.what,
      quote: problem.quote,
      skill: problem.skill,
      needed: problem.needed,
      steps: null,
    };
  }
  return null;
}

function requireAdmin(caller: NocturneViewer): void {
  if (!caller.admin) {
    throw new ApiError(403, "Only a nocturne admin reads curator trajectories");
  }
}

/**
 * A person's name as the viewer reads it: a nocturne admin reads other
 * people's names anonymized, the same pseudonym for the same person.
 */
function nameFor(viewer: NocturneViewer, userId: string, name: string): string {
  if (!viewer.admin || userId === viewer.userId) return name;
  return nocturneCore.personAlias(userId).display_name;
}

function withStarterName(
  viewer: NocturneViewer,
  run: NocturneRun,
): NocturneRun {
  return run.startedByUserId && run.startedByName
    ? {
        ...run,
        startedByName: nameFor(viewer, run.startedByUserId, run.startedByName),
      }
    : run;
}
