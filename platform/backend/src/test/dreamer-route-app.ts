import {
  ADMIN_ROLE_NAME,
  EDITOR_ROLE_NAME,
  MEMBER_ROLE_NAME,
} from "@archestra/shared";
import {
  type DreamerChangeKind,
  type DreamerInsightKind,
  type DreamerInsightQuote,
  type DreamerProposalBody,
  DreamerProblemSchema,
  type DreamerRecordFields,
  type DreamerRunStatus,
  type DreamerScope,
  type DreamerSkipReason,
  DreamerTaskSchema,
} from "@archestra/shared/dreamer";
import { and, eq, inArray } from "drizzle-orm";
import { afterEach } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DreamerRunModel from "@/models/dreamer-run";
import { dreamerTransaction } from "@/models/dreamer-write";
import dreamerRoutes from "@/routes/dreamer/dreamer.routes";
import { dreamerCore } from "@/services/dreamer-pipeline/core";
import type { User } from "@/types";
import { type DreamerCitation } from "@/types/dreamer";
import { authenticatedRouteApp, USER_HEADER } from "./authenticated-route-app";
import { overrideConfig } from "./config";
import { publishOver } from "./dreamer-evidence";
import { dreamerProposalBody } from "./dreamer-proposal-body";
import { beforeEach } from "./fixtures";

type EntryRef = { recordId: string; entryId: string };

export interface DreamerTestApp {
  app: FastifyInstanceWithZod;
  organizationId: string;
  /** Editors of the organization. */
  alice: User;
  bob: User;
  carol: User;
  /** An organization admin. */
  admin: User;
  /** A plain member: Dreamer is open to every member. */
  member: User;
  /** The headers that make a request act as the user. */
  as(user: { id: string }): Record<string, string>;
  /** Publish the user's records, as the Miner does, each over whatever is there. */
  publish(
    user: { id: string },
    records: DreamerRecordOverrides[],
  ): Promise<void>;
  /** The id of the user's record of the session. */
  recordId(user: { id: string }, sessionId: string): Promise<string>;
  /**
   * What the dreamer job writes; there is no route for it yet. A run is
   * `done` unless told otherwise: only a finished run has proposals.
   */
  makeRun(status?: DreamerRunStatus): Promise<string>;
  makeInsight(params: {
    runId: string;
    what?: string;
    kind?: DreamerInsightKind;
    description?: string;
    quotes?: DreamerInsightQuote[];
    entries: EntryRef[];
    /** Why the run that curated it made no change for it. */
    noChange?: { reason: string; category: DreamerSkipReason | null };
  }): Promise<string>;
  /**
   * A proposal as the job writes it, made from `insightIds`. Without
   * `citations` it cites the pieces of its insights' entries, as they are now.
   */
  makeProposal(params: {
    runId: string;
    scope: DreamerScope;
    insightIds: string[];
    changeKind?: DreamerChangeKind;
    citations?: DreamerCitation[];
    target?: string;
    intentKey?: string;
    fingerprint?: string;
    /** The change, as the Curator writes it; a rule by default. */
    body?: DreamerProposalBody;
    /** How many pieces support it; 2 by default. */
    supportPieces?: number;
  }): Promise<string>;
}

/** The repo of the records below: a remote, which has a canonical repo. */
export const DREAMER_TEST_REPO = "git@github.com:archestra-ai/archestra.git";

/** The pieces of the insights' entries, cited as a run would cite them. */
async function citationsOf(insightIds: string[]): Promise<DreamerCitation[]> {
  if (insightIds.length === 0) return [];
  const records = schema.dreamerRecordsTable;
  const entries = schema.dreamerInsightEntriesTable;
  const rows = await db
    .selectDistinct({
      pieceKey: records.sessionId,
      userId: records.userId,
      repo: records.repo,
      day: records.day,
      promptHashes: records.promptHashes,
    })
    .from(entries)
    .innerJoin(records, eq(records.id, entries.recordId))
    .where(inArray(entries.insightId, insightIds))
    .orderBy(records.userId, records.sessionId);
  return rows.map(({ repo, promptHashes, ...row }) => ({
    ...row,
    canonicalRepo: dreamerCore.canonicalRepo({ remote: repo }),
    promptHashes,
  }));
}

/** A record's fields; its entries' optional fields may be left out. */
type DreamerRecordOverrides = Partial<
  Omit<DreamerRecordFields, "tasks" | "problems">
> & {
  tasks?: Array<Partial<DreamerRecordFields["tasks"][number]>>;
  problems?: Array<Partial<DreamerRecordFields["problems"][number]>>;
};

/** A record as the Miner writes it; fields given replace these. */
function dreamerRecord(overrides: DreamerRecordOverrides) {
  return {
    sessionId: "session-1",
    repo: DREAMER_TEST_REPO,
    project: "platform",
    day: "2026-12-01",
    title: "Fix the flaky build",
    promptsReviewed: 4,
    minerVersion: "0.1.0",
    tasks: [
      {
        id: "t0",
        did: "Fixed the flaky build",
        skill: "ci-debug",
        steps: "Read the failing log, pinned the runner image. No trouble.",
      },
    ],
    problems: [
      {
        id: "p0",
        what: "Tests timed out on the first run",
        quote: "why is it so slow again",
        skill: null,
        needed: "A note on the slow suite",
      },
    ],
    ...overrides,
  };
}

