import type * as Wire from "@archestra/nocturne-rs/wire";
import logger from "@/logging";
import { nocturneFeedback } from "@/models/nocturne-feedback";
import NocturneTrajectoryModel from "@/models/nocturne-trajectory";
import type { NocturneCuratorKeptOutcome } from "@/types/nocturne";
import { replyOf } from "../../../nocturne-curator-agent";
import type {
  AskedTurn,
  CuratorHostTools,
  CuratorTurnStore,
  HostToolCall,
  ReplayedTurn,
  StoredTurn,
} from "../../../nocturne-curator-ipc";
import { errorName } from "../../../nocturne-run-support";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import { baseOf, runGit, type ScopeCheckout } from "./checkout";
import { standingLanded } from "./landed";
import { standingPending } from "./pending";
import {
  type CuratorProgress,
  type ScopeProgress,
  startOver,
} from "./progress";

/** The run's last submission: one at a time, on the shared ledger. */
export type LedgerWrites = { last: Promise<unknown> };

/**
 * The host tools and turn store of one scope. Every answer is in the run's
 * state first, so a replayed turn or tool call gets its kept answer.
 */
export class ScopeHost implements CuratorHostTools, CuratorTurnStore {
  /** The write that failed for a lost claim; it ends the attempt. */
  lost: unknown = undefined;
  private readonly tools: Wire.ToolScope;
  /** What the core asked for so far, read once at the pinned commit. */
  private readonly facts: Pick<Wire.Facts, "bases" | "git"> = {
    bases: [],
    git: [],
  };
  /** Null once the trajectory's logging stopped. */
  private trajectoryId: string | null;

  constructor(
    private readonly params: {
      run: RunContext;
      progress: CuratorProgress;
      scope: ScopeProgress;
      /** The scope's trajectory, null when none is kept. */
      trajectoryId: string | null;
      repo: ScopeCheckout | null;
      /** The text the scope's evidence files show of each piece. */
      texts: Record<string, string>;
      save: () => Promise<void>;
      ledgerWrites: LedgerWrites;
    },
  ) {
    const { progress, scope, repo, texts } = params;
    // Planning pinned a setup for every owner of the scope.
    const setups = scope.owners.map(
      (owner) => [owner, progress.setups[owner]] as const,
    );
    this.tools = {
      context: {
        ...scope.context,
        citations: Object.fromEntries(
          Object.entries(scope.context.citations).map(([piece, cited]) => [
            piece,
            { ...cited, evidence: texts[piece] ?? "" },
          ]),
        ),
        personal: Object.fromEntries(
          setups.map(([owner, setup]) => [owner, setup.inventory]),
        ),
        frozen: setups.flatMap(([, setup]) => setup.frozen),
      },
      checkout: repo,
      owner: scope.owner,
      modified: Object.fromEntries(
        setups.map(([owner, setup]) => [owner, setup.modified ?? {}]),
      ),
    };
    this.trajectoryId = params.trajectoryId;
  }

  replay(ordinal: number, request: string): ReplayedTurn | undefined {
    const { scope } = this.params;
    const kept = scope.turns[ordinal];
    if (kept?.hash === request) {
      return "failed" in kept
        ? { kind: "failed" }
        : { kind: "answered", turn: kept.turn };
    }
    if (kept) {
      // The conversation went another way from here: what came after it is
      // not this conversation's.
      scope.turns.length = ordinal;
      scope.receipts = scope.receipts.filter((r) => r.turn < ordinal);
    }
    return undefined;
  }

  /**
   * A landed or open proposal the brief quotes is checked again before each
   * call: one no longer done, or that lost a cited piece, is dropped and the scope
   * starts over, as a resumed one would.
   */
  async admit(): Promise<boolean> {
    const { run, scope } = this.params;
    const landed = await standingLanded(run.organizationId, scope);
    const pending = await standingPending(run.organizationId, scope);
    if (
      landed.length === scope.landed.length &&
      pending.length === (scope.pending?.length ?? 0)
    ) {
      return true;
    }
    scope.landed = landed;
    if (scope.pending) scope.pending = pending;
    startOver(scope);
    await this.save();
    logger.info(
      { runId: run.runId, scope: scope.key },
      "[nocturne] The curator starts the scope over without a proposal taken back",
    );
    return false;
  }

  async record(
    ordinal: number,
    request: string,
    stored: StoredTurn,
    asked: AskedTurn,
  ): Promise<void> {
    const { scope } = this.params;
    scope.turns.length = ordinal;
    // Its provider attempts were counted as they were billed.
    switch (stored.kind) {
      case "failed":
        scope.turns.push({ hash: request, failed: stored.reason });
        break;
      case "answered":
        scope.turns.push({ hash: request, turn: stored.turn });
        break;
    }
    await this.save();
    await this.logFailed(ordinal, stored, asked);
  }

  /** Record how the scope's agent ended; failing, stop logging. */
  async logOutcome(outcome: NocturneCuratorKeptOutcome): Promise<void> {
    await this.logging((trajectoryId) =>
      NocturneTrajectoryModel.setOutcome({ trajectoryId, outcome }),
    );
  }

