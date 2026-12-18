import { createHash } from "node:crypto";
import { pipelineVersion } from "@archestra/dreamer-rs";
import { calculatePaginationMeta } from "@archestra/shared";
import config from "@/config";
import { GitHostError } from "@/git-hosts/git-host-client";
import logger from "@/logging";
import DreamerApplyModel, {
  type DreamerApplyRow,
} from "@/models/dreamer-apply";
import { dreamerEvidence, dreamerPieceId } from "@/models/dreamer-evidence";
import {
  type DreamerIntentEvidence,
  intentPromptsOf,
  sameIntent,
} from "@/models/dreamer-feedback";
import DreamerInsightModel from "@/models/dreamer-insight";
import DreamerLabelModel from "@/models/dreamer-label";
import DreamerLessonModel from "@/models/dreamer-lesson";
import DreamerProposalModel, {
  type DreamerProposalIdentity,
} from "@/models/dreamer-proposal";
import DreamerRecordModel from "@/models/dreamer-record";
import DreamerRunModel from "@/models/dreamer-run";
import DreamerTrajectoryModel from "@/models/dreamer-trajectory";
import type {
  DreamerOwnerFilter,
  DreamerViewer,
} from "@/models/dreamer-visibility";
import { canonicalRepoOf } from "@/services/dreamer-canonical-repo";
import { acceptsOnDevice } from "@/services/dreamer-device-change";
import {
  dreamerPullRequestSink,
  pullRequestStateOf,
} from "@/services/dreamer-pull-request-sink";
import {
  type DreamerSink,
  DreamerSinkError,
  type DreamerSinkProposal,
  type DreamerSinkResult,
  DreamerProposalChangeSchema,
} from "@/services/dreamer-sink";
import type { KeyedNotifier } from "@/services/pg-notify-hub";
import { sharedNotifyHub } from "@/services/shared-notify-hub";
import { taskQueueService } from "@/task-queue";
import { ApiError } from "@/types";
import type {
  DreamerApply,
  DreamerDeviceProposal,
  DreamerDeviceTeamProposal,
  DreamerEntry,
  DreamerInsight,
  DreamerInsightDetail,
  DreamerInsightQuote,
  DreamerInsightSummary,
  DreamerLabel,
  DreamerLabelTarget,
  DreamerLabelValue,
  DreamerLesson,
  DreamerPeople,
  DreamerProposal,
  DreamerProposalDetail,
  DreamerRecord,
  DreamerRecordInput,
  DreamerRun,
  DreamerTrajectory,
  DreamerTrajectorySummary,
  DreamerSinkId,
  PutDreamerDeviceApplyBody,
} from "@/types/dreamer";
import { mapWithConcurrency } from "@/utils/concurrency";

/** Who is calling: every dreamer operation is scoped to both. */
type DreamerCaller = DreamerViewer;

type RecordRow = Awaited<
  ReturnType<typeof DreamerRecordModel.findEntrySources>
>[number];
type InsightRow = Awaited<
  ReturnType<typeof DreamerInsightModel.findByIds>
>[number];
type ProposalRow = Awaited<
  ReturnType<typeof DreamerProposalModel.findAll>
>[number];
type EntryRef = { recordId: string; entryId: string };

/**
 * Dreamer: each person's CLI sends one record per coding session; a server
 * job (not part of this service yet) groups their tasks and problems into
 * insights, finds lessons in them and writes proposals. This service stores
 * the records and serves the chain to the organization; the visibility rule
 * itself lives in `models/dreamer-visibility.ts`.
 */
class DreamerService {
  /** Turned on per deployment. */
  get isAvailable(): boolean {
    return config.dreamer.enabled;
  }

  /**
   * Store the caller's records: a session sent before replaces its record.
   * A session its person deleted (or the Miner found private) stays out.
   */
  async saveRecords(params: {
    caller: DreamerCaller;
    records: DreamerRecordInput[];
  }) {
    return dreamerEvidence.publishRecords({
      organizationId: params.caller.organizationId,
      userId: params.caller.userId,
      records: params.records,
    });
  }