/**
 * Registers hooks that boot the dreamer routes, turned on, behind the real
 * authentication middleware, with the people above in a fresh organization.
 * Call at describe level; the fields are (re)populated before each test.
 */
export function useDreamerTestApp(): DreamerTestApp {
  overrideConfig({ dreamer: { enabled: true } });

  // populated by the beforeEach below, before any test body runs
  const state = {} as Pick<
    DreamerTestApp,
    "app" | "organizationId" | "alice" | "bob" | "carol" | "admin" | "member"
  >;
  const helpers: Omit<DreamerTestApp, keyof typeof state> = {
    as: (user) => ({ [USER_HEADER]: user.id }),
    async publish(user, records) {
      for (const overrides of records) {
        const { sessionId, tasks, problems, ...fields } =
          dreamerRecord(overrides);
        await publishOver({
          piece: {
            organizationId: ctx.organizationId,
            userId: user.id,
            pieceKey: sessionId,
          },
          record: {
            ...fields,
            tasks: tasks.map((task) => DreamerTaskSchema.parse(task)),
            problems: problems.map((problem) =>
              DreamerProblemSchema.parse(problem),
            ),
            friction: 0,
            promptHashes: [],
          },
        });
      }
    },
    async recordId(user, sessionId) {
      const [record] = await db
        .select({ id: schema.dreamerRecordsTable.id })
        .from(schema.dreamerRecordsTable)
        .where(
          and(
            eq(schema.dreamerRecordsTable.userId, user.id),
            eq(schema.dreamerRecordsTable.sessionId, sessionId),
          ),
        );
      if (!record) throw new Error(`No record of ${sessionId}`);
      return record.id;
    },
    async makeRun(status = "done") {
      const run = await DreamerRunModel.create({
        organizationId: ctx.organizationId,
        startedByUserId: ctx.admin.id,
        pipelineVersion: "4f2c9a1",
      });
      await db
        .update(schema.dreamerRunsTable)
        .set({ status })
        .where(eq(schema.dreamerRunsTable.id, run.id));
      return run.id;
    },
    async makeInsight(params) {
      const [insight] = await db
        .insert(schema.dreamerInsightsTable)
        .values({
          organizationId: ctx.organizationId,
          what: params.what ?? "The build is flaky",
          kind: params.kind ?? "problem",
          description: params.description ?? "",
          quotes: params.quotes ?? [],
          noChange: params.noChange && {
            ...params.noChange,
            runId: params.runId,
          },
          createdRunId: params.runId,
          updatedRunId: params.runId,
        })
        .returning({ id: schema.dreamerInsightsTable.id });
      await dreamerTransaction((tx) =>
        tx.insert(schema.dreamerInsightEntriesTable).values(
          params.entries.map((entry) => ({
            ...entry,
            insightId: insight.id,
            addedRunId: params.runId,
          })),
        ),
      );
      return insight.id;
    },
    async makeProposal(params) {
      const [proposal] = await db
        .insert(schema.dreamerProposalsTable)
        .values({
          organizationId: ctx.organizationId,
          runId: params.runId,
          changeKind: params.changeKind ?? "rule",
          scope: params.scope,
          // As the Curator stores it: canonical.
          repo:
            params.scope === "team"
              ? "github.com/archestra-ai/archestra"
              : null,
          target: params.target ?? "CLAUDE.md",
          body: params.body ?? dreamerProposalBody(),
          sessionsN: params.supportPieces ?? 2,
          sessionsM: 5,
          citations: params.citations ?? (await citationsOf(params.insightIds)),
          intentKey: params.intentKey,
          fingerprint: params.fingerprint,
        })
        .returning({ id: schema.dreamerProposalsTable.id });
      if (params.insightIds.length > 0) {
        await db.insert(schema.dreamerProposalInsightsTable).values(
          params.insightIds.map((insightId) => ({
            proposalId: proposal.id,
            insightId,
          })),
        );
      }
      return proposal.id;
    },
  };
  const ctx: DreamerTestApp = Object.assign(state, helpers);

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    ctx.organizationId = (await makeOrganization()).id;
    ctx.alice = await makeUser({ name: "Alice" });
    ctx.bob = await makeUser({ name: "Bob" });
    ctx.carol = await makeUser({ name: "Carol" });
    ctx.admin = await makeUser({ name: "Ada" });
    ctx.member = await makeUser({ name: "Max" });
    for (const user of [ctx.alice, ctx.bob, ctx.carol]) {
      await makeMember(user.id, ctx.organizationId, {
        role: EDITOR_ROLE_NAME,
      });
    }
    await makeMember(ctx.admin.id, ctx.organizationId, {
      role: ADMIN_ROLE_NAME,
    });
    await makeMember(ctx.member.id, ctx.organizationId, {
      role: MEMBER_ROLE_NAME,
    });
    ctx.app = await authenticatedRouteApp({
      organizationId: ctx.organizationId,
      routes: [dreamerRoutes],
      auditLog: true,
    });
  });

  afterEach(async () => {
    await ctx.app.close();
  });

  return ctx;
}
