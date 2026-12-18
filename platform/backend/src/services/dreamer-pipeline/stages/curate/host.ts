import type * as Wire from "@archestra/dreamer-rs/wire";
import type {
  DreamerCuratorFailedTurn,
  DreamerCuratorHostResult,
  DreamerCuratorScopeOutcome,
} from "@archestra/shared/dreamer";
import logger from "@/logging";
import { dreamerFeedback } from "@/models/dreamer-feedback";
import DreamerTrajectoryModel from "@/models/dreamer-trajectory";
import { replyOf } from "../../../dreamer-curator-agent";
import type {
  AskedTurn,
  CuratorHostTools,
  CuratorTurnStore,
  HostToolCall,
  ReplayedTurn,
  StoredTurn,
} from "../../../dreamer-curator-ipc";
import { dreamerCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";
import { FrozenBases, GroundingFacts, type ScopeCheckout } from "./checkout";
import { withEvidence } from "./evidence";
import {
  type CuratorProgress,
  destinationName,
  type KeptResolved,
  type Receipt,
  type ScopeProgress,
  unique,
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
  /** The inventories of the owners' setups the scope was planned with. */
  private readonly personal: Record<string, Wire.PersonalInventory>;
  private readonly bases: FrozenBases;
  private readonly grounding: GroundingFacts;
  private citedWithEvidence: Record<string, Wire.LivePiece> | undefined;
  /** Null once the trajectory's logging stopped. */
  private trajectoryId: string | null;

  constructor(
    private readonly params: {
      run: RunContext;
      state: CuratorStage;
      progress: CuratorProgress;
      scope: ScopeProgress;
      /** The scope's trajectory, null when none is kept. */
      trajectoryId: string | null;
      repo: ScopeCheckout | null;
      save: () => Promise<void>;
      ledgerWrites: LedgerWrites;
    },
  ) {
    const { run, progress, scope, repo } = params;
    // Planning pinned a setup for every owner of the scope.
    this.personal = Object.fromEntries(
      scope.owners.map((owner) => [owner, progress.setups[owner].inventory]),
    );
    this.bases = new FrozenBases(
      repo,
      scope.owners.flatMap((owner) => progress.setups[owner].frozen),
    );
    this.grounding = new GroundingFacts(repo, run.runId);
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
    await this.fenced(this.params.save);
    await this.log(ordinal, stored, asked);
  }

  async logFailed(
    ordinal: number,
    failed: DreamerCuratorFailedTurn,
    asked: AskedTurn,
  ): Promise<void> {
    await this.log(ordinal, failed, asked);
  }

  /** Record how the scope's agent ended; failing, stop logging. */
  async logOutcome(outcome: DreamerCuratorScopeOutcome): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.setOutcome({ trajectoryId, outcome }),
    );
  }

  /** Append the kept turn to the scope's trajectory. */
  private async log(
    ordinal: number,
    stored: StoredTurn,
    asked: AskedTurn,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.appendTurn({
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

  /** Add a host-tool answer to its turn in the trajectory; failing, stop logging. */
  private async logHostResult(
    call: HostToolCall,
    tool: DreamerCuratorHostResult["tool"],
    result: Wire.ResolveTargetResult | Wire.SubmitProposalResult,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      DreamerTrajectoryModel.appendHostResult({
        trajectoryId,
        hostResult: { callId: call.toolCallId, tool, result },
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
      logger.warn(
        {
          runId: this.params.run.runId,
          scope: this.params.scope.key,
          errorName: error instanceof Error ? error.name : typeof error,
        },
        "[dreamer] The curator stops logging the scope's trajectory",
      );
    }
  }

  async resolveTarget(
    args: Wire.ResolveTargetArgs,
    call: HostToolCall,
  ): Promise<Wire.ResolveTargetResult> {
    const target = sinkTargetOf(this.params, args);
    // A target is frozen in memory only: a resumed run reads it again at
    // the pinned commit, so a later submission checks against its base.
    const unreadable =
      typeof target === "string" ? undefined : await this.bases.freeze(target);
    const kept = this.receipt("resolve_target", call);
    if (kept?.tool === "resolve_target") {
      // Logged again: a stop between the receipt and its log lost it.
      const replayed = this.replayResolve(kept);
      await this.logHostResult(call, "resolve_target", replayed);
      return replayed;
    }
    let result: Wire.ResolveTargetResult;
    let resolved: KeptResolved | null = null;
    if (typeof target === "string") {
      result = { status: "abstain", reason: target };
    } else if (unreadable) {
      result = { status: "abstain", reason: unreadable };
    } else {
      const outcome = dreamerCore.sinkResolve({
        target,
        citations: args.citations,
        ledger: this.ledger(),
        context: this.context(),
        team_people: this.params.scope.teamPeople,
      });
      if ("resolved" in outcome) {
        const base = outcome.resolved.base;
        resolved = {
          ...outcome.resolved,
          base:
            base.state === "existing"
              ? { state: "existing", hash: base.hash }
              : base,
        };
        result = {
          status: "resolved",
          destination: destinationName(outcome.resolved.destination),
          base_text: base.state === "existing" ? base.text : "",
          base_hash: base.state === "existing" ? base.hash : "",
          remaining_budget_lines: outcome.resolved.remaining_budget,
        };
      } else {
        result = { status: "abstain", reason: describe(outcome.abstain) };
      }
    }
    this.params.scope.receipts.push({
      tool: "resolve_target",
      turn: call.turn,
      callId: call.toolCallId,
      target: JSON.stringify(target),
      result:
        result.status === "resolved"
          ? {
              status: result.status,
              destination: result.destination,
              base_hash: result.base_hash,
              remaining_budget_lines: result.remaining_budget_lines,
            }
          : result,
      resolved,
    });
    await this.fenced(this.params.save);
    await this.logHostResult(call, "resolve_target", result);
    return result;
  }

  async submitProposal(
    args: Wire.SubmitProposalArgs,
    call: HostToolCall,
  ): Promise<Wire.SubmitProposalResult> {
    const kept = this.receipt("submit_proposal", call);
    if (kept?.tool === "submit_proposal") {
      // Logged again: a stop between the receipt and its log lost it.
      await this.logHostResult(call, "submit_proposal", kept.result);
      return kept.result;
    }
    const finish = async (
      result: Wire.SubmitProposalResult,
      routed: Wire.Routed | null,
      ledger: Wire.SinkLedger | null,
    ) => {
      this.params.scope.receipts.push({
        tool: "submit_proposal",
        turn: call.turn,
        callId: call.toolCallId,
        result,
        routed,
        ledger,
      });
      await this.fenced(this.params.save);
      await this.logHostResult(call, "submit_proposal", result);
      return result;
    };
    const reject = (reason: string) =>
      finish({ status: "rejected", reason }, null, null);

    const target = sinkTargetOf(this.params, args);
    if (typeof target === "string") return reject(target);
    // A resumed run may reach a submission before it names the target again.
    await this.bases.freeze(target);
    const resolved = this.resolved(JSON.stringify(target));
    if (!resolved) return reject("call resolve_target for this target first");
    if (resolved === BASE_CHANGED) return reject(BASE_CHANGED);
    const draft: Wire.ProposalDraft = {
      change: args.change,
      target,
      edits: args.edits.map((edit): Wire.Edit =>
        edit.old === ""
          ? { append: { text: edit.new } }
          : { replace: { anchor: edit.old, with: edit.new } },
      ),
      references: args.references,
      citations: args.citations,
      grounding: args.grounding,
      insight_ids: args.insight_ids,
      rationale: args.rationale,
    };
    const unsearched = await this.grounding.lookUp(draft.grounding);
    if (unsearched) return reject(unsearched);
    // Other scopes may edit the same files: their accepted edits count
    // against this one until its receipt is kept.
    return this.writingLedger(async () => {
      const before = this.ledger();
      const outcome = dreamerCore.sinkSubmit({
        draft,
        resolved,
        ledger: before,
        context: this.context(),
        team_people: this.params.scope.teamPeople,
      });
      if ("rejected" in outcome) return reject(describe(outcome.rejected));

      const { routed } = outcome;
      if (await this.proposedBefore(routed)) {
        return reject(
          "exactly this change was proposed before: propose something else or nothing",
        );
      }
      return finish(
        { status: "accepted", proposal_ref: routed.fingerprint.slice(0, 12) },
        routed,
        ownLedgerAfter(
          scopeLedger(this.params.scope),
          before,
          outcome.ledger,
          routed.destination,
        ),
      );
    });
  }

  // === private ===

  /** A run write: one that fails for a lost claim ends the attempt. */
  private async fenced(write: () => Promise<void>): Promise<void> {
    try {
      await write();
    } catch (error) {
      this.lost ??= error;
      throw error;
    }
  }

  /** A kept resolve answer, its base text read again from the frozen bases. */
  private replayResolve(
    kept: Extract<Receipt, { tool: "resolve_target" }>,
  ): Wire.ResolveTargetResult {
    const { result, resolved } = kept;
    if (result.status === "abstain") return result;
    if (resolved?.base.state !== "existing")
      return { ...result, base_text: "" };
    const text = this.bases.text(resolved.destination, resolved.base.hash);
    return text === undefined
      ? { status: "abstain", reason: BASE_CHANGED }
      : { ...result, base_text: text };
  }

  private receipt(tool: Receipt["tool"], call: HostToolCall) {
    return this.params.scope.receipts.find(
      (r) =>
        r.tool === tool && r.turn === call.turn && r.callId === call.toolCallId,
    );
  }

  private context() {
    const { scope, repo } = this.params;
    return {
      ...scope.context,
      citations: this.citations(),
      checkout: repo
        ? { ...repo.index.checkout, facts: [...this.grounding.facts] }
        : null,
      documented: unique([
        ...scope.context.documented,
        ...this.grounding.documented,
      ]),
      personal: this.personal,
      frozen: this.bases.all(),
    };
  }

  /** The cited pieces, each with the text its evidence files show. */
  private citations(): Record<string, Wire.LivePiece> {
    this.citedWithEvidence ??= withEvidence(
      this.params.scope.context.citations,
      this.params.state,
    );
    return this.citedWithEvidence;
  }

  /**
   * The run's scopes' ledgers together: a person's files take edits from
   * several scopes. Each scope keeps only its own, so a replay adds exactly
   * what its receipts accepted.
   */
  private ledger(): Wire.SinkLedger {
    return mergedLedger(this.params.progress.scopes.map(scopeLedger));
  }

  /** `work`, after every earlier submission to the shared ledger. */
  private writingLedger<T>(work: () => Promise<T>): Promise<T> {
    const { ledgerWrites } = this.params;
    const next = ledgerWrites.last.catch(() => {}).then(work);
    ledgerWrites.last = next;
    return next;
  }

  /** The sink's last resolve of `target`, its base text read again. */
  private resolved(target: string): Wire.Resolved | typeof BASE_CHANGED | null {
    const kept = this.params.scope.receipts.findLast(
      (r) => r.tool === "resolve_target" && r.target === target && r.resolved,
    );
    if (kept?.tool !== "resolve_target" || !kept.resolved) return null;
    const { resolved } = kept;
    const { base } = resolved;
    if (base.state !== "existing") return { ...resolved, base };
    const text = this.bases.text(resolved.destination, base.hash);
    if (text === undefined) return BASE_CHANGED;
    return { ...resolved, base: { ...base, text } };
  }

  /** The same edit, by its fingerprint: in this run, or any proposal the organization has. */
  private async proposedBefore(routed: Wire.Routed): Promise<boolean> {
    const { run, progress } = this.params;
    const inRun = progress.scopes.some((scope) =>
      scope.receipts.some(
        (r) =>
          r.tool === "submit_proposal" &&
          r.routed?.fingerprint === routed.fingerprint,
      ),
    );
    return (
      inRun ||
      (await dreamerFeedback.hasFingerprint({
        organizationId: run.organizationId,
        scope: routed.audience,
        fingerprint: routed.fingerprint,
      }))
    );
  }
}

// === internal ===

/** Why a kept resolve has no base: its file reads otherwise now. */
const BASE_CHANGED =
  "base_changed: the target's file no longer has the text it was resolved with; call resolve_target again";

/**
 * The agent's target, placed by the scope: its repository, or its person's
 * home (in a repository scope, the one person the citations come from).
 */
function sinkTargetOf(
  { scope, repo }: { scope: ScopeProgress; repo: ScopeCheckout | null },
  { target, citations }: Pick<Wire.ResolveTargetArgs, "target" | "citations">,
): Wire.TargetRef | string {
  // The scope's repository, when its checkout could be read.
  const inRepo = scope.repo && repo ? scope.repo : null;
  const cited = unique(
    citations.flatMap((piece) => scope.context.citations[piece]?.owner ?? []),
  );
  const owner = scope.owner ?? (cited.length === 1 ? cited[0] : null);
  const noOwner =
    "foreign_evidence: a personal target cites one person's evidence only";
  switch (target.kind) {
    case "repo_file":
      return inRepo
        ? { kind: "repo_file", repo: inRepo, rel_path: target.rel_path }
        : "no_checkout: this scope has no repository";
    case "repo_skill":
      return inRepo
        ? { kind: "repo_skill", repo: inRepo, skill_path: target.skill_path }
        : "no_checkout: this scope has no repository";
    case "personal_settings":
      return owner
        ? { kind: "personal_settings", owner, path: target.path }
        : noOwner;
    case "personal_skill":
      return owner
        ? { kind: "personal_skill", owner, name: target.name }
        : noOwner;
    case "personal_rule":
      return owner ? { kind: "personal_rule", owner } : noOwner;
  }
}

/** A scope's own ledger: the one its last accepted submission left. */
function scopeLedger(scope: ScopeProgress): Wire.SinkLedger {
  let ledger: Wire.SinkLedger | null = null;
  for (const r of scope.receipts) {
    if (r.tool === "submit_proposal" && r.ledger !== null) ledger = r.ledger;
  }
  return ledger ?? dreamerCore.sinkLedgerNew();
}

/** Several scopes' ledgers as one: each destination's edits of all of them. */
function mergedLedger(ledgers: Wire.SinkLedger[]): Wire.SinkLedger {
  const byName = new Map<string, Wire.SinkLedger["targets"][number]>();
  for (const ledger of ledgers) {
    for (const target of ledger.targets) {
      const name = destinationName(target.destination);
      const seen = byName.get(name);
      byName.set(
        name,
        seen
          ? {
              ...seen,
              accepted: [...seen.accepted, ...target.accepted],
              changed: seen.changed + target.changed,
            }
          : target,
      );
    }
  }
  return { targets: [...byName.values()] };
}

/**
 * The scope's own ledger after the sink accepted one edit of `destination`
 * on the shared ledger `before`, which it returned as `after`.
 */
function ownLedgerAfter(
  own: Wire.SinkLedger,
  before: Wire.SinkLedger,
  after: Wire.SinkLedger,
  destination: Wire.Destination,
): Wire.SinkLedger {
  const name = destinationName(destination);
  const of = (ledger: Wire.SinkLedger) =>
    ledger.targets.find((t) => destinationName(t.destination) === name);
  const added = of(after);
  if (!added) return own;
  return mergedLedger([
    own,
    {
      targets: [
        {
          ...added,
          accepted: added.accepted.slice(of(before)?.accepted.length ?? 0),
          changed: added.changed - (of(before)?.changed ?? 0),
        },
      ],
    },
  ]);
}

/** A sink error as the agent reads it: its code, then its details. */
function describe(error: Record<string, unknown>): string {
  const { code, ...details } = error;
  return Object.keys(details).length > 0
    ? `${String(code)}: ${JSON.stringify(details)}`
    : String(code);
}