  /** Append the turn, kept or failed, to the scope's trajectory. */
  async logFailed(
    ordinal: number,
    stored: StoredTurn,
    asked: AskedTurn,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      NocturneTrajectoryModel.appendTurn({
        trajectoryId,
        ordinal,
        purpose: asked.purpose,
        input: asked.input,
        output:
          stored.kind === "answered"
            ? { kind: "answered", ...replyOf(stored.turn) }
            : stored,
      }),
    );
  }

  /**
   * Write to the trajectory while it is kept. It is for debugging: a failed
   * write ends the logging, never the scope.
   */
  private async logging(
    write: (trajectoryId: string) => Promise<void>,
  ): Promise<void> {
    if (this.trajectoryId === null) return;
    try {
      await write(this.trajectoryId);
    } catch (error) {
      this.trajectoryId = null;
      const { run, scope } = this.params;
      logger.warn(
        { runId: run.runId, scope: scope.key, errorName: errorName(error) },
        "[nocturne] The curator stops logging the scope's trajectory",
      );
    }
  }

  async resolveTarget(args: Wire.ResolveTargetArgs, call: HostToolCall) {
    this.forgetFailedFacts();
    const result = await this.answer({ resolve_target: args }, call);
    return result as Wire.ResolveTargetResult;
  }

  async submitProposal(args: Wire.SubmitProposalArgs, call: HostToolCall) {
    const asked = { submit_proposal: args };
    // Files and git are read before its turn: a slow search holds up no scope.
    this.forgetFailedFacts();
    await this.readAhead(asked, call);
    // Other scopes may edit the same files: their accepted edits count
    // against this one until its receipt is kept, so one submits at a time.
    const { ledgerWrites } = this.params;
    const next = ledgerWrites.last
      .catch(() => {})
      .then(() => this.answer(asked, call));
    ledgerWrites.last = next;
    return (await next) as Wire.SubmitProposalResult;
  }

  // === private ===

  /**
   * What could not be searched or read is tried again by the next call; a
   * blame is not, as it may take its whole time again.
   */
  private forgetFailedFacts(): void {
    const { bases, git } = this.facts;
    this.facts.git = git.filter(
      ({ args, code }) => code === 0 || code === 1 || args[0] === "blame",
    );
    this.facts.bases = bases.filter(
      ({ text, unfit }) => text !== null || unfit !== null,
    );
  }

  /** The core's answer to a tool call, or the fact it lacks. */
  private step(
    asked: Wire.ToolCall,
    call: HostToolCall,
    found?: Partial<Wire.Facts>,
  ): Wire.ToolStep {
    const { scope, progress } = this.params;
    return nocturneCore.curatorTool(
      {
        scope: this.tools,
        run: progress.scopes.map((each) => each.receipts),
        at: progress.scopes.indexOf(scope),
        facts: {
          ...this.facts,
          pending_handoff: null,
          proposed_before: null,
          ...found,
        },
        turn: call.turn,
        call_id: call.toolCallId,
        call: asked,
      },
      scope.input.budgets.team_people,
    );
  }

  /** The files and git output a call needs; what is stored is asked in its turn. */
  private async readAhead(asked: Wire.ToolCall, call: HostToolCall) {
    for (;;) {
      const step = this.step(asked, call);
      if ("done" in step || !("bases" in step.need || "git" in step.need))
        return;
      await this.find(step.need);
    }
  }

  /** The core's answer to a tool call, given each fact it asks for. */
  private async decide(asked: Wire.ToolCall, call: HostToolCall) {
    const found: Partial<Wire.Facts> = {};
    for (;;) {
      const step = this.step(asked, call, found);
      if ("done" in step) return step.done;
      Object.assign(found, await this.find(step.need));
    }
  }

  /** The answer, its receipt kept and logged. */
  private async answer(
    asked: Wire.ToolCall,
    call: HostToolCall,
  ): Promise<Wire.ToolResult> {
    const { receipt, result } = await this.decide(asked, call);
    if (receipt) {
      this.params.scope.receipts.push(receipt);
      await this.save();
    }
    // A kept answer is logged again: a stop between the receipt and its
    // log lost it.
    await this.logging((trajectoryId) =>
      NocturneTrajectoryModel.appendHostResult({
        trajectoryId,
        hostResult: {
          callId: call.toolCallId,
          tool:
            "resolve_target" in asked ? "resolve_target" : "submit_proposal",
          result,
        },
      }),
    );
    return result;
  }

  /** Find what the core needs: files and git for the scope, the rest for this call. */
  private async find(need: Wire.Need): Promise<Partial<Wire.Facts>> {
    const { run, repo } = this.params;
    const { organizationId } = run;
    if ("pending_handoff" in need) {
      return {
        pending_handoff: await nocturneFeedback.hasPendingPersonalHandoff({
          organizationId,
          intentKey: need.pending_handoff.intent_key,
        }),
      };
    }
    if ("proposed_before" in need) {
      const { audience, fingerprint } = need.proposed_before;
      return {
        proposed_before: await nocturneFeedback.hasFingerprint({
          organizationId,
          scope: audience,
          fingerprint,
        }),
      };
    }
    if (!repo) throw new Error("The core asked for files of no checkout");
    if ("bases" in need) {
      const read = need.bases.map((file) => baseOf(repo.root, file));
      this.facts.bases.push(...(await Promise.all(read)));
    } else {
      const runs = await runGit(repo.root, need.git);
      this.facts.git.push(...runs);
      for (const { args, code } of runs) {
        if (code === 0 || code === 1) continue;
        logger.warn(
          { runId: run.runId, command: args[0], code },
          "[nocturne] The curator could not run git in a repository",
        );
      }
    }
    return {};
  }

  /** A run write: one that fails for a lost claim ends the attempt. */
  private async save(): Promise<void> {
    try {
      await this.params.save();
    } catch (error) {
      this.lost ??= error;
      throw error;
    }
  }
}
