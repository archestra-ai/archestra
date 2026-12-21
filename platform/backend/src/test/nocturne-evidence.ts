import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type NocturneEvidenceVersion,
  type NocturnePiece,
  type NocturnePublishedRecord,
  nocturneEvidence,
} from "@/models/nocturne-evidence";
import NocturneRunModel, {
  type NocturneRunDecision,
} from "@/models/nocturne-run";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { NocturneCitation } from "@/types/nocturne";

/** Publish the piece's record over whatever it holds when this is called. */
export async function publishOver(
  params: Omit<Parameters<typeof nocturneEvidence.publish>[0], "version">,
) {
  const { version } = await nocturneEvidence.read({
    piece: params.piece,
    promptHashes: params.record.promptHashes,
  });
  return nocturneEvidence.publish({ ...params, version });
}

/** A Miner's record of one task, with `fields` over it. */
export function minedRecord(
  fields: Partial<NocturnePublishedRecord> = {},
): NocturnePublishedRecord {
  return {
    repo: "git@github.com:Acme/App.git",
    project: "App",
    day: "2026-12-01",
    title: "t",
    promptsReviewed: 3,
    minerVersion: "v2",
    tasks: [{ id: "t0", did: "a", skill: null, steps: "" }],
    problems: [],
    friction: 0,
    promptHashes: [],
    ...fields,
  };
}

/** The person's citation of their piece of `minedRecord`. */
export function citation(userId: string, pieceKey: string): NocturneCitation {
  return {
    pieceKey,
    userId,
    canonicalRepo: "github.com/acme/app",
    day: "2026-12-01",
  };
}

/** A new run, claimed by its worker. */
export async function claimedRun(organizationId: string) {
  const run = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(run.id);
  if (!claimed) throw new Error("the run was not claimed");
  return { id: run.id, claim: claimed.claim };
}

/** Each piece's record id by its key, and its version as a run reads it. */
export async function readEvidence(pieces: NocturnePiece[]) {
  const records: Record<string, string> = {};
  const evidence: Record<string, NocturneEvidenceVersion> = {};
  for (const piece of pieces) {
    const [row] = await db
      .select({ id: schema.nocturneRecordsTable.id })
      .from(schema.nocturneRecordsTable)
      .where(
        and(
          eq(schema.nocturneRecordsTable.organizationId, piece.organizationId),
          eq(schema.nocturneRecordsTable.userId, piece.userId),
          eq(schema.nocturneRecordsTable.sessionId, piece.pieceKey),
        ),
      );
    records[piece.pieceKey] = row.id;
    evidence[row.id] = (
      await nocturneEvidence.read({ piece, promptHashes: null })
    ).version;
  }
  return { records, evidence };
}

type RunInsight = Parameters<
  typeof NocturneRunModel.saveOutput
>[0]["insights"][number];

/** A run's insight over `entries`; `existing` names an earlier one. */
export function runInsight(params: {
  id?: string;
  existing?: boolean;
  entries: RunInsight["entries"];
}): RunInsight {
  return {
    id: params.id ?? crypto.randomUUID(),
    existing: params.existing ?? false,
    what: "w",
    kind: "problem",
    description: "",
    quotes: [],
    revised: false,
    entries: params.entries,
  };
}

/** A run's personal rule for `target`, of the records it cites. */
export function changeDecision(params: {
  target: string;
  citations: Array<NocturneCitation & { recordId: string }>;
  insightIds: string[];
}): NocturneRunDecision {
  return {
    kind: "change",
    changeKind: "rule",
    scope: "personal",
    repo: null,
    body: nocturneProposalBody(),
    sessionsN: params.citations.length,
    sessionsM: params.citations.length,
    fingerprint: params.target,
    intentKey: params.target,
    ...params,
  };
}

/** A personal rule of a finished run, citing `citations` as written. */
export async function finishedProposal(params: {
  organizationId: string;
  citations: NocturneCitation[];
  target?: string;
}) {
  const run = await NocturneRunModel.create({
    organizationId: params.organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  await db
    .update(schema.nocturneRunsTable)
    .set({ status: "done" })
    .where(eq(schema.nocturneRunsTable.id, run.id));
  const [proposal] = await db
    .insert(schema.nocturneProposalsTable)
    .values({
      organizationId: params.organizationId,
      runId: run.id,
      changeKind: "rule",
      scope: "personal",
      target: params.target ?? "CLAUDE.md",
      body: nocturneProposalBody(),
      sessionsN: 1,
      sessionsM: 1,
      citations: params.citations,
    })
    .returning({ id: schema.nocturneProposalsTable.id });
  return { runId: run.id, proposalId: proposal.id };
}
