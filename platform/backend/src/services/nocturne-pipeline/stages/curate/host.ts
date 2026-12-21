import { isDeepStrictEqual } from "node:util";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneCuratorHostResult } from "@archestra/shared/nocturne";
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
import { nocturneCore, wireEdit } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";
import {
  CheckoutBlame,
  FrozenBases,
  GroundingFacts,
  type ScopeCheckout,
} from "./checkout";
import { withEvidence } from "./evidence";
import { standingLanded } from "./landed";
import {
  type CuratorProgress,
  destinationName,
  type KeptResolved,
  type KeptResolveResult,
  type Receipt,
  type ScopeProgress,
  startOver,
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
  private readonly personal: Record<string, Wire.PersonalInventory>;
  private readonly bases: FrozenBases;
  private readonly grounding: GroundingFacts;
  private readonly blame: CheckoutBlame | null;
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
    this.blame = repo ? new CheckoutBlame(repo) : null;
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
   * A landed proposal the brief quotes is checked again before each call: one
   * no longer done, or that lost a cited piece, is dropped and the scope
   * starts over, as a resumed one would.
   */
  async admit(): Promise<boolean> {
    const { run, scope } = this.params;
    const landed = await standingLanded(run.organizationId, scope);
    if (landed.length === scope.landed.length) return true;
    scope.landed = landed;
    startOver(scope);
    await this.save();
    logger.info(
      { runId: run.runId, scope: scope.key },
      "[nocturne] The curator starts the scope over without a landed proposal taken back",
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

  /** Add a host-tool answer to its turn in the trajectory; failing, stop logging. */
  private async logHostResult(
    call: HostToolCall,
    tool: NocturneCuratorHostResult["tool"],
    result: Wire.ResolveTargetResult | Wire.SubmitProposalResult,
  ): Promise<void> {
    await this.logging((trajectoryId) =>
      NocturneTrajectoryModel.appendHostResult({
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
      const { run, scope } = this.params;
      logger.warn(
        { runId: run.runId, scope: scope.key, errorName: errorName(error) },
        "[nocturne] The curator stops logging the scope's trajectory",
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
    let resolvedScope: Wire.ResolvedScope | null = null;
    if (typeof target === "string") {
      result = { status: "abstain", reason: target };
    } else if (unreadable) {
      result = { status: "abstain", reason: unreadable };
    } else {
      const outcome = nocturneCore.sinkResolve({
        target,
        citations: args.citations,
        ledger: this.ledger(),
        context: this.context(),
        team_people: this.params.scope.teamPeople,
      });
      if ("resolved_scope" in outcome) {
        resolvedScope = outcome.resolved_scope;
        result = {
          status: "resolved_scope",
          destination: destinationName(resolvedScope.destination),
          budget_tokens: resolvedScope.budget_tokens,
        };
      } else if ("resolved" in outcome) {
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
          base_state: base.state,
          base_text: baseText(base),
          base_hash: base.state === "existing" ? base.hash : null,
          base_tokens: outcome.resolved.base_tokens,
          context_cap_tokens: outcome.resolved.context_cap_tokens,
          remaining_budget_tokens: outcome.resolved.remaining_budget_tokens,
          remaining_growth_tokens: outcome.resolved.remaining_growth_tokens,
          protected: protectedLines(outcome.resolved.protection),
          ...this.baseMtime(outcome.resolved.destination, base),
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
      result: keptResult(result),
      resolved,
      resolvedScope,
    });
    await this.save();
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
      await this.save();
      await this.logHostResult(call, "submit_proposal", result);
      return result;
    };
    const reject = (reason: string) =>
      finish({ status: "rejected", reason }, null, null);

    const target = sinkTargetOf(this.params, args);
    if (typeof target === "string") return reject(target);
    const others: Wire.TargetRef[] = [];
    for (const file of args.additional_files ?? []) {
      const other = sinkTargetOf(this.params, { ...args, target: file.target });
      if (typeof other === "string") return reject(other);
      others.push(other);
    }
    // A resumed run may reach a submission before it names the targets again.
    for (const t of [target, ...others]) await this.bases.freeze(t);
    const receipt = this.resolved(target, others);
    if (typeof receipt === "string") return reject(receipt);
    const draft: Wire.ProposalDraft = {
      ...args,
      target,
      edits: args.edits.map(wireEdit),
      additional_files: (args.additional_files ?? []).map((file, i) => ({
        target: others[i],
        edits: file.edits.map(wireEdit),
      })),
      handoff: args.handoff ?? null,
    };
    const unsearched = await this.grounding.lookUp(draft.grounding);
    if (unsearched) return reject(unsearched);
    // Other scopes may edit the same files: their accepted edits count
    // against this one until its receipt is kept, so one submits at a time.
    const { ledgerWrites } = this.params;
    const next = ledgerWrites.last
      .catch(() => {})
      .then(async () => {
        const before = this.ledger();
        const outcome = nocturneCore.sinkSubmit({
          draft,
          receipt,
          ledger: before,
          context: this.context(),
          team_people: this.params.scope.teamPeople,
        });
        if ("rejected" in outcome) return reject(describe(outcome.rejected));
        // `outcome.ledger` is the scratch ledger: the scope keeps it only with
        // an accepted receipt, so a draft blame turns away leaves no edit.
        const edited =
          outcome.later_edit && this.blame
            ? await this.blame.check(outcome.later_edit)
            : null;
        if (edited) return reject(describe(edited));

        const { routed } = outcome;
        // A handoff takes no ledger room, so only its issue keeps a run
        // from handing the same problem to the same owner twice.
        if (routed.change === "handoff" && this.handedOffInRun(routed)) {
          return reject(
            "this run already handed this problem off to the same owner: hand off a different problem or owner, or nothing",
          );
        }
        // A person's issue is theirs in every repository, its fingerprint is
        // not: a pending handoff of it from another one is the same handoff.
        if (
          routed.change === "handoff" &&
          routed.audience === "personal" &&
          (await nocturneFeedback.hasPendingPersonalHandoff({
            organizationId: this.params.run.organizationId,
            intentKey: routed.intent_key,
          }))
        ) {
          return reject(
            "this person's handoff of this problem from an earlier run is still pending: hand off a different problem, or nothing",
          );
        }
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
            [
              routed.destination,
              ...routed.additional_files.map((file) => file.destination),
            ],
          ),
        );
      });
    ledgerWrites.last = next;
    return next;
  }

  // === private ===

  /** A run write: one that fails for a lost claim ends the attempt. */
  private async save(): Promise<void> {
    try {
      await this.params.save();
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
    if (result.status === "abstain" || result.status === "resolved_scope") {
      return result;
    }
    // A receipt kept before protected lines were shown says nothing of them:
    // the agent resolves again rather than editing blind.
    if (!("base_state" in result) || !resolved?.protection) {
      return { status: "abstain", reason: RESOLVE_AGAIN };
    }
    if (resolved.base.state !== "existing")
      return { ...result, base_text: baseText(resolved.base) };
    const text = this.bases.text(resolved.destination, resolved.base.hash);
    return text === undefined
      ? { status: "abstain", reason: BASE_CHANGED }
      : { ...result, base_text: text };
  }

  /**
   * When a person's existing file last changed on their computer, pinned
   * with its text: a hint for the agent, never a reason to turn a draft away.
   */
  private baseMtime(
    destination: Wire.Destination,
    base: Wire.Base,
  ): { base_mtime?: string } {
    if (base.state !== "existing" || destination.kind !== "personal") return {};
    const at =
      this.params.progress.setups[destination.owner]?.modified?.[
        destination.path
      ];
    return at === undefined ? {} : { base_mtime: at };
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
      // The cited pieces, each with the text its evidence files show.
      citations: (this.citedWithEvidence ??= withEvidence(
        scope.context.citations,
        this.params.state,
      )),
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

  /**
   * The run's scopes' ledgers together: a person's files take edits from
   * several scopes. Each scope keeps only its own, so a replay adds exactly
   * what its receipts accepted.
   */
  private ledger(): Wire.SinkLedger {
    return mergedLedger(this.params.progress.scopes.map(scopeLedger));
  }

  /**
   * The sink's last resolves of a draft's targets, as `sinkSubmit` takes
   * them, their base texts read again; or why the draft cannot be submitted.
   */
  private resolved(
    target: Wire.TargetRef,
    others: Wire.TargetRef[],
  ): Wire.SinkReceipt | string {
    const primary = this.lastResolve(target);
    if (!primary) return "call resolve_target for this target first";
    if (primary === BASE_CHANGED || "scope" in primary) return primary;
    const additional: Wire.Resolved[] = [];
    for (const other of others) {
      const found = this.lastResolve(other);
      if (found === BASE_CHANGED) return found;
      if (!found || !("file" in found)) {
        return "call resolve_target for every additional file first, then submit";
      }
      additional.push(found.file.resolved);
    }
    return { file: { resolved: primary.file.resolved, additional } };
  }

  /** The last resolve of one target; a file's with its base text read again. */
  private lastResolve(
    target: Wire.TargetRef,
  ): Wire.SinkReceipt | typeof BASE_CHANGED | null {
    const key = JSON.stringify(target);
    const kept = this.params.scope.receipts.findLast(
      (r) =>
        r.tool === "resolve_target" &&
        r.target === key &&
        (r.resolved || r.resolvedScope),
    );
    if (kept?.tool !== "resolve_target") return null;
    if (kept.resolvedScope) return { scope: kept.resolvedScope };
    if (!kept.resolved) return null;
    const { resolved } = kept;
    const { base } = resolved;
    if (base.state !== "existing") {
      return { file: { resolved: { ...resolved, base }, additional: [] } };
    }
    const text = this.bases.text(resolved.destination, base.hash);
    if (text === undefined) return BASE_CHANGED;
    return {
      file: {
        resolved: { ...resolved, base: { ...base, text } },
        additional: [],
      },
    };
  }

  private handedOffInRun(routed: Wire.Routed): boolean {
    return this.params.progress.scopes.some((scope) =>
      scope.receipts.some(
        (r) =>
          r.tool === "submit_proposal" &&
          r.routed?.change === "handoff" &&
          r.routed.intent_key === routed.intent_key,
      ),
    );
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
      (await nocturneFeedback.hasFingerprint({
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

/** Why a kept resolve is not replayed: it predates protected lines. */
const RESOLVE_AGAIN =
  "resolution_outdated: this resolve predates the file's protected lines; call resolve_target again";

/** A base's text as the agent reads it: none for an unread file. */
function baseText(base: Wire.Base | KeptResolved["base"]): string | null {
  switch (base.state) {
    case "existing":
      return "text" in base ? base.text : null;
    case "new":
      return "";
    case "unread":
      return null;
  }
}

/** The lines the agent must keep, counted from 1; none while not known. */
function protectedLines(
  protection: Wire.Protection | null | undefined,
): Wire.ProtectedLines | null {
  return protection?.state === "known"
    ? { ranges: protection.ranges, lines: protection.lines }
    : null;
}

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
    case "personal_handoff":
      return owner ? { kind: "personal_handoff", owner } : noOwner;
    case "repo_handoff":
      return inRepo
        ? { kind: "repo_handoff", repo: inRepo }
        : "no_checkout: this scope has no repository";
  }
}

/** A resolve answer as its receipt keeps it: without the base's text. */
function keptResult(result: Wire.ResolveTargetResult): KeptResolveResult {
  switch (result.status) {
    case "resolved": {
      const { base_text: _, ...kept } = result;
      return kept;
    }
    case "resolved_scope":
    case "abstain":
      return result;
  }
}

/** A scope's own ledger: the one its last accepted submission left. */
function scopeLedger(scope: ScopeProgress): Wire.SinkLedger {
  let ledger: Wire.SinkLedger | null = null;
  for (const r of scope.receipts) {
    if (r.tool === "submit_proposal" && r.ledger !== null) ledger = r.ledger;
  }
  return ledger ?? nocturneCore.sinkLedgerNew();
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
              spent: spentOf(seen, target, 1),
              // Edits fit under another base or protection share no ledger:
              // without a binding the sink takes no more edits there.
              binding: sameBinding(seen, target) ? seen.binding : null,
            }
          : target,
      );
    }
  }
  return { targets: [...byName.values()] };
}

/** Whether two scopes fit their edits of one file on the same base and protection. */
function sameBinding(a: Wire.LedgerTarget, b: Wire.LedgerTarget): boolean {
  return (
    a.base_hash === b.base_hash &&
    a.binding != null &&
    // A binding read back from JSONB may list its keys in another order.
    isDeepStrictEqual(a.binding, b.binding)
  );
}

/**
 * The scope's own ledger after the sink accepted one proposal's edits of
 * `destinations` on the shared ledger `before`, which it returned as `after`.
 */
function ownLedgerAfter(
  own: Wire.SinkLedger,
  before: Wire.SinkLedger,
  after: Wire.SinkLedger,
  destinations: Wire.Destination[],
): Wire.SinkLedger {
  const added = destinations.flatMap((destination) => {
    const name = destinationName(destination);
    const of = (ledger: Wire.SinkLedger) =>
      ledger.targets.find((t) => destinationName(t.destination) === name);
    const now = of(after);
    const was = of(before);
    return now
      ? [
          {
            ...now,
            accepted: now.accepted.slice(was?.accepted.length ?? 0),
            spent: spentOf(now, was, -1),
          },
        ]
      : [];
  });
  return mergedLedger([own, { targets: added }]);
}

/**
 * `a`'s spend plus (`sign` 1) or less (`sign` -1) `b`'s, in raw characters,
 * which add up exactly; a ledger an older version wrote has none.
 */
function spentOf(
  a: Wire.LedgerTarget,
  b: Wire.LedgerTarget | undefined,
  sign: 1 | -1,
): Wire.Spent {
  return {
    changed_chars:
      (a.spent?.changed_chars ?? 0) + sign * (b?.spent?.changed_chars ?? 0),
    grown_chars:
      (a.spent?.grown_chars ?? 0) + sign * (b?.spent?.grown_chars ?? 0),
  };
}

/** A sink error as the agent reads it: its code, then its details. */
function describe(error: Record<string, unknown>): string {
  const { code, ...details } = error;
  return Object.keys(details).length > 0
    ? `${String(code)}: ${JSON.stringify(details)}`
    : String(code);
}