  async listRecords(params: {
    caller: DreamerCaller;
    limit: number;
    offset: number;
    owner?: DreamerOwnerFilter;
  }) {
    const viewer = params.caller;
    const { rows, total } = await DreamerRecordModel.findPage({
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
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerRecord> {
    const viewer = params.caller;
    const record = await DreamerRecordModel.findById({ viewer, id: params.id });
    if (!record) throw new ApiError(404, "Record not found");
    const insights = await DreamerInsightModel.findForRecordEntries({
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
    caller: DreamerCaller;
    sessions?: number;
  }): Promise<DreamerRun> {
    const { caller } = params;
    const run = await DreamerRunModel.createIfIdle({
      organizationId: caller.organizationId,
      startedByUserId: caller.userId,
      pipelineVersion: pipelineVersion(),
      sessionsLimit: params.sessions ?? null,
      staleAfterMs: RUN_STALE_AFTER_MS,
    });
    if (!run) {
      throw new ApiError(
        409,
        "A run is already in progress. Start another when it ends.",
      );
    }
    try {
      await enqueueDreamerRun(run.id);
    } catch (error) {
      // Only while no worker took it.
      await DreamerRunModel.markFailed({
        id: run.id,
        error: "The run could not be queued",
        claim: null,
      });
      throw error;
    }
    return this.getRun({ caller, id: run.id });
  }

  /**
   * Stop a queued or running run: it fails, and its worker, whose claim goes
   * with it, stops at its next write or model call; its Miner batches are
   * deleted at once (`DreamerRunModel.stop`). Records the Miner wrote stay,
   * so the next run reuses them.
   */
  async stopRun(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerRun> {
    const run = await this.getRun(params);
    if (!(await DreamerRunModel.stop(run.id))) {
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
    caller: DreamerCaller;
    id: string;
  }): Promise<void> {
    const { organizationId, userId } = params.caller;
    const pieceKey = await DreamerRecordModel.findOwnPieceKey({
      organizationId,
      userId,
      id: params.id,
    });
    if (pieceKey === null) throw new ApiError(404, "Record not found");
    await dreamerEvidence.retract({
      organizationId,
      userId,
      pieceKey,
      reason: "deleted",
    });
  }

  /**
   * The people the owner filter offers: for a dreamer admin, everyone with a
   * record, names anonymized but their own; for anyone else, none.
   */
  async listPeople(params: { caller: DreamerCaller }): Promise<DreamerPeople> {
    const viewer = params.caller;
    if (!viewer.admin) {
      return { userId: viewer.userId, admin: false, people: [] };
    }
    const people = await DreamerRecordModel.findPeople(viewer.organizationId);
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

  async listRuns(params: { caller: DreamerCaller }): Promise<DreamerRun[]> {
    const runs = await DreamerRunModel.findAll({
      organizationId: params.caller.organizationId,
    });
    return runs.map((run) => withStarterName(params.caller, run));
  }

  async getRun(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerRun> {
    const run = await DreamerRunModel.findById({
      organizationId: params.caller.organizationId,
      id: params.id,
    });
    if (!run) throw new ApiError(404, "Run not found");
    return withStarterName(params.caller, run);
  }

  /** A run's curator trajectories; dreamer admins only, as they quote sessions. */
  async listTrajectories(params: {
    caller: DreamerCaller;
    runId: string;
  }): Promise<DreamerTrajectorySummary[]> {
    requireAdmin(params.caller);
    return DreamerTrajectoryModel.findForRun({
      organizationId: params.caller.organizationId,
      runId: params.runId,
    });
  }

  async getTrajectory(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerTrajectory> {
    requireAdmin(params.caller);
    const trajectory = await DreamerTrajectoryModel.findById({
      organizationId: params.caller.organizationId,
      id: params.id,
    });
    if (!trajectory) throw new ApiError(404, "Trajectory not found");
    return trajectory;
  }

  async listInsights(params: {
    caller: DreamerCaller;
    runId?: string;
    owner?: DreamerOwnerFilter;
  }): Promise<DreamerInsightSummary[]> {
    const viewer = params.caller;
    const rows = await DreamerInsightModel.findAll({
      viewer,
      runId: params.runId,
      owner: params.owner,
    });
    return this.insightsWithCounts(
      viewer,
      await this.insightsWithLabels(viewer, rows),
    );
  }

  async getInsight(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerInsightDetail> {
    const viewer = params.caller;
    const row = await DreamerInsightModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Insight not found");
    const [[insight], proposalRows, newest] = await Promise.all([
      this.insightDetails({ viewer, rows: [row] }),
      DreamerProposalModel.findAll({ viewer, insightId: row.id }),
      DreamerLessonModel.findNewestOfInsight({
        organizationId: viewer.organizationId,
        insightId: row.id,
      }),
    ]);
    const [counted] = await this.insightsWithCounts(viewer, [insight]);
    return {
      ...counted,
      proposals: await this.proposalsOf(viewer, proposalRows),
      noChange:
        newest?.changeKind === "none" && newest.whyNone !== null
          ? { reason: newest.whyNone, category: newest.whyNoneCategory }
          : null,
    };
  }

  /**
   * With a run, its proposals. Without, what is up for review: the last
   * finished run's proposals, and the proposals of earlier runs nobody has
   * labeled yet that no newer proposal supersedes.
   */
  async listProposals(params: {
    caller: DreamerCaller;
    runId?: string;
    owner?: DreamerOwnerFilter;
  }): Promise<DreamerProposal[]> {
    const viewer = params.caller;
    if (params.runId !== undefined) {
      const rows = await DreamerProposalModel.findAll({
        viewer,
        runId: params.runId,
        owner: params.owner,
      });
      return this.proposalsOf(viewer, rows);
    }
    const lastRun = await DreamerRunModel.findLastDone(viewer.organizationId);
    if (!lastRun) return [];
    const candidates = await DreamerProposalModel.findOfFinishedRuns({
      viewer,
      owner: params.owner,
    });
    const superseded = supersededAmong(
      candidates.map((candidate) => candidate.identity),
    );
    const proposals = await this.proposalsOf(
      viewer,
      candidates.map((candidate) => candidate.proposal),
      new Set(
        candidates.flatMap((candidate, index) =>
          superseded(index) ? [candidate.proposal.id] : [],
        ),
      ),
    );
    return proposals.filter(
      (proposal, index) =>
        candidates[index].ownerKept &&
        (proposal.runId === lastRun.id ||
          (proposal.label === null && !superseded(index))),
    );
  }

  /**
   * A proposal with its chain, nested as it is read: each insight behind it,
   * under it the proposal's lessons that came from it, and under each lesson
   * its own cases. A lesson of several insights is under each of them.
   */
  async getProposal(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerProposalDetail> {
    const viewer = params.caller;
    const row = await DreamerProposalModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Proposal not found");
    const [proposal] = await this.proposalsOf(viewer, [row]);
    const lessonRows = await DreamerLessonModel.findByIds({
      organizationId: viewer.organizationId,
      ids: row.lessonIds,
    });
    const refs = await DreamerLessonModel.findEntryRefs(
      lessonRows.map((lesson) => lesson.id),
    );
    const entries = await this.resolveEntries({ viewer, refs });
    const lessons = lessonRows.map(({ insightIds, ...lesson }) => ({
      insightIds,
      lesson: {
        ...lesson,
        entries: pickEntries(
          entries,
          refs.filter((ref) => ref.lessonId === lesson.id),
        ),
      } satisfies DreamerLesson,
    }));
    const insightIds = [
      ...new Set(lessonRows.flatMap((lesson) => lesson.insightIds)),
    ];
    const insights = await this.insightsWithLabels(
      viewer,
      await DreamerInsightModel.findByIds({
        organizationId: viewer.organizationId,
        ids: insightIds,
      }),
    );
    const insightEntries = await this.resolveEntries({
      viewer,
      refs: await DreamerInsightModel.findEntryRefs(
        insights.map((insight) => insight.id),
      ),
    });
    return {
      ...proposal,
      insights: insights.map((insight) => ({
        ...insight,
        lessons: lessons
          .filter((item) => item.insightIds.includes(insight.id))
          .map((item) => item.lesson),
      })),
      ...sourcesOf([...entries.values(), ...insightEntries.values()]),
    };
  }

  /**
   * Apply the proposal with the first Sink that accepts it. Anyone who sees
   * the proposal may apply it and sees its apply. While an apply is running
   * or done, applying again returns it and applies nothing; a failed one is
   * tried again. A proposal labeled bad, or one a newer proposal supersedes,
   * is not applied.
   */
  async applyProposal(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerApply> {
    const viewer = params.caller;
    const row = await DreamerProposalModel.findById({ viewer, id: params.id });
    if (!row) throw new ApiError(404, "Proposal not found");
    const [labelled] = await this.withLabels(viewer, "proposal", [row]);
    if (labelled.label?.label === "bad") {
      throw new ApiError(400, "This proposal is labeled bad.");
    }
    const proposal = toSinkProposal(row);
    if (acceptsOnDevice(proposal)) {
      return this.requestDeviceApply({ caller: viewer, id: row.id });
    }
    const sink = sinkFor(proposal);
    if (!sink) {
      throw new ApiError(400, "This proposal can't be applied yet.");
    }
    if ((await this.supersededIds(viewer)).has(row.id)) {
      throw new ApiError(400, "A newer proposal supersedes this one.");
    }
    const claimed = await DreamerApplyModel.claim({
      organizationId: viewer.organizationId,
      proposalId: row.id,
      sink: sink.id,
      userId: viewer.userId,
      staleBefore: new Date(Date.now() - APPLY_STALE_AFTER_MS),
    });
    if (!claimed) {
      const current = await DreamerApplyModel.findForProposal({
        organizationId: viewer.organizationId,
        proposalId: row.id,
      });
      if (!current) throw new Error(`No apply of proposal ${row.id}`);
      return toDreamerApply(current);
    }
    const result = await runSink(() =>
      sink.apply({
        organizationId: viewer.organizationId,
        userId: viewer.userId,
        proposal,
      }),
    );
    return toDreamerApply(await saveResult(claimed.id, result));
  }

  /**
   * Ask the `archestra` program on the caller's computer to apply one of
   * their personal proposals: its apply waits there (running, with no link)
   * until the tray icon applies it at its next check and says how it went.
   * Asking again while it waits, or after it failed, asks once more; an
   * applied one stays so. Only the person the proposal comes from asks.
   */
  private async requestDeviceApply(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerApply> {
    const viewer = params.caller;
    const proposal = (await this.deviceProposals(viewer)).find(
      (item) => item.id === params.id,
    );
    if (!proposal) {
      throw new ApiError(
        400,
        "Only the person this proposal comes from can apply it.",
      );
    }
    const claimed = await DreamerApplyModel.claim({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
      sink: DEVICE_SINK,
      userId: viewer.userId,
      staleBefore: new Date(),
    });
    if (claimed) {
      await deviceApplyNotifier.notify(deviceKeyOf(viewer));
      return toDreamerApply(claimed);
    }
    const current = await DreamerApplyModel.findForProposal({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
    });
    if (!current) throw new Error(`No apply of proposal ${proposal.id}`);
    return toDreamerApply(current);
  }

  /**
   * Undo a personal change that the `archestra` program applied on the
   * caller's computer: the undo waits for that computer, as an apply does,
   * and the proposal can be applied again once it is undone. Only the person
   * the proposal comes from can undo it. While it is being undone, this
   * returns it and asks for nothing.
   */
  async undoProposal(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerApply> {
    const viewer = params.caller;
    const proposal = (await this.deviceProposals(viewer)).find(
      (item) => item.id === params.id,
    );
    if (!proposal) {
      throw new ApiError(
        400,
        "Only the person this proposal comes from can undo it.",
      );
    }
    const asked = await DreamerApplyModel.requestUndo({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
      sink: DEVICE_SINK,
    });
    if (asked) {
      await deviceApplyNotifier.notify(deviceKeyOf(viewer));
      return toDreamerApply(asked);
    }
    const current = await DreamerApplyModel.findForProposal({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
    });
    if (current?.state === "undoing") return toDreamerApply(current);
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
    caller: DreamerCaller;
    id: string;
    result: PutDreamerDeviceApplyBody;
  }): Promise<DreamerApply | null> {
    const viewer = params.caller;
    const proposal = (await this.deviceProposals(viewer)).find(
      (item) => item.id === params.id,
    );
    if (!proposal) {
      throw new ApiError(404, "No personal proposal of yours has this id.");
    }
    const current = await DreamerApplyModel.findForProposal({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
    });
    if (current?.state !== "undoing") {
      return current ? toDreamerApply(current) : null;
    }
    if (params.result.state === "done") {
      await DreamerApplyModel.removeUndone(current.id);
      return null;
    }
    return toDreamerApply(
      await DreamerApplyModel.update({
        id: current.id,
        state: "done",
        url: current.url,
        error: params.result.error ?? "It could not be undone.",
        ref: current.ref,
      }),
    );
  }

  /**
   * The caller's personal proposals that the `archestra` program on their
   * computer applies (`archestra dreamer list`): those of finished runs whose
   * entries are all theirs, not labeled bad, not superseded by a newer one,
   * and not applied yet. One whose apply is running waits for the tray icon.
   */
  async listDeviceProposals(params: {
    caller: DreamerCaller;
  }): Promise<DreamerDeviceProposal[]> {
    const proposals = await this.deviceProposals(params.caller);
    return proposals.filter(
      (proposal) =>
        proposal.apply?.state !== "done" && proposal.apply?.state !== "undoing",
    );
  }

  /**
   * The team's proposals the `archestra` program shows (`archestra dreamer
   * list --team`): those the proposals page lists under Team, less the
   * dismissed ones.
   */
  async listDeviceTeamProposals(params: {
    caller: DreamerCaller;
  }): Promise<DreamerDeviceTeamProposal[]> {
    const proposals = await this.listProposals({
      caller: params.caller,
      owner: "shared",
    });
    return proposals
      .filter((proposal) => proposal.label?.label !== "bad")
      .map((proposal) => ({
        ...toDeviceProposal(proposal),
        repo: canonicalRepoOf(proposal.repo),
        peopleCount: proposal.peopleCount,
      }));
  }

  /**
   * Open the pull request of a team proposal for the `archestra` program
   * (`archestra dreamer apply`), as Apply on its page does. A personal one is
   * not found: the program writes it to the person's files itself.
   */
  async openDevicePullRequest(params: {
    caller: DreamerCaller;
    id: string;
  }): Promise<DreamerApply> {
    const row = await DreamerProposalModel.findById({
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
    caller: DreamerCaller;
    timeoutMs: number;
    signal: AbortSignal;
  }): Promise<DreamerDeviceProposal[]> {
    const { caller, signal } = params;
    const deadline =
      Date.now() + Math.min(params.timeoutMs, config.mcpBridge.pollMaxWaitMs);
    for (;;) {
      if (signal.aborted) return [];
      const waiting = (await this.deviceProposals(caller)).filter(
        (proposal) =>
          proposal.apply?.state === "running" ||
          proposal.apply?.state === "undoing",
      );
      if (waiting.length > 0) return waiting;
      const left = deadline - Date.now();
      if (left <= 0) return [];
      await deviceApplyNotifier.wait({
        key: deviceKeyOf(caller),
        timeoutMs: left,
        abortSignal: signal,
      });
    }
  }

  /**
   * Keep what the `archestra` program says of its apply of one of the
   * caller's personal proposals: done, or failed and why. A proposal already
   * applied stays so, and its apply is returned.
   */
  async saveDeviceApply(params: {
    caller: DreamerCaller;
    id: string;
    result: PutDreamerDeviceApplyBody;
  }): Promise<DreamerApply> {
    const viewer = params.caller;
    const proposal = (await this.deviceProposals(viewer)).find(
      (item) => item.id === params.id,
    );
    if (!proposal) {
      throw new ApiError(
        404,
        "No personal proposal of yours to apply has this id.",
      );
    }
    const claimed = await DreamerApplyModel.claim({
      organizationId: viewer.organizationId,
      proposalId: proposal.id,
      sink: DEVICE_SINK,
      userId: viewer.userId,
      staleBefore: new Date(),
    });
    if (!claimed) {
      const current = await DreamerApplyModel.findForProposal({
        organizationId: viewer.organizationId,
        proposalId: proposal.id,
      });
      if (!current) throw new Error(`No apply of proposal ${proposal.id}`);
      return toDreamerApply(current);
    }
    return toDreamerApply(
      await saveResult(claimed.id, {
        state: params.result.state,
        url: null,
        error:
          params.result.state === "failed"
            ? (params.result.error ?? "It could not be applied.")
            : null,
      }),
    );
  }

  /**
   * Set an item's label for everyone. Bad needs feedback: what is wrong with
   * the item. The caller must be able to see the item.
   */
  async setLabel(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
    label: DreamerLabelValue;
    feedback: string;
  }) {
    if (params.label === "bad" && params.feedback.trim() === "") {
      throw new ApiError(400, "Say what is wrong with it to mark it Bad");
    }
    await this.requireLabelTarget(params);
    return DreamerLabelModel.upsert({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
      label: params.label,
      feedback: params.feedback.trim(),
      userId: params.caller.userId,
    });
  }

  async deleteLabel(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<void> {
    await this.requireLabelTarget(params);
    await DreamerLabelModel.delete({
      organizationId: params.caller.organizationId,
      targetType: params.targetType,
      targetId: params.targetId,
    });
  }

  /**
   * Proposals with their label, the Sink that can apply each, and its apply.
   * A proposal labeled bad, or one a newer proposal supersedes, has no Sink:
   * it is not up for review. `superseded` is computed when not given.
   */
  private async proposalsOf(
    viewer: DreamerViewer,
    rows: ProposalRow[],
    superseded?: Set<string>,
  ): Promise<DreamerProposal[]> {
    const [labelled, applies] = await Promise.all([
      this.withLabels(viewer, "proposal", rows),
      DreamerApplyModel.findForProposals({
        organizationId: viewer.organizationId,
        proposalIds: rows.map((row) => row.id),
      }).then(checkApplies),
    ]);
    const sinks = labelled.map((proposal) =>
      proposal.label?.label === "bad"
        ? null
        : sinkIdFor(toSinkProposal(proposal)),
    );
    const replaced =
      superseded ??
      (sinks.some(Boolean) ? await this.supersededIds(viewer) : new Set());
    return labelled.map((proposal, index) => {
      const apply = applies.find((item) => item.proposalId === proposal.id);
      return {
        ...proposal,
        sink: replaced.has(proposal.id) ? null : sinks[index],
        apply: apply ? toDreamerApply(apply) : null,
      };
    });
  }

  /**
   * The viewer's personal proposals of finished runs the `archestra` program
   * applies, with their applies: their entries are all the viewer's, and
   * none is labeled bad or superseded.
   */
  private async deviceProposals(
    viewer: DreamerViewer,
  ): Promise<DreamerDeviceProposal[]> {
    const candidates = await DreamerProposalModel.findOfFinishedRuns({
      viewer,
      owner: "mine",
    });
    const superseded = supersededAmong(
      candidates.map((candidate) => candidate.identity),
    );
    const proposals = await this.proposalsOf(
      viewer,
      candidates.map((candidate) => candidate.proposal),
      new Set(
        candidates.flatMap((candidate, index) =>
          superseded(index) ? [candidate.proposal.id] : [],
        ),
      ),
    );
    return proposals
      .filter(
        (proposal, index) =>
          candidates[index].ownerKept && proposal.sink === DEVICE_SINK,
      )
      .map(toDeviceProposal);
  }

  /** The proposals of finished runs the viewer sees that a newer one supersedes. */
  private async supersededIds(viewer: DreamerViewer): Promise<Set<string>> {
    const candidates = await DreamerProposalModel.findOfFinishedRuns({
      viewer,
    });
    const superseded = supersededAmong(
      candidates.map((candidate) => candidate.identity),
    );
    return new Set(
      candidates.flatMap((candidate, index) =>
        superseded(index) ? [candidate.proposal.id] : [],
      ),
    );
  }

  /** The item a label is set on, when the caller may see it. */
  private async requireLabelTarget(params: {
    caller: DreamerCaller;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<void> {
    const viewer = params.caller;
    const find = {
      insight: DreamerInsightModel.findById,
      proposal: DreamerProposalModel.findById,
    }[params.targetType];
    if (!(await find({ viewer, id: params.targetId }))) {
      throw new ApiError(404, `The ${params.targetType} was not found`);
    }
  }

  /**
   * Insights with their entries, and the quotes of those entries: a quote
   * of an entry the viewer may not see, or one that left, is not shown.
   */
  private async insightDetails(params: {
    viewer: DreamerViewer;
    rows: InsightRow[];
  }): Promise<
    Array<
      DreamerInsight & {
        entries: DreamerEntry[];
        quotes: DreamerInsightQuote[];
      }
    >
  > {
    const { viewer, rows } = params;
    const insights = await this.insightsWithLabels(viewer, rows);
    const refs = await DreamerInsightModel.findEntryRefs(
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
  private async insightsWithCounts<T extends DreamerInsight>(
    viewer: DreamerViewer,
    insights: T[],
  ): Promise<Array<T & Omit<DreamerInsightSummary, keyof DreamerInsight>>> {
    const counts = await DreamerInsightModel.findCounts({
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
    viewer: DreamerViewer,
    rows: InsightRow[],
  ): Promise<DreamerInsight[]> {
    return this.withLabels(
      viewer,
      "insight",
      rows.map(({ team, quotes: _quotes, ...row }) => ({
        ...row,
        scope: team ? ("team" as const) : ("personal" as const),
      })),
    );
  }

  /** The tasks and problems the refs name. */
  private async resolveEntries(params: {
    viewer: DreamerViewer;
    refs: EntryRef[];
  }): Promise<Map<string, DreamerEntry>> {
    const records = await DreamerRecordModel.findEntrySources({
      viewer: params.viewer,
      ids: [...new Set(params.refs.map((ref) => ref.recordId))],
    });
    const entries = new Map<string, DreamerEntry>();
    for (const ref of params.refs) {
      const record = records.find((row) => row.id === ref.recordId);
      const entry = record ? toEntry(params.viewer, record, ref.entryId) : null;
      if (entry) entries.set(entryKey(ref), entry);
    }
    return entries;
  }

  /** The items, each with its current label (one query). */
  private async withLabels<T extends { id: string }>(
    viewer: DreamerViewer,
    targetType: DreamerLabelTarget,
    items: T[],
  ): Promise<Array<T & { label: DreamerLabel | null }>> {
    const labels = await DreamerLabelModel.findForTargets({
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
}

export const dreamerService = new DreamerService();

/**
 * Queue the run's task: `dreamer_run_v2`, which only workers of this version
 * take (an older worker would run it with the job it has).
 */
export async function enqueueDreamerRun(runId: string): Promise<void> {
  await taskQueueService.enqueue({
    taskType: "dreamer_run_v2",
    payload: { runId },
    maxAttempts: 3,
  });
}

// === internal ===

/**
 * The Sinks, in the order they are asked. The first that accepts a proposal
 * applies it.
 */
const DREAMER_SINKS: DreamerSink[] = [dreamerPullRequestSink];

/**
 * The Sink of a personal change: the `archestra` program applies it on the
 * person's computer and says how it went, so it is not in `DREAMER_SINKS`.
 */
const DEVICE_SINK = "archestra_cli" satisfies DreamerSinkId;

/** An apply still running with no link after this long stopped inside its Sink. */
const APPLY_STALE_AFTER_MS = 10 * 60_000;

/** A pull request is checked again on its host after this long, when it is shown. */
const APPLY_CHECK_AFTER_MS = 30_000;

/** How many applies one request checks at once. */
const APPLY_CHECK_CONCURRENCY = 8;

function sinkFor(proposal: DreamerSinkProposal): DreamerSink | null {
  return DREAMER_SINKS.find((sink) => sink.accepts(proposal)) ?? null;
}

/**
 * Wake-ups for the tray icons that wait for a click on Apply, keyed by the
 * person ([`deviceKeyOf`]).
 */
const deviceApplyNotifier: KeyedNotifier = sharedNotifyHub.channel(
  "dreamer_device_applies",
);

function deviceKeyOf(caller: DreamerCaller): string {
  return `${caller.organizationId}:${caller.userId}`;
}

/** The Sink that applies the proposal: one of `DREAMER_SINKS`, or the person's computer. */
function sinkIdFor(proposal: DreamerSinkProposal): DreamerSinkId | null {
  const sink = sinkFor(proposal);
  if (sink) return sink.id;
  return acceptsOnDevice(proposal) ? DEVICE_SINK : null;
}

function toDeviceProposal(proposal: DreamerProposal): DreamerDeviceProposal {
  const change = DreamerProposalChangeSchema.parse(proposal.body);
  return {
    id: proposal.id,
    changeKind: proposal.changeKind,
    target: proposal.target,
    why: change.lesson,
    edits: change.edits,
    references: change.new_skill?.references ?? [],
    supportPieces: proposal.supportPieces,
    corpusPieces: proposal.corpusPieces,
    url: new URL(
      `/dreamer/proposals/${proposal.id}`,
      config.frontendBaseUrl,
    ).toString(),
    apply: proposal.apply,
  };
}

function toSinkProposal(row: {
  id: string;
  changeKind: DreamerSinkProposal["changeKind"];
  scope: DreamerSinkProposal["scope"];
  repo: string | null;
  target: string;
  body: Record<string, unknown>;
  supportPieces: number;
  corpusPieces: number;
  peopleCount: number;
}): DreamerSinkProposal {
  return {
    id: row.id,
    changeKind: row.changeKind,
    scope: row.scope,
    repo: row.repo,
    target: row.target,
    body: DreamerProposalChangeSchema.parse(row.body),
    supportPieces: row.supportPieces,
    corpusPieces: row.corpusPieces,
    peopleCount: row.peopleCount,
  };
}

/**
 * What the Sink returned, or a failure with a message people can read: the
 * Sink's own words, or the Git host's. Anything else is logged and told in
 * general words.
 */
async function runSink(
  fn: () => Promise<DreamerSinkResult>,
): Promise<DreamerSinkResult> {
  try {
    return await fn();
  } catch (error) {
    const known =
      error instanceof DreamerSinkError ||
      error instanceof ApiError ||
      error instanceof GitHostError;
    if (!known) logger.error({ err: error }, "A dreamer Sink failed");
    return {
      state: "failed",
      url: null,
      error: known
        ? error.message
        : "Something went wrong while applying it. Try again.",
    };
  }
}

async function saveResult(
  id: string,
  result: DreamerSinkResult,
): Promise<DreamerApplyRow> {
  return DreamerApplyModel.update({
    id,
    state: result.state,
    url: result.url,
    error: result.error ?? null,
    ref: result.ref ?? null,
  });
}

/**
 * The applies, with the ones whose pull request can still change checked on
 * its host. A merged one stays merged. A check that fails keeps what is known.
 */
async function checkApplies(
  rows: DreamerApplyRow[],
): Promise<DreamerApplyRow[]> {
  const claimed = await DreamerApplyModel.claimChecks({
    ids: rows
      .filter(
        (row) =>
          row.state === "done" &&
          row.url !== null &&
          pullRequestStateOf(row.ref) !== "merged" &&
          DREAMER_SINKS.some((sink) => sink.id === row.sink && sink.check),
      )
      .map((row) => row.id),
    staleBefore: new Date(Date.now() - APPLY_CHECK_AFTER_MS),
  });
  const checked = new Map<string, DreamerApplyRow>();
  await mapWithConcurrency(claimed, APPLY_CHECK_CONCURRENCY, async (row) => {
    const sink = DREAMER_SINKS.find((item) => item.id === row.sink);
    if (!sink?.check || row.url === null) return;
    try {
      const result = await sink.check({
        organizationId: row.organizationId,
        url: row.url,
        ref: row.ref,
      });
      checked.set(row.id, await saveResult(row.id, result));
    } catch (error) {
      logger.warn(
        { err: error, applyId: row.id },
        "Could not check a dreamer apply",
      );
    }
  });
  return rows.map((row) => checked.get(row.id) ?? row);
}

function toDreamerApply(row: DreamerApplyRow): DreamerApply {
  return {
    sink: row.sink,
    state: row.state,
    url: row.url,
    pullRequestState: pullRequestStateOf(row.ref),
    error: row.error,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/**
 * A queued or running run that has not moved for this long stopped without
 * finishing: a running one saves its state after every model call.
 */
const RUN_STALE_AFTER_MS = 60 * 60_000;

/**
 * Whether the proposal at an index is superseded by one of a later run that
 * proposes what it does: of the same kind, scope and canonical repo (and,
 * for personal ones, the same people), with the same intent or fingerprint,
 * or resting mostly on the same prompts, else pieces (`sameIntent`, which
 * catches a change re-proposed under another name). Indexed by group,
 * intent, fingerprint, piece and prompt, so only proposals that share one
 * are compared.
 */
function supersededAmong(
  identities: DreamerProposalIdentity[],
): (index: number) => boolean {
  const groupOf = (identity: DreamerProposalIdentity) =>
    JSON.stringify([
      identity.changeKind,
      identity.scope,
      identity.canonicalRepo,
      identity.scope === "team" ? null : identity.citedPeople,
    ]);
  const evidence: DreamerIntentEvidence[] = identities.map((identity) => ({
    pieces: identity.pieces.map(dreamerPieceId),
    prompts: intentPromptsOf(identity.pieces),
  }));
  // A piece or a prompt the proposal rests on: a session cut anew names its
  // pieces otherwise, but not its prompts.
  const keysOf = ({ pieces, prompts }: DreamerIntentEvidence) =>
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
function sourcesOf(entries: DreamerEntry[]): {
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
  entries: Map<string, DreamerEntry>,
  refs: EntryRef[],
): DreamerEntry[] {
  return refs.flatMap((ref) => entries.get(entryKey(ref)) ?? []);
}

/**
 * A record's task or problem as the API shows it. Null when the record no
 * longer has it: a record sent again may name its entries differently.
 */
function toEntry(
  viewer: DreamerViewer,
  record: RecordRow,
  entryId: string,
): DreamerEntry | null {
  const source = {
    recordId: record.id,
    entryId,
    sessionId: record.sessionId,
    title: record.title,
    day: record.day,
    // One repo under any spelling of its remote (ssh vs https), so the
    // sources of an item list it once.
    repo: canonicalRepoOf(record.repo) ?? record.repo,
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
      skill: task.skill ?? null,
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
      quote: problem.quote ?? null,
      skill: problem.skill ?? null,
      needed: problem.needed ?? null,
      steps: null,
    };
  }
  return null;
}

function requireAdmin(caller: DreamerCaller): void {
  if (!caller.admin) {
    throw new ApiError(403, "Only a dreamer admin reads curator trajectories");
  }
}

/**
 * A person's name as the viewer reads it: a dreamer admin reads other
 * people's names anonymized, the same pseudonym for the same person.
 */
function nameFor(viewer: DreamerViewer, userId: string, name: string): string {
  if (!viewer.admin || userId === viewer.userId) return name;
  const hash = createHash("sha256").update(userId).digest("hex").slice(0, 6);
  return `Person ${hash}`;
}

function withStarterName(viewer: DreamerViewer, run: DreamerRun): DreamerRun {
  return run.startedByUserId && run.startedByName
    ? {
        ...run,
        startedByName: nameFor(viewer, run.startedByUserId, run.startedByName),
      }
    : run;
}
