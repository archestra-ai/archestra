import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { EMBEDDING_BATCH_SIZE } from "@archestra/shared";
import { NocturneProposalBodySchema } from "@archestra/shared/nocturne";
import { and, eq, sql } from "drizzle-orm";
import { HttpResponse, http, passthrough } from "msw";
import { onTestFinished, vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import AgentSetupItemModel from "@/models/agent-setup-item";
import CodingSessionModel from "@/models/coding-session";
import GuardrailsPolicyModel from "@/models/guardrails-policy";
import NocturneApplyModel from "@/models/nocturne-apply";
import { nocturneEvidence } from "@/models/nocturne-evidence";
import NocturneLabelModel from "@/models/nocturne-label";
import NocturneRunModel from "@/models/nocturne-run";
import NocturneSettingsModel from "@/models/nocturne-settings";
import NocturneTrajectoryModel from "@/models/nocturne-trajectory";
import NocturneUserSettingsModel from "@/models/nocturne-user-settings";
import { nocturneTransaction } from "@/models/nocturne-write";
import TaskModel from "@/models/task";
import {
  sha256,
  signedInDevice,
} from "@/routes/session-upload/session-upload.test-helpers";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import { afterAll, test as base, beforeAll, describe, expect } from "@/test";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import { useMswServer } from "@/test/msw";
import { publishOver } from "@/test/nocturne-evidence";
import { nocturnePromptHash } from "@/test/nocturne-prompt-hash";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { NocturnePromptHash } from "@/types/nocturne";
import { nocturneService, enqueueNocturneRun } from "./nocturne";
import { handleNocturneRun } from "./nocturne-job";
import { nocturneCore } from "./nocturne-pipeline/core";
import { MINER_CONCURRENCY } from "./nocturne-pipeline/stages/mine";
import { getNocturneSettings } from "./nocturne-settings";

const BASE_URL = "https://llm.test/v1";
/** The run's model (the Curator's); the Miner and the Grouper have their own. */
const MODEL = "nocturne-model";
const MINER_MODEL = "nocturne-miner-model";
const GROUPER_MODEL = "nocturne-grouper-model";
/** The repository of the sessions, cloned from a local fixture (see beforeAll). */
const REPO = "https://github.com/acme/app.git";
const CANONICAL = "github.com/acme/app";
/** A repository with no fixture: its clone fails. */
const OTHER_REPO = "https://github.com/acme/other.git";
/** A repository whose deploy skill changed the day before the run. */
const LATER_REPO = "https://github.com/acme/later.git";

const server = useMswServer();

/**
 * github.com, as git reaches it in these tests: its repositories are local
 * bare ones, so the job clones as it does in production, offline. The
 * checkout's git reads no host configuration, so the remote URL is the one
 * thing swapped. The checkouts go to a cache of their own.
 */
let gitWorld: { dir: string; cache: string };
const gitRemotes = vi.hoisted(() => ({ dir: "" }));
vi.mock("./nocturne-repo-checkout", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("./nocturne-repo-checkout")>();
  return {
    ...actual,
    materializeRepoCheckout: (
      ...[params, options]: Parameters<typeof actual.materializeRepoCheckout>
    ) =>
      actual.materializeRepoCheckout(params, {
        ...options,
        remoteUrlOf: ({ owner, name }) =>
          `file://${gitRemotes.dir}/${owner}/${name}.git`,
      }),
  };
});

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "nocturne-job-test-"));
  const remotes = join(dir, "remotes");
  await fixtureRepo(join(remotes, "acme", "app.git"), {
    "AGENTS.md": "# Agents\n\nRun the tests with `make test`.\n",
    "CLAUDE.md": { link: "AGENTS.md" },
    "README.md": "# App\n\nA small app.\n",
    ".agents/skills/deploy/SKILL.md":
      "---\nname: deploy\n---\n# Deploy\n\nRun `make deploy`.\n",
    Makefile: "deploy:\n\tscripts/deploy.sh\n",
    "scripts/release.sh": "#!/bin/sh\nmake deploy-login\nmake deploy\n",
    // A doc whose path is no glob. It names `make deploy-login-check`, which
    // does not document `make deploy-login`: facts are whole tokens.
    "docs/[id].mdx":
      "# Checks\n\nRun `make deploy-login-check`, then `make lint-docs`.\n",
    // The scripts a `pnpm` command may run.
    "package.json": JSON.stringify({
      name: "app",
      scripts: { "deploy-login": "scripts/release.sh" },
    }),
    // A lockfile's strings are no facts of the repo.
    "web/pnpm-lock.yaml": "packages:\n  make-lock-only-target: 1.0.0\n",
    // Tracked files no proposal may take as its base.
    "assets/blob.txt": "text\u0000then bytes\n",
    "docs/huge.txt": "a line of the long file\n".repeat(12_000),
  });
  // Its deploy skill changed the day before the run, after every session.
  await fixtureRepo(
    join(remotes, "acme", "later.git"),
    {
      "AGENTS.md": "# Agents\n\nRun the tests with `make test`.\n",
      ".agents/skills/deploy/SKILL.md":
        "---\nname: deploy\n---\n# Deploy\n\nRun `make deploy`.\n",
      "scripts/release.sh": "#!/bin/sh\nmake deploy-login\nmake deploy\n",
    },
    {
      date: `${daysAgo(1)}T12:00:00Z`,
      files: {
        ".agents/skills/deploy/SKILL.md":
          "---\nname: deploy\n---\n# Deploy\n\nRun `make deploy-login` first.\n",
      },
    },
  );
  gitRemotes.dir = remotes;
  gitWorld = { dir, cache: config.nocturne.repoCacheDir };
  config.nocturne.repoCacheDir = join(dir, "cache");
});

afterAll(async () => {
  config.nocturne.repoCacheDir = gitWorld.cache;
  // The checkouts are read-only; give write back so they can go.
  execFileSync("chmod", ["-R", "u+w", gitWorld.dir]);
  await rm(gitWorld.dir, { recursive: true, force: true });
});

/**
 * A bare repository at `bare` of one commit with `files` (a link by its
 * target), made long before any session, and a `later` commit if given.
 */
async function fixtureRepo(
  bare: string,
  files: Record<string, string | { link: string }>,
  later?: { date: string; files: Record<string, string> },
) {
  const work = `${bare}.work`;
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args],
      { cwd, env: gitFreeEnv(), encoding: "utf8" },
    );
  // Blame dates a line by its commit: the setup stood before the sessions.
  const commitAt = (date: string) =>
    execFileSync(
      "git",
      ["-c", "user.name=t", "-c", "user.email=t@example.com"].concat([
        "commit",
        "--quiet",
        "-m",
        "fixture",
      ]),
      { cwd: work, env: { ...gitFreeEnv(), GIT_COMMITTER_DATE: date } },
    );
  const write = async (all: typeof files) => {
    for (const [file, content] of Object.entries(all)) {
      await mkdir(dirname(join(work, file)), { recursive: true });
      if (typeof content === "string") {
        await writeFile(join(work, file), content);
      } else {
        await symlink(content.link, join(work, file));
      }
    }
    git(work, "add", "-A");
  };
  await mkdir(work, { recursive: true });
  git(work, "init", "--quiet", "--initial-branch=main");
  await write(files);
  commitAt("2020-01-01T00:00:00Z");
  if (later) {
    await write(later.files);
    commitAt(later.date);
  }
  git(dirname(bare), "clone", "--quiet", "--bare", work, bare);
}

function gitFreeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith("GIT_")),
  );
}

/**
 * The model, answering each request by its model: the Miner with a record,
 * the Grouper groups every entry it is shown, and the Curator's agent goes
 * by `agent` (by default {@link proposeRule}). `before` sees each request
 * first and may answer it with text instead.
 */
function serveModel(
  before?: (prompt: string, model: string) => string | undefined,
  agent: AgentScript = proposeRule,
) {
  const prompts: string[] = [];
  const systems: string[] = [];
  const bodies: ProviderRequest[] = [];
  const models: string[] = [];
  const turns: AgentTurn[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as ProviderRequest;
      bodies.push(body);
      const prompt =
        body.messages.find(({ role }) => role === "user")?.content ?? "";
      prompts.push(prompt);
      systems.push(
        body.messages.find(({ role }) => role === "system")?.content ?? "",
      );
      models.push(body.model);
      const text = before?.(prompt, body.model);
      if (text !== undefined) return completion(text);
      if (body.model === GROUPER_MODEL) return completion(GROUPED);
      if (body.model === MODEL) {
        const turn = agentTurn(body);
        turns.push(turn);
        return toolCalls(
          turn.n,
          agent(turn).map((call) => (call === FINISH ? finishFor(turn) : call)),
        );
      }
      throw new Error(`No scripted answer for ${body.model}`);
    }),
  );
  return {
    prompts,
    /** The model each request went to, in order. */
    models,
    grouper: () => prompts.filter((_, k) => models[k] === GROUPER_MODEL),
    /** The system prompt of each Grouper request. */
    grouperSystems: () => systems.filter((_, k) => models[k] === GROUPER_MODEL),
    /** Every request body, as the provider got it. */
    bodies,
    /** The Curator agent's turns, as the provider got them. */
    turns,
  };
}

type ProviderRequest = {
  model: string;
  messages: Array<{
    role: string;
    content: string;
    tool_calls?: Array<{
      id: string;
      function: { name: string; arguments: string };
    }>;
    tool_call_id?: string;
  }>;
};

/**
 * What the agent was told, from its first user message, and each insight's
 * entries as its evidence file lists them.
 */
type AgentBrief = {
  canonical_repo: string | null;
  run_proposals: Array<{ repo: string; change: string; target: string }>;
  evidence_root?: string;
  steering?: { organization?: string; personal?: string };
  rejected_feedback: Array<{ feedback: string | null }>;
  merged_proposals: Array<{ change: string; path: string | null }>;
  insights: Array<{
    insight_id: string;
    what: string;
    kind: string | null;
    description: string;
    sessions: number;
    pieces: number;
    evidence_file: string;
    evidence: Array<{ piece: string; day: string }>;
  }>;
};

/** One request of the Curator's agent: its turn, brief and tool results so far. */
type AgentTurn = {
  n: number;
  brief: AgentBrief;
  /** The evidence files of the brief's insights, as they were on disk. */
  evidence: { dir: string; texts: Record<string, string> } | null;
  /** Each host tool's result, in order: `{ status, ... }`. */
  results: Array<Record<string, unknown> & { status: string }>;
  /** The insights of the agent's accepted submissions so far. */
  covered: string[];
  /** The insights whose skip was refused for an open proposal so far. */
  pending: string[];
};

type AgentCall = { name: string; args: Record<string, unknown> };
type AgentScript = (turn: AgentTurn) => AgentCall[];

function agentTurn(body: ProviderRequest): AgentTurn {
  const user = body.messages.find(({ role }) => role === "user");
  // The agent sends its brief as a fenced JSON block.
  const fenced = /```json\n([\s\S]*)\n```/.exec(user?.content ?? "");
  const results = body.messages.flatMap((message) => {
    if (message.role !== "tool") return [];
    const parsed = toolResult(message.content);
    return typeof parsed.status === "string"
      ? [parsed as AgentTurn["results"][number]]
      : [];
  });
  const accepted = new Set(
    body.messages.flatMap((message) =>
      message.role === "tool" &&
      message.tool_call_id &&
      toolResult(message.content).status === "accepted"
        ? [message.tool_call_id]
        : [],
    ),
  );
  const covered = body.messages.flatMap((message) =>
    (message.tool_calls ?? []).flatMap((call) =>
      call.function.name === "submit_proposal" && accepted.has(call.id)
        ? (JSON.parse(call.function.arguments) as { insight_ids: string[] })
            .insight_ids
        : [],
    ),
  );
  const brief = JSON.parse(fenced?.[1] ?? "{}") as AgentBrief;
  const files = (brief.insights ?? []).map((insight) =>
    evidenceFile(insight.evidence_file),
  );
  brief.insights = brief.insights?.map((insight, k) => ({
    ...insight,
    // `## <entry> piece=<piece> owner=<owner> kind=<kind> day=<day>`
    evidence: [
      ...files[k].text.matchAll(
        /^## \S+ piece=(\S+) owner=\S+ kind=\S+ day=(\S+)/gm,
      ),
    ].map(([, piece, day]) => ({ piece, day })),
  }));
  return {
    n: body.messages.filter(({ role }) => role === "assistant").length,
    brief,
    evidence: files[0]
      ? {
          dir: files[0].dir,
          texts: Object.fromEntries(
            (brief.insights ?? []).map((insight, k) => [
              insight.insight_id,
              files[k].text,
            ]),
          ),
        }
      : null,
    results,
    covered,
    pending: body.messages.flatMap(({ role, content }) =>
      role === "tool" ? openProposalInsights(content) : [],
    ),
  };
}

/** The insights of the open proposals a refused skip shows, as fenced JSON. */
function openProposalInsights(content: string): string[] {
  const shown = /```json\n([\s\S]*)\n```/.exec(content)?.[1];
  if (!shown) return [];
  const proposals = JSON.parse(shown) as Array<{ insight_ids: string[] }>;
  return proposals.flatMap(({ insight_ids }) => insight_ids);
}

/** A tool's result: a JSON object, or a file tool's plain text (no status). */
function toolResult(content: string): Record<string, unknown> {
  try {
    return JSON.parse(content) as Record<string, unknown>;
  } catch {
    return {};
  }
}

/**
 * An insight's evidence file (`/evidence/<name>`), read where the job wrote
 * it: the scope's evidence dir exists while its agent runs.
 */
function evidenceFile(file: string): { dir: string; text: string } {
  const root = realpathSync(tmpdir());
  for (const name of readdirSync(root)) {
    if (!name.startsWith("nocturne-evidence-")) continue;
    const dir = join(root, name);
    try {
      return { dir, text: readFileSync(join(dir, basename(file)), "utf8") };
    } catch {}
  }
  throw new Error(`No evidence file ${file} while the agent runs`);
}

/** Every piece the brief's insights cite. */
function piecesOf(brief: AgentBrief): string[] {
  return [
    ...new Set(
      brief.insights.flatMap(({ evidence }) => evidence.map((e) => e.piece)),
    ),
  ];
}

const RULE_TARGET = { kind: "repo_file", rel_path: "AGENTS.md" };
const RULE_LINE =
  "Renew the deploy login with `make deploy-login` before a release.\n";

/** A submission of `RULE_LINE` to the repo's rule file, from the brief. */
function ruleProposal(
  brief: AgentBrief,
  grounding = "make deploy-login",
): AgentCall {
  return {
    name: "submit_proposal",
    args: {
      insight_ids: brief.insights.map(({ insight_id }) => insight_id),
      change: "rule",
      target: RULE_TARGET,
      edits: [{ old: "", new: RULE_LINE }],
      citations: piecesOf(brief),
      grounding: [{ kind: "command", value: grounding }],
      rationale: "Renew the deploy login before a release",
    },
  };
}

function resolve(brief: AgentBrief, target: object = RULE_TARGET): AgentCall {
  return {
    name: "resolve_target",
    args: { target, citations: piecesOf(brief) },
  };
}

/** Stands for {@link finishFor} of the turn in an agent script. */
const FINISH: AgentCall = { name: "finish_curation", args: { skipped: [] } };

/**
 * Finishes with every insight the agent got no accepted proposal for; an open
 * proposal on one stands.
 */
function finishFor({ brief, covered, pending: open }: AgentTurn): AgentCall {
  const done = new Set(covered);
  const pending = new Set(open);
  return {
    name: "finish_curation",
    args: {
      skipped: (brief.insights ?? [])
        .filter(({ insight_id }) => !done.has(insight_id))
        .map(({ insight_id }) => ({
          insight_id,
          category: pending.has(insight_id)
            ? "pending_stands"
            : "not_actionable",
          detail: "no grounded change",
          // To keep it after "not_actionable", the agent says what that missed.
          ...(pending.has(insight_id) && {
            first_reason_missed: "the failure is still there",
          }),
        })),
    },
  };
}

/** The default agent: resolves the rule file, proposes one rule, finishes. */
const proposeRule: AgentScript = ({ n, brief }) => {
  switch (n) {
    case 0:
      return [resolve(brief)];
    case 1:
      return [ruleProposal(brief)];
    default:
      return [FINISH];
  }
};

/** As `proposeRule`, and says why past the open proposal of the same rule. */
const repeatRule: AgentScript = (turn) => {
  if (turn.n !== 1) return proposeRule(turn);
  const { name, args } = ruleProposal(turn.brief);
  return [{ name, args: { ...args, beyond_open: "one more session" } }];
};

/** A chat completion of the model with `content`. */
function completion(content: string) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content },
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

/** A chat completion of the model calling `calls` in turn `n`. */
function toolCalls(n: number, calls: AgentCall[]) {
  return HttpResponse.json({
    id: "chatcmpl-test",
    object: "chat.completion",
    created: 0,
    model: MODEL,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: null,
          tool_calls: calls.map((call, k) => ({
            id: `call-${n}-${k}`,
            type: "function",
            function: { name: call.name, arguments: JSON.stringify(call.args) },
          })),
        },
        finish_reason: "tool_calls",
      },
    ],
    usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
  });
}

/** The model a chat completion request is for. */
async function modelOf(request: Request): Promise<string> {
  const body = (await request.clone().json()) as { model: string };
  return body.model;
}

/** A Miner's record of one problem, whatever the session. */
const MINED = JSON.stringify({
  problems: [{ id: "", what: "The deploy login expired once more" }],
});

/**
 * The entry of every session of the tests: its record's one problem, as the
 * core names it (`<first 8 characters of the session>:p0`).
 */
const ENTRIES = [
  "aaaa1111",
  "bbbb2222",
  "cccc3333",
  "dddd4444",
  "dddd5555",
  "eeee6666",
  "ffff7777",
  "gggg8888",
  "hhhh9999",
  "iiii0000",
  "jjjj1111",
].map((session) => `${session}:p0`);

/**
 * The Grouper's one answer to every call: each entry into the first insight
 * of the lane, and one new insight of them all. The core keeps only what
 * the call may group: the entries it shows, a new insight only with entries
 * of two sessions, one of them new.
 */
const GROUPED = JSON.stringify({
  into: ENTRIES.map((id) => ({ id, insight: "G1" })),
  new: [
    {
      kind: "problem",
      what: "The deploy login expires",
      description:
        "The deploy login expires before a release; renewing it fixes the deploy.",
      ids: ENTRIES,
      quotes: ENTRIES.slice(0, 2),
    },
  ],
});

type Fixtures = {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: (input?: { name?: string }) => Promise<{ id: string }>;
  makeSecret: (input: {
    secret: Record<string, string>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string | null,
    overrides: { provider: "openai" | "openrouter" | "jev"; baseUrl: string },
  ) => Promise<{ id: string }>;
};

/** An organization whose default model is the one above, and two people. */
async function setup(fixtures: Fixtures, options?: { model?: boolean }) {
  const organization = await fixtures.makeOrganization();
  const alice = await fixtures.makeUser({ name: "Alice" });
  const bob = await fixtures.makeUser({ name: "Bob" });
  if (options?.model !== false) {
    const secret = await fixtures.makeSecret({
      secret: { apiKey: "test-key" },
    });
    const key = await fixtures.makeLlmProviderApiKey(
      organization.id,
      secret.id,
      { provider: "openai", baseUrl: BASE_URL },
    );
    const model = await ModelModel.create({
      provider: "openai",
      modelId: MODEL,
      externalId: `openai/${MODEL}`,
      inputModalities: ["text"],
      outputModalities: ["text"],
      outputLength: 4096,
    });
    const [miner, grouper] = await Promise.all(
      [MINER_MODEL, GROUPER_MODEL].map((modelId) =>
        ModelModel.create({
          provider: "openai",
          modelId,
          externalId: `openai/${modelId}`,
          inputModalities: ["text"],
          outputModalities: ["text"],
          outputLength: 4096,
        }),
      ),
    );
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
      miner.id,
      grouper.id,
    ]);
    await OrganizationModel.patch(organization.id, {
      defaultLlmApiKeyId: key.id,
      defaultModelId: model.id,
    });
    // The run keeps the organization's model; the Miner and the Grouper
    // each have their own.
    await NocturneSettingsModel.put({
      organizationId: organization.id,
      minerLlmApiKeyId: key.id,
      minerModelId: miner.id,
      runLlmApiKeyId: null,
      runModelId: null,
      grouperLlmApiKeyId: null,
      grouperModelId: grouper.id,
      minerBatch: false,
      thresholds: (await getNocturneSettings(organization.id))
        .defaultThresholds,
    });
  }

  const devices = new Map<string, string>();
  /**
   * A session the person uploaded, that day, with this many prompts five
   * minutes apart. With one prompt it is too short for the Miner to call.
   */
  const upload = async (params: {
    user: { id: string };
    sessionId: string;
    day: string;
    prompts?: number;
    repo?: string;
  }) => {
    let deviceId = devices.get(params.user.id);
    if (!deviceId) {
      deviceId = (
        await signedInDevice({
          organizationId: organization.id,
          userId: params.user.id,
        })
      ).deviceId;
      devices.set(params.user.id, deviceId);
    }
    const text = `${Array.from({ length: params.prompts ?? 1 }, (_, n) =>
      JSON.stringify({
        type: "user",
        timestamp: `${params.day}T10:${String(5 * n).padStart(2, "0")}:00Z`,
        message: { role: "user", content: `prompt ${n}` },
      }),
    ).join("\n")}\n`;
    const entry = {
      path: `${params.sessionId}.jsonl`,
      size: Buffer.byteLength(text),
      sha256: sha256(text),
    };
    const owner = { organizationId: organization.id, userId: params.user.id };
    await CodingSessionModel.upsert({
      owner,
      desktopDeviceId: deviceId,
      clientId: "claude-code",
      sessionId: params.sessionId,
      body: {
        repo: params.repo ?? REPO,
        project: "demo",
        title: "",
        startedAt: null,
        endedAt: new Date(`${params.day}T12:00:00Z`),
        checkout: "",
        files: [entry],
      },
    });
    const session = await CodingSessionModel.find({
      owner,
      clientId: "claude-code",
      sessionId: params.sessionId,
    });
    if (!session) throw new Error("the session was not stored");
    await CodingSessionModel.putFile({
      codingSessionId: session.id,
      ...entry,
      gzip: gzipSync(text),
    });
  };

  /** A session the person uploaded, with its record of one problem. */
  const record = async (params: {
    user: { id: string };
    sessionId: string;
    day: string;
    what: string;
    quote?: string;
    prompts?: number;
    repo?: string;
  }) => {
    await upload(params);
    await publishOver({
      piece: {
        organizationId: organization.id,
        userId: params.user.id,
        pieceKey: params.sessionId,
      },
      record: {
        repo: params.repo ?? REPO,
        project: "demo",
        day: params.day,
        title: params.what,
        promptsReviewed: 3,
        minerVersion: "0.1.0",
        friction: 0,
        promptHashes: Array.from({ length: params.prompts ?? 1 }, (_, n) =>
          nocturnePromptHash({
            sessionId: params.sessionId,
            position: n,
            text: `prompt ${n}`,
          }),
        ),
        tasks: [],
        problems: [
          {
            id: "p0",
            what: params.what,
            quote: params.quote ?? "the deploy login again",
            skill: null,
            needed: "Renew the login first",
          },
        ],
      },
    });
  };

  /** A run, not yet handled. */
  const create = async (sessionsLimit?: number) =>
    (
      await NocturneRunModel.create({
        organizationId: organization.id,
        startedByUserId: alice.id,
        pipelineVersion: "test",
        sessionsLimit,
      })
    ).id;

  const run = async (sessionsLimit?: number) => {
    const id = await create(sessionsLimit);
    await handleNocturneRun({ runId: id }, { taskId: "task" });
    return id;
  };

  return { organization, alice, bob, upload, record, create, run };
}

type World = Awaited<ReturnType<typeof setup>>;

const test = base.extend<{ world: World }>({
  world: async (
    { makeOrganization, makeUser, makeSecret, makeLlmProviderApiKey },
    use,
  ) => {
    await use(
      await setup({
        makeOrganization,
        makeUser,
        makeSecret,
        makeLlmProviderApiKey,
      }),
    );
  },
});

/** The UTC day `days` before today, `YYYY-MM-DD`: the run's day is today. */
function daysAgo(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
}

async function runRow(id: string) {
  const [row] = await db
    .select()
    .from(schema.nocturneRunsTable)
    .where(eq(schema.nocturneRunsTable.id, id));
  return row;
}

/** Alice's own deploy skill, of `text`. */
async function ownDeploySkill(world: World, text: string, mtime?: Date) {
  await AgentSetupItemModel.replace({
    owner: { organizationId: world.organization.id, userId: world.alice.id },
    items: [
      {
        kind: "skill",
        path: "~/.claude/skills/deploy/SKILL.md",
        label: "deploy",
        name: "deploy",
        scope: "personal",
        description: "",
        sha256: sha256(text),
        text,
        mtime,
      },
    ],
  });
}

/** A first run's proposal, which Alice then dismisses. */
async function dismissedProposal(world: World) {
  serveModel();
  await world.run();
  const [first] = await db.select().from(schema.nocturneProposalsTable);
  await NocturneLabelModel.upsert({
    organizationId: world.organization.id,
    targetType: "proposal",
    targetId: first.id,
    label: "bad",
    feedback: "Not how we release",
    userId: world.alice.id,
  });
  return first;
}

/** A session after {@link threeSessions}, Bob's unless `user` is given. */
async function fourthSession(world: World, user: { id: string } = world.bob) {
  await world.record({
    user,
    sessionId: "dddd4444-0004",
    day: daysAgo(13),
    what: "The deploy login expired on Friday",
  });
}

/** An active insight of `what`, with the record's one entry. */
async function insightOf(world: World, record: { id: string }, what: string) {
  const [insight] = await db
    .insert(schema.nocturneInsightsTable)
    .values({ organizationId: world.organization.id, what, kind: "problem" })
    .returning();
  await nocturneTransaction((tx) =>
    tx.insert(schema.nocturneInsightEntriesTable).values({
      insightId: insight.id,
      recordId: record.id,
      entryId: "p0",
    }),
  );
}

/** Deletes Bob's one record, as he would. */
async function retractor(world: World) {
  const [bobs] = await db
    .select()
    .from(schema.nocturneRecordsTable)
    .where(eq(schema.nocturneRecordsTable.userId, world.bob.id));
  return () =>
    nocturneService.deleteRecord({
      caller: { organizationId: world.organization.id, userId: world.bob.id },
      id: bobs.id,
    });
}

type Task = NonNullable<Awaited<ReturnType<typeof TaskModel.dequeue>>>;

/** A run whose queued task worker A has taken. */
async function queuedRun(world: World) {
  const id = await world.create();
  await enqueueNocturneRun(id);
  const task = await TaskModel.dequeue(["nocturne_run_v2"]);
  if (!task) throw new Error("the task was not queued");
  return { id, workerA: { taskId: task.id, claim: task.claim } };
}

/** The sweep finds the worker's task stalled and puts it back in the queue. */
async function sweep({ taskId }: { taskId: string }) {
  await db.execute(sql`
    update tasks set heartbeat_at = now() - interval '1 hour'
    where id = ${taskId}`);
  expect(await TaskModel.resetStuckTasks(60_000)).toHaveLength(1);
}

/** Worker B takes the swept task, without waiting out its backoff. */
async function takeSwept({ taskId }: { taskId: string }): Promise<Task> {
  await db.execute(sql`
    update tasks set scheduled_for = now() - interval '1 minute'
    where id = ${taskId}`);
  const task = await TaskModel.dequeue(["nocturne_run_v2"]);
  if (!task) throw new Error("the task was not swept");
  return task;
}

/** Handles run `id` until `shutdown` stops its worker. */
async function runUntilShutdown(id: string, shutdown: AbortController) {
  await expect(
    handleNocturneRun(
      { runId: id },
      { taskId: "task", shutdownSignal: shutdown.signal },
    ),
  ).rejects.toBeInstanceOf(TaskInterruptedByShutdownError);
}

/** Alice's sessions, each long enough for the Miner to review. */
async function longSessions(world: World, count: number) {
  for (let k = 0; k < count; k++) {
    await world.upload({
      user: world.alice,
      sessionId: `long-session-${String(k + 1).padStart(4, "0")}`,
      day: daysAgo(10 + (k % 30)),
      prompts: 3,
    });
  }
}

/** Resolves once `condition` holds, or after three seconds. */
async function waitFor(condition: () => boolean): Promise<void> {
  for (let k = 0; k < 150 && !condition(); k++) await tick();
}

function tick(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 20));
}

/** Time for a worker that kept going to show it: a call, or a write. */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 500));
}

const BOBS_PROBLEM = "The deploy login expired in the release";

/** The run's failed curator scopes, as their trajectories keep them. */
async function scopeFailures(world: World, runId: string) {
  const trajectories = await db
    .select({ outcome: schema.nocturneCuratorTrajectoriesTable.outcome })
    .from(schema.nocturneCuratorTrajectoriesTable)
    .where(
      and(
        eq(
          schema.nocturneCuratorTrajectoriesTable.organizationId,
          world.organization.id,
        ),
        eq(schema.nocturneCuratorTrajectoriesTable.runId, runId),
      ),
    );
  return trajectories.flatMap(({ outcome }) =>
    outcome?.kind === "failed" && outcome.failure ? [outcome.failure] : [],
  );
}

/** A repository's scope, of {@link threeSessions}, and Alice's own. */
async function twoScopes(world: World) {
  await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
  await threeSessions(world);
  for (const [sessionId, days] of [
    ["gggg8888-0008", 16],
    ["hhhh9999-0009", 15],
  ] as const) {
    await world.record({
      user: world.alice,
      sessionId,
      day: daysAgo(days),
      what: "The deploy login expired",
      repo: "",
    });
  }
}

async function proposalIds(): Promise<string[]> {
  const table = schema.nocturneProposalsTable;
  return (await db.select({ id: table.id }).from(table)).map(({ id }) => id);
}

async function threeSessions(world: World) {
  await world.record({
    user: world.alice,
    sessionId: "aaaa1111-0001",
    day: daysAgo(16),
    what: "The deploy login expired",
  });
  await world.record({
    user: world.alice,
    sessionId: "bbbb2222-0002",
    day: daysAgo(15),
    what: "The deploy login expired again",
  });
  await world.record({
    user: world.bob,
    sessionId: "cccc3333-0003",
    day: daysAgo(14),
    what: BOBS_PROBLEM,
  });
}

const MANY_QUOTE = "my own words about the flaky step";

/** What the entry of the `k`th of {@link manySessions} says it is. */
function stepOf(k: number): string {
  return `flaky step ${k} failed`;
}

/**
 * The organization's embedding model, which places the even sessions'
 * entries and the odd ones' on two topics. The inputs of each provider
 * batch, in order; `arrived` runs as a batch arrives, before it is answered.
 */
async function embeddingTopics(
  world: World,
  fixtures: Pick<Fixtures, "makeSecret" | "makeLlmProviderApiKey">,
  arrived?: (inputs: string[]) => Promise<void>,
): Promise<string[][]> {
  const secret = await fixtures.makeSecret({ secret: { apiKey: "test-key" } });
  const key = await fixtures.makeLlmProviderApiKey(
    world.organization.id,
    secret.id,
    { provider: "openai", baseUrl: BASE_URL },
  );
  await OrganizationModel.patch(world.organization.id, {
    embeddingChatApiKeyId: key.id,
    embeddingModel: "text-embedding-3-small",
    embeddingDimensions: 2,
  });
  const embedded: string[][] = [];
  server.use(
    http.post(`${BASE_URL}/embeddings`, async ({ request }) => {
      const body = (await request.json()) as { input: string[] };
      embedded.push(body.input);
      await arrived?.(body.input);
      const floats = new Float32Array(
        body.input.flatMap((text) => (/even/.test(text) ? [1, 0] : [0, 1])),
      );
      return HttpResponse.json({
        object: "list",
        data: body.input.map((_, index) => ({
          object: "embedding",
          embedding: Buffer.from(floats.buffer, index * 8, 8).toString(
            "base64",
          ),
          index,
        })),
        model: "text-embedding-3-small",
        usage: { prompt_tokens: 10, total_tokens: 10 },
      });
    }),
  );
  return embedded;
}

/** `n` sessions of Alice's in one repository, each with its record of one problem. */
async function manySessions(world: World, n: number) {
  for (let k = 0; k < n; k++) {
    await world.record({
      user: world.alice,
      sessionId: `m${String(k).padStart(7, "0")}-${k}`,
      day: daysAgo(10 + (k % 5)),
      what: `The ${k % 2 === 0 ? "even" : "odd"} ${stepOf(k)}`,
      quote: MANY_QUOTE,
    });
  }
}

describe("handleNocturneRun", () => {
  test("stores insights and proposals, and a second run adds to the same insight", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel();

    const first = await world.run();

    expect(await runRow(first)).toMatchObject({
      status: "done",
      error: null,
      finishedAt: expect.any(Date),
    });
    const insights = await db.select().from(schema.nocturneInsightsTable);
    expect(insights).toHaveLength(1);
    const [insight] = insights;
    const recordIds = new Map(
      (await db.select().from(schema.nocturneRecordsTable)).map((row) => [
        row.sessionId,
        row.id,
      ]),
    );
    // The Grouper names its quotes by entry; the run stores them by record
    // entry, with the entry's text.
    expect(insight).toMatchObject({
      what: "The deploy login expires",
      kind: "problem",
      description: expect.stringMatching(/\S/),
      quotes: ["aaaa1111-0001", "bbbb2222-0002"].map((session) => ({
        recordId: recordIds.get(session),
        entryId: "p0",
        text: expect.stringMatching(/\S/),
      })),
      createdRunId: first,
      updatedRunId: first,
    });
    const entriesOf = async (insightId: string) =>
      db
        .select()
        .from(schema.nocturneInsightEntriesTable)
        .where(eq(schema.nocturneInsightEntriesTable.insightId, insightId));
    expect(await entriesOf(insight.id)).toEqual(
      expect.arrayContaining(
        ["aaaa1111-0001", "bbbb2222-0002", "cccc3333-0003"].map((session) =>
          expect.objectContaining({
            recordId: recordIds.get(session),
            entryId: "p0",
            addedRunId: first,
          }),
        ),
      ),
    );

    // The rule: from three sessions of two people in one repo, so the team's,
    // in the repo's rule file, cited piece by piece at the evidence it read.
    const [proposal] = await db
      .select()
      .from(schema.nocturneProposalsTable)
      .where(eq(schema.nocturneProposalsTable.runId, first));
    expect(proposal).toMatchObject({
      changeKind: "rule",
      scope: "team",
      repo: CANONICAL,
      target: "AGENTS.md",
      sessionsN: 3,
      sessionsM: 3,
      fingerprint: expect.any(String),
      intentKey: expect.any(String),
      body: expect.objectContaining({
        rationale: "Renew the deploy login before a release",
        to: expect.objectContaining({ path: "AGENTS.md" }),
        edits: [{ old: "", new: RULE_LINE }],
        new_skill: null,
      }),
    });
    expect(
      proposal.citations?.map(({ pieceKey, userId, canonicalRepo }) => [
        pieceKey,
        userId,
        canonicalRepo,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["aaaa1111-0001", world.alice.id, CANONICAL],
        ["bbbb2222-0002", world.alice.id, CANONICAL],
        ["cccc3333-0003", world.bob.id, CANONICAL],
      ]),
    );
    expect(
      await db
        .select({ insightId: schema.nocturneProposalInsightsTable.insightId })
        .from(schema.nocturneProposalInsightsTable)
        .where(
          eq(schema.nocturneProposalInsightsTable.proposalId, proposal.id),
        ),
    ).toEqual([{ insightId: insight.id }]);
    expect(insight.noChange).toBeNull();

    // A fourth session. The second run replays only it; its first answer
    // holds no JSON and is asked again. The Grouper revises the insight
    // with it.
    await fourthSession(world);
    let noJson = true;
    const model = serveModel((_, model) => {
      if (model !== GROUPER_MODEL) return undefined;
      if (!noJson) {
        return JSON.stringify({
          into: [{ id: "dddd4444:p0", insight: "G1" }],
          revise: [
            {
              insight: "G1",
              description: "It also expires on Fridays.",
              quotes: ["dddd4444:p0"],
            },
          ],
        });
      }
      noJson = false;
      return "Sorry, I can't group these.";
    }, repeatRule);

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
    const grouped = model.grouper();
    expect(grouped).toHaveLength(2);
    // The instructions are the system prompt, the same for every call; the
    // user message holds only the call's data.
    const [system, ...others] = model.grouperSystems();
    expect(others).toEqual([system]);
    for (const prompt of grouped) expect(prompt).not.toContain(system);
    const after = await db.select().from(schema.nocturneInsightsTable);
    const [fourth] = await db
      .select({ id: schema.nocturneRecordsTable.id })
      .from(schema.nocturneRecordsTable)
      .where(eq(schema.nocturneRecordsTable.sessionId, "dddd4444-0004"));
    expect(after).toEqual([
      expect.objectContaining({
        id: insight.id,
        kind: "problem",
        description: "It also expires on Fridays.",
        quotes: [
          {
            recordId: fourth.id,
            entryId: "p0",
            text: expect.stringMatching(/\S/),
          },
        ],
        createdRunId: first,
        updatedRunId: second,
      }),
    ]);
    expect(await entriesOf(insight.id)).toHaveLength(4);
    const [added] = await db
      .select()
      .from(schema.nocturneInsightEntriesTable)
      .where(eq(schema.nocturneInsightEntriesTable.addedRunId, second));
    expect(added).toMatchObject({ insightId: insight.id, entryId: "p0" });
    // The same edit again is held back: the organization has it already.
    expect(
      await db
        .select()
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, second)),
    ).toEqual([]);
    const repeat = model.turns.at(-1)?.results.at(-1);
    expect(repeat).toMatchObject({ status: "rejected" });
    // The curator says why it made no change, on the insight.
    expect(
      (
        await db
          .select({ noChange: schema.nocturneInsightsTable.noChange })
          .from(schema.nocturneInsightsTable)
          .where(eq(schema.nocturneInsightsTable.id, insight.id))
      )[0].noChange,
    ).toEqual(
      expect.objectContaining({ reason: expect.any(String), runId: second }),
    );
  });

  test("a run takes each person's newest sessions, mines them first, reads only their records, and measures support against the whole window", async ({
    world,
    makeUser,
  }) => {
    await threeSessions(world);
    // Bob's session from before the window: neither taken nor counted.
    await world.record({
      user: world.bob,
      sessionId: "eeee6666-0006",
      day: daysAgo(120),
      what: "The deploy login expired long ago",
    });
    const carol = await makeUser({ name: "Carol" });
    await world.record({
      user: carol,
      sessionId: "ffff7777-0007",
      day: daysAgo(12),
      what: "The deploy login expired for Carol",
    });
    // Alice's newest session: long enough to review, and not reviewed yet.
    await world.upload({
      user: world.alice,
      sessionId: "dddd5555-0005",
      day: daysAgo(13),
      prompts: 3,
    });
    const model = serveModel((_, model) =>
      model === MINER_MODEL ? MINED : undefined,
    );

    const id = await world.run(1);

    const row = await runRow(id);
    expect(row).toMatchObject({
      status: "done",
      sessions: 3,
      sessionsMined: 3,
      // Bob's and Carol's newest have one prompt: too short for the Miner.
      sessionsSucceeded: 1,
      sessionsSkipped: 2,
      sessionsFailed: 0,
    });
    const calls = (name: string) =>
      model.models.filter((used) => used === name).length;
    expect(calls(MINER_MODEL)).toBe(1);
    expect(row.stageTokens).toEqual({
      miner: { input: 10, output: 5 },
      grouper: {
        input: 10 * calls(GROUPER_MODEL),
        output: 5 * calls(GROUPER_MODEL),
      },
      curator: { input: 10 * calls(MODEL), output: 5 * calls(MODEL) },
    });
    // One call counted for each answer of each step.
    expect(row.callsDone).toBe(model.models.length);
    const records = new Map(
      (await db.select().from(schema.nocturneRecordsTable)).map((record) => [
        record.id,
        record.sessionId,
      ]),
    );
    const grouped = await db.select().from(schema.nocturneInsightEntriesTable);
    expect(grouped.map(({ recordId }) => records.get(recordId)).sort()).toEqual(
      ["cccc3333-0003", "dddd5555-0005", "ffff7777-0007"],
    );
    // Three cited pieces of the five of the window in the repo, though the
    // run took only three sessions.
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({ sessionsN: 3, sessionsM: 5 });
  });

  test("a session whose review fails counts as failed and the run goes on; every answer the Miner paid for is counted", async ({
    world,
  }) => {
    await world.upload({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(3),
      prompts: 3,
    });
    await world.upload({
      user: world.bob,
      sessionId: "bbbb2222-0002",
      day: daysAgo(3),
    });
    const model = serveModel((_, model) =>
      model === MINER_MODEL ? "I would rather not." : undefined,
    );

    const id = await world.run();

    // Asked once more after its first answer held no JSON, then given up.
    expect(model.models).toEqual([MINER_MODEL, MINER_MODEL]);
    const row = await runRow(id);
    expect(row).toMatchObject({
      status: "done",
      sessions: 2,
      sessionsMined: 2,
      sessionsSucceeded: 0,
      sessionsSkipped: 1,
      sessionsFailed: 1,
      callsDone: 2,
    });
    expect(row.stageTokens).toEqual({ miner: { input: 20, output: 10 } });
  });

  test("a Miner write that fails stops the Miner: no session starts after it, and the reviews out are stopped and write nothing", async ({
    world,
  }) => {
    await longSessions(world, MINER_CONCURRENCY + 1);
    serveModel();
    let asked = 0;
    let out = 0;
    let stopped = 0;
    // Once every slot is out, the first answer comes back to a run whose
    // count can take no more, so the write after its review fails; the
    // others wait for their stop.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MINER_MODEL) return undefined;
        asked += 1;
        if (asked === 1) {
          await waitFor(() => asked === MINER_CONCURRENCY);
          await db.execute(sql`
            update dreamer_runs set sessions_mined = 2147483647
            where organization_id = ${world.organization.id}`);
          return completion(MINED);
        }
        out += 1;
        await waitFor(() => request.signal.aborted);
        if (request.signal.aborted) stopped += 1;
        out -= 1;
        return completion(MINED);
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^The run failed unexpectedly/),
    });
    // Whatever the answers still out say, nothing takes them any more.
    await waitFor(() => out === 0);
    await settle();
    // Every review out was stopped, the queued session was never sent, and
    // no stopped review wrote a record.
    expect(stopped).toBe(MINER_CONCURRENCY - 1);
    expect(asked).toBe(MINER_CONCURRENCY);
    expect(await db.select().from(schema.nocturneRecordsTable)).toHaveLength(1);
  });

  test("a worker that loses the run while the Miner's calls are out makes no further call and leaves the run to the worker that took it", async ({
    world,
  }) => {
    await longSessions(world, MINER_CONCURRENCY + 1);
    serveModel();
    let asked = 0;
    let out = 0;
    const taker = crypto.randomUUID();
    // Another worker takes the run while the first answer is out; the
    // others wait for their stop.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MINER_MODEL) return undefined;
        asked += 1;
        if (asked === 1) {
          await db.execute(sql`
            update dreamer_runs set claim_token = ${taker}
            where organization_id = ${world.organization.id}`);
          return completion(MINED);
        }
        out += 1;
        await waitFor(() => request.signal.aborted);
        out -= 1;
        return completion(MINED);
      }),
    );

    const id = await world.run();
    await waitFor(() => out === 0);
    await settle();

    expect(asked).toBeLessThan(MINER_CONCURRENCY + 1);
    expect(await runRow(id)).toMatchObject({
      status: "running",
      claimToken: taker,
      sessionsMined: 0,
      callsDone: 0,
    });
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a Grouper call marks only its instructions, the system prompt, for the provider's cache", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await threeSessions(world);
    const organizationId = world.organization.id;
    const secret = await makeSecret({ secret: { apiKey: "test-key" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openrouter",
      baseUrl: BASE_URL,
    });
    const claude = "anthropic/claude-sonnet-4.5";
    const [run, grouper] = await Promise.all(
      [MODEL, claude].map((modelId) =>
        ModelModel.create({
          provider: "openrouter",
          modelId,
          externalId: `openrouter/${modelId}`,
          inputModalities: ["text"],
          outputModalities: ["text"],
          outputLength: 4096,
        }),
      ),
    );
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      run.id,
      grouper.id,
    ]);
    await NocturneSettingsModel.put({
      organizationId,
      minerLlmApiKeyId: null,
      minerModelId: null,
      runLlmApiKeyId: key.id,
      runModelId: run.id,
      grouperLlmApiKeyId: null,
      grouperModelId: grouper.id,
      minerBatch: false,
      thresholds: (await getNocturneSettings(organizationId)).defaultThresholds,
    });
    // No insight: the run ends after the Grouper.
    const model = serveModel((_, name) => (name === claude ? "{}" : undefined));

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const grouped = model.bodies.filter((body) => body.model === claude);
    expect(grouped.length).toBeGreaterThan(0);
    for (const { messages } of grouped) {
      expect(messages.map(({ role }) => role)).toEqual(["system", "user"]);
      expect(
        messages.map((m) => JSON.stringify(m).includes("cache_control")),
      ).toEqual([true, false]);
    }
  });

  test("an answer with no JSON twice fails the run, and stores nothing", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel(() => "I would rather not.");

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(
        /^The model answered grouper:\S+ twice with no JSON object$/,
      ),
      // Both answers were paid for: each is counted.
      callsDone: 2,
      stageTokens: { grouper: { input: 20, output: 10 } },
    });
    expect(await db.select().from(schema.nocturneInsightsTable)).toEqual([]);
  });

  test("a run with nothing to ask is handed back, not finished, when its worker stops meanwhile", async ({
    world,
  }) => {
    serveModel();
    const shutdown = new AbortController();
    const read = NocturneRunModel.findLastDoneState.bind(NocturneRunModel);
    vi.spyOn(NocturneRunModel, "findLastDoneState").mockImplementationOnce(
      (organizationId) => {
        shutdown.abort();
        return read(organizationId);
      },
    );

    const id = await world.create();
    await runUntilShutdown(id, shutdown);

    expect(await runRow(id)).toMatchObject({ status: "running" });
  });

  test("a run stopped by a shutdown mid-scope resumes where it was: no answered turn is asked again, no proposal is stored twice", async ({
    world,
  }) => {
    await threeSessions(world);
    const shutdown = new AbortController();
    // The worker stops while the agent waits for its third turn: the
    // proposal of its second is committed by then.
    const model = serveModel((_, used) => {
      if (used === MODEL && model.turns.length === 2) shutdown.abort();
      return undefined;
    });

    const id = await world.create();
    await runUntilShutdown(id, shutdown);
    expect(await runRow(id)).toMatchObject({
      status: "running",
      state: expect.objectContaining({ stage: "curator" }),
    });
    const grouperCalls = model.grouper().length;
    // The third turn's answer came after the stop: nothing kept it.
    expect(model.turns.map(({ n }) => n)).toEqual([0, 1, 2]);

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "done" });
    expect(model.grouper()).toHaveLength(grouperCalls);
    // Only the cut-off turn is asked again; the first two come from the run.
    expect(model.turns.map(({ n }) => n)).toEqual([0, 1, 2, 2]);
    // The resumed scope's evidence is rebuilt in a dir of its own, byte for
    // byte as its first attempt had it.
    const [before, after] = [model.turns[2].evidence, model.turns[3].evidence];
    expect(after?.dir).not.toBe(before?.dir);
    expect(after?.texts).toEqual(before?.texts);
    expect(existsSync(before?.dir ?? "")).toBe(false);
    expect(row.stageTokens).toMatchObject({
      curator: { input: 30, output: 15 },
    });
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ target: "AGENTS.md", sessionsN: 3 });
    // The finished run keeps the scope's trajectory: each kept turn once, the
    // replayed ones not again, sourced from the three people's pieces.
    const [trajectory] = await db
      .select()
      .from(schema.nocturneCuratorTrajectoriesTable)
      .where(eq(schema.nocturneCuratorTrajectoriesTable.runId, id));
    expect(trajectory.sources).toHaveLength(3);
    const logged = await db
      .select()
      .from(schema.nocturneCuratorTurnsTable)
      .where(eq(schema.nocturneCuratorTurnsTable.trajectoryId, trajectory.id))
      .orderBy(schema.nocturneCuratorTurnsTable.id);
    expect(logged.map(({ ordinal }) => ordinal)).toEqual([0, 1, 2]);
    expect(logged[0].input).toEqual([
      expect.objectContaining({ role: "user" }),
    ]);
    expect(logged.map(({ output }) => output.kind)).toEqual([
      "answered",
      "answered",
      "answered",
    ]);
    // The host's answers are kept with the turn that asked, the accepted
    // proposal's too, and the scope's end with the trajectory.
    const hostCalls = logged.map(({ output, hostResults }) => ({
      asked: (output.kind === "answered" ? output.toolCalls : [])
        .filter(
          ({ name }) => name === "resolve_target" || name === "submit_proposal",
        )
        .map(({ id, name }) => [id, name]),
      answered: hostResults.map(({ callId, tool }) => [callId, tool]),
    }));
    for (const { asked, answered } of hostCalls) {
      expect(answered).toEqual(asked);
    }
    expect(
      logged.flatMap(({ hostResults }) =>
        hostResults.map(({ tool, result }) => [tool, result.status]),
      ),
    ).toEqual(expect.arrayContaining([["submit_proposal", "accepted"]]));
    expect(trajectory.outcome).toMatchObject({ kind: "done" });
  });

  test("a proposal accepted before a compaction is published once, and a restart after it asks the provider nothing again", async ({
    world,
  }) => {
    await threeSessions(world);
    const shutdown = new AbortController();
    const curator: ProviderRequest[] = [];
    let brief: AgentBrief | undefined;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.json()) as ProviderRequest & {
          tools?: unknown[];
        };
        if (body.model === GROUPER_MODEL) return completion(GROUPED);
        curator.push(body);
        if (!body.tools?.length) {
          return completion(
            "<summary>Proposed the deploy-login rule.</summary>",
          );
        }
        const turn = agentTurn(body);
        brief ??= turn.brief;
        switch (curator.length) {
          case 1:
            return toolCalls(0, [resolve(brief)]);
          case 2: {
            // The proposal's turn reports a prompt past the compaction
            // threshold: the agent summarizes before its next turn.
            const answer = (await toolCalls(1, [
              ruleProposal(brief),
            ]).json()) as Record<string, unknown>;
            return HttpResponse.json({
              ...answer,
              usage: {
                prompt_tokens: 300_000,
                completion_tokens: 5,
                total_tokens: 300_005,
              },
            });
          }
          case 4:
            // The worker stops while the first turn after the summary runs.
            shutdown.abort();
            return toolCalls(2, [FINISH]);
          default:
            return toolCalls(2, [FINISH]);
        }
      }),
    );

    const id = await world.create();
    await runUntilShutdown(id, shutdown);
    // turn, turn, summary, and the turn after it, which starts from the
    // summary alone.
    expect(curator).toHaveLength(4);
    expect(curator[3].messages.some(({ role }) => role === "assistant")).toBe(
      false,
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // Only the cut-off turn is asked again.
    expect(curator).toHaveLength(5);
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({ target: "AGENTS.md", sessionsN: 3 });
  });

  test("a summary cut at its output limit counts in the scope's trajectory as the run counted it", async ({
    world,
  }) => {
    await threeSessions(world);
    let brief: AgentBrief | undefined;
    let agentTurns = 0;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.json()) as ProviderRequest & {
          tools?: unknown[];
        };
        if (body.model === GROUPER_MODEL) return completion(GROUPED);
        if (!body.tools?.length) {
          const cut = (await completion("<summary>Proposed").json()) as {
            choices: Array<{ finish_reason: string }>;
          };
          cut.choices[0].finish_reason = "length";
          return HttpResponse.json(cut);
        }
        const turn = agentTurn(body);
        brief ??= turn.brief;
        agentTurns += 1;
        switch (agentTurns) {
          case 1:
            return toolCalls(0, [resolve(brief)]);
          case 2: {
            // Past the compaction threshold: the agent summarizes next.
            const answer = (await toolCalls(1, [
              ruleProposal(brief),
            ]).json()) as Record<string, unknown>;
            return HttpResponse.json({
              ...answer,
              usage: {
                prompt_tokens: 300_000,
                completion_tokens: 5,
                total_tokens: 300_005,
              },
            });
          }
          default:
            return toolCalls(2, [FINISH]);
        }
      }),
    );

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "done" });
    const [trajectory] = await NocturneTrajectoryModel.findForRun({
      organizationId: world.organization.id,
      runId: id,
    });
    const kept = await NocturneTrajectoryModel.findById({
      organizationId: world.organization.id,
      id: trajectory.id,
    });
    // The cut summaries are kept failed, the scope going on uncompacted.
    expect(
      kept?.turns
        .filter(({ purpose }) => purpose === "compaction")
        .map(({ output }) => output),
    ).toContainEqual(
      expect.objectContaining({ kind: "failed", reason: "truncated" }),
    );
    expect({
      input: trajectory.inputTokens,
      output: trajectory.outputTokens,
    }).toEqual(row.stageTokens?.curator);
    expect(kept).toMatchObject({
      inputTokens: trajectory.inputTokens,
      outputTokens: trajectory.outputTokens,
    });
  });

  test("a run whose piece is retracted while it curates starts again without it, and ends done", async ({
    world,
    makeUser,
  }) => {
    await threeSessions(world);
    // Enough people for a rule without Bob.
    await fourthSession(world, await makeUser({ name: "Carol" }));
    const [bobs] = await db
      .select()
      .from(schema.nocturneRecordsTable)
      .where(eq(schema.nocturneRecordsTable.userId, world.bob.id));
    const retract = await retractor(world);
    let retracted = false;
    let curatorCalls = 0;
    serveModel((_, model) => {
      if (model === MODEL) curatorCalls++;
      return undefined;
    });
    // Bob deletes his session while the Curator answers the first time.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if (!retracted && (await modelOf(request)) === MODEL) {
          retracted = true;
          await retract();
        }
        return undefined;
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "done",
      claimToken: null,
    });
    // The first turn of the scrubbed attempt, then the three of the next.
    expect(curatorCalls).toBe(4);
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals.length).toBeGreaterThan(0);
    for (const { citations } of proposals) {
      expect(citations?.map(({ userId }) => userId)).not.toContain(
        world.bob.id,
      );
    }
    expect(
      await db
        .select()
        .from(schema.nocturneInsightEntriesTable)
        .where(eq(schema.nocturneInsightEntriesTable.recordId, bobs.id)),
    ).toEqual([]);
  });

  test("a run that starts over stores its new insight beside the one it stored before, not in its place", async ({
    world,
    makeUser,
  }) => {
    await threeSessions(world);
    await fourthSession(world, await makeUser({ name: "Carol" }));
    const retract = await retractor(world);
    const [alices, alicesNext, bobs, carols] = ENTRIES;
    const group = (what: string, ids: string[]) =>
      JSON.stringify({ new: [{ kind: "problem", what, ids }] });
    const answers = [
      group("First", [alices, bobs]),
      group("Second", [alicesNext, carols]),
    ];
    serveModel(
      (_, model) => (model === GROUPER_MODEL ? answers.shift() : undefined),
      () => [FINISH],
    );
    let curating = false;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if (!curating && (await modelOf(request)) === MODEL) {
          curating = true;
          await retract();
        }
        return undefined;
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const insights = await db.select().from(schema.nocturneInsightsTable);
    const links = await db.select().from(schema.nocturneInsightEntriesTable);
    const sizes = insights.map(({ id, what }) => [
      what,
      links.filter(({ insightId }) => insightId === id).length,
    ]);
    // Bob's entry left the first one.
    expect(Object.fromEntries(sizes)).toEqual({ First: 1, Second: 2 });
  });

  // A 400 fails the call; a 429 is retried. Either way the worker no longer
  // holds the run it would mark failed, and sends nothing of Bob's again.
  test.for([
    { status: 400, message: "Bad request" },
    { status: 429, message: "Slow down" },
  ])(
    "a Grouper call the provider answers $status after a retraction scrubbed the run is not sent again: the run starts again without the withdrawn record",
    async ({ status, message }, { world }) => {
      await threeSessions(world);
      const retract = await retractor(world);
      serveModel();
      // Bob deletes his session while the Grouper is asked.
      let retracted = false;
      let sentWithBobs = 0;
      server.use(
        http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
          const body = JSON.stringify(await request.clone().json());
          if ((await modelOf(request)) !== GROUPER_MODEL) return undefined;
          if (body.includes(BOBS_PROBLEM)) sentWithBobs += 1;
          if (retracted) return undefined;
          retracted = true;
          await retract();
          return HttpResponse.json({ error: { message } }, { status });
        }),
      );

      const id = await world.run();

      expect(retracted).toBe(true);
      expect(sentWithBobs).toBe(1);
      expect(await runRow(id)).toMatchObject({
        status: "done",
        claimToken: null,
      });
    },
  );

  test("every answer the provider billed is counted, one it ended with an error and the retry after it too", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel();
    let asked = 0;
    let grouperAsked = 0;
    let ended = false;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        asked += 1;
        if ((await modelOf(request)) !== GROUPER_MODEL) return undefined;
        grouperAsked += 1;
        if (ended) return undefined;
        ended = true;
        const answer = (await completion("half an ans").json()) as {
          choices: Array<{ finish_reason: string }>;
        };
        answer.choices[0].finish_reason = "error";
        return HttpResponse.json(answer);
      }),
    );

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "done", callsDone: asked });
    expect(row.stageTokens?.grouper).toEqual({
      input: 10 * grouperAsked,
      output: 5 * grouperAsked,
    });
  });

  test("a Grouper call the provider refuses fails the run without the provider's words", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel();
    const said = `Your prompt says: ${BOBS_PROBLEM}`;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== GROUPER_MODEL) return undefined;
        return HttpResponse.json({ error: { message: said } }, { status: 400 });
      }),
    );

    const id = await world.run();

    const row = await runRow(id);
    expect(row.status).toBe("failed");
    expect(row.error).not.toContain(BOBS_PROBLEM);
  });

  test("a Miner answer the run cannot count fails the run, not the session", async ({
    world,
  }) => {
    await world.upload({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(3),
      prompts: 3,
    });
    serveModel();
    // The count of calls can take no more when the answer comes back.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MINER_MODEL) return undefined;
        await db.execute(sql`
          update dreamer_runs set calls_done = 2147483647
          where organization_id = ${world.organization.id}`);
        return completion(MINED);
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringMatching(/^The run failed unexpectedly/),
      sessionsFailed: 0,
    });
  });

  test("a worker whose run another worker took leaves it to that worker", async ({
    world,
  }) => {
    await threeSessions(world);
    const id = await world.create();
    let other: string | null = null;
    serveModel();
    // Another worker claims the run while the Curator answers.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MODEL) return undefined;
        if (other === null) {
          const claimed = await NocturneRunModel.claim(id);
          other = claimed?.claim ?? null;
        }
        // The answer fails the run of the worker that lost it: it fails
        // nothing of the other's.
        return completion("No JSON here.");
      }),
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({
      status: "running",
      claimToken: other,
      error: null,
    });
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });

  test("a worker whose task was swept and taken by another takes no run from that worker", async ({
    world,
  }) => {
    await threeSessions(world);
    const { id, workerA } = await queuedRun(world);
    // A stalls before it takes the run; the sweep hands its task to B.
    await sweep(workerA);
    const workerB = await takeSwept(workerA);
    const heldByB = await NocturneRunModel.claim(id, { task: workerB.claim });
    if (!heldByB) throw new Error("B did not take the run");
    const model = serveModel();

    await handleNocturneRun({ runId: id }, workerA);

    expect(model.prompts).toEqual([]);
    expect(await runRow(id)).toMatchObject({
      status: "running",
      claimToken: heldByB.claim,
      state: null,
    });
  });

  test("a worker whose task was swept fails nothing when its call fails before another worker claims: the run stays resumable", async ({
    world,
  }) => {
    await threeSessions(world);
    const { id, workerA } = await queuedRun(world);
    let swept = false;
    serveModel();
    // A stalls in the Curator's call; the sweep hands its task back to the
    // queue, and the call then fails A's run.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MODEL) return undefined;
        if (!swept) {
          await sweep(workerA);
          swept = true;
        }
        return completion("No JSON here.");
      }),
    );

    await handleNocturneRun({ runId: id }, workerA);

    const left = await runRow(id);
    expect(left).toMatchObject({ status: "running", error: null });
    expect(left.state).not.toBeNull();
    const workerB = await takeSwept(workerA);
    expect(
      await NocturneRunModel.claim(id, { task: workerB.claim }),
    ).toMatchObject({ state: left.state });
  });

  test("a worker whose task is swept and taken mid-run while its call is out writes nothing more and makes no further call, though it still holds the run", async ({
    world,
  }) => {
    await threeSessions(world);
    const { id, workerA } = await queuedRun(world);
    const model = serveModel();
    let taken: Awaited<ReturnType<typeof runRow>> | undefined;
    let workerB: Task | undefined;
    // A holds the run and is in its first Curator call when the sweep hands
    // its task to B, who has not taken the run yet. The call then answers A.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MODEL || taken) return undefined;
        await sweep(workerA);
        workerB = await takeSwept(workerA);
        taken = await runRow(id);
        return undefined;
      }),
    );

    await handleNocturneRun({ runId: id }, workerA);

    if (!taken || !workerB) throw new Error("A made no Curator call");
    // The one call out when the task went, and none after it.
    expect(model.models.filter((m) => m === MODEL)).toHaveLength(1);
    expect(await runRow(id)).toEqual(taken);
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
    // B goes on from what A last kept.
    expect(
      await NocturneRunModel.claim(id, { task: workerB.claim }),
    ).toMatchObject({ state: taken.state });
  });

  test("a re-mine keeps every proposal that cites the piece, whatever its label, though the run then fails", async ({
    world,
  }) => {
    const sessionId = "aaaa1111-0001";
    await world.record({
      user: world.alice,
      sessionId,
      day: daysAgo(16),
      what: "The deploy login expired",
      prompts: 3,
    });
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    await insightOf(world, record, "Logins expire");
    const citations = [
      {
        pieceKey: sessionId,
        userId: world.alice.id,
        canonicalRepo: CANONICAL,
        day: "2026-12-01",
      },
    ];
    const earlierRun = await world.create();
    const proposals = await db
      .insert(schema.nocturneProposalsTable)
      .values(
        ["accepted", "dismissed", "pending"].map((target) => ({
          organizationId: world.organization.id,
          runId: earlierRun,
          changeKind: "rule" as const,
          scope: "personal" as const,
          target,
          body: nocturneProposalBody(),
          sessionsN: 1,
          sessionsM: 1,
          citations,
        })),
      )
      .returning({ id: schema.nocturneProposalsTable.id });
    await db.insert(schema.nocturneLabelsTable).values([
      {
        organizationId: world.organization.id,
        targetType: "proposal",
        targetId: proposals[0].id,
        label: "good",
        pieces: [{ userId: world.alice.id, pieceKey: sessionId }],
      },
      {
        organizationId: world.organization.id,
        targetType: "proposal",
        targetId: proposals[1].id,
        label: "bad",
        feedback: "Not for this repo",
        pieces: [{ userId: world.alice.id, pieceKey: sessionId }],
      },
    ]);
    // The Miner reads the session anew and words the problem differently;
    // the Grouper then fails the run.
    await db
      .update(schema.nocturneRunsTable)
      .set({ status: "done" })
      .where(eq(schema.nocturneRunsTable.id, earlierRun));
    serveModel((_, model) =>
      model === GROUPER_MODEL
        ? "No JSON here."
        : model === MINER_MODEL
          ? JSON.stringify({
              problems: [
                { id: "", what: "The deploy login expired mid-release" },
              ],
            })
          : undefined,
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "failed", state: null });
    const [remined] = await db.select().from(schema.nocturneRecordsTable);
    expect(remined.problems).toEqual([
      expect.objectContaining({
        id: "p1",
        what: "The deploy login expired mid-release",
      }),
    ]);
    // The old wording leaves its insight; the snapshots stay as written.
    expect(await db.select().from(schema.nocturneInsightsTable)).toEqual([]);
    expect(
      await db
        .select({ citations: schema.nocturneProposalsTable.citations })
        .from(schema.nocturneProposalsTable),
    ).toEqual(proposals.map(() => ({ citations })));
    expect(await db.select().from(schema.nocturneLabelsTable)).toHaveLength(2);
    // Everyone still sees all three, with their labels.
    for (const userId of [world.alice.id, world.bob.id]) {
      const seen = await nocturneService.listProposals({
        caller: { organizationId: world.organization.id, userId },
      });
      expect(
        seen.map(({ target, label }) => [target, label?.label ?? null]).sort(),
      ).toEqual([
        ["accepted", "good"],
        ["dismissed", "bad"],
        ["pending", null],
      ]);
    }
  });

  test("a session its person deleted is not sent to the Miner again", async ({
    world,
  }) => {
    await world.record({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(16),
      what: "The deploy login expired",
      prompts: 3,
    });
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    await nocturneService.deleteRecord({
      caller: { organizationId: world.organization.id, userId: world.alice.id },
      id: record.id,
    });
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.models).not.toContain(MINER_MODEL);
    expect(await db.select().from(schema.nocturneRecordsTable)).toEqual([]);
  });

  test("a run stopped while the Grouper's lanes run resumes from its lane plan, and asks no lane's answered call again", async ({
    world,
  }) => {
    await threeSessions(world);
    for (const [user, sessionId, days] of [
      [world.alice, "gggg8888-0008", 16],
      [world.bob, "hhhh9999-0009", 15],
      [world.bob, "iiii0000-0010", 14],
    ] as const) {
      await world.record({
        user,
        sessionId,
        day: daysAgo(days),
        what: "The other repo's build cache went stale",
        repo: OTHER_REPO,
      });
    }
    const id = await world.create();
    const shutdown = new AbortController();
    const model = serveModel();
    // Each lane has one call. The worker stops while the second lane waits
    // for its answer, once the first is done and saved.
    let grouperCalls = 0;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as { model: string };
        if (body.model !== GROUPER_MODEL || ++grouperCalls !== 2) {
          return undefined;
        }
        await vi.waitFor(
          async () => {
            const state = (await runRow(id)).state as {
              lanes: Record<string, object>;
            };
            const done = Object.values(state.lanes).filter(
              (lane) => "output" in lane,
            );
            expect(done).toHaveLength(1);
          },
          { timeout: 10_000, interval: 20 },
        );
        shutdown.abort();
        return undefined;
      }),
    );

    await runUntilShutdown(id, shutdown);
    const stopped = (await runRow(id)).state as {
      stage: string;
      plan: { lanes: Array<{ id: string }> };
      lanes: Record<string, object>;
    };
    expect(stopped.stage).toBe("grouper");
    expect(stopped.plan.lanes.map((lane) => lane.id)).toEqual([
      `${CANONICAL}#e`,
      "github.com/acme/other#e",
    ]);
    const lanes = Object.values(stopped.lanes);
    expect(lanes.filter((lane) => "output" in lane)).toHaveLength(1);
    expect(lanes.filter((lane) => "state" in lane)).toHaveLength(1);

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // Each lane's call, and the one the stop cut off once more.
    expect(model.grouper()).toHaveLength(3);
    expect(
      (await db.select().from(schema.nocturneInsightsTable))
        .map(({ what }) => what)
        .sort(),
    ).toEqual(["The deploy login expires", "The deploy login expires"]);
    const entries = await db.select().from(schema.nocturneInsightEntriesTable);
    expect(entries).toHaveLength(6);
  });

  test("an insight too long for one Grouper call alone fails the run, and says so plainly", async ({
    world,
  }) => {
    await world.record({
      user: world.alice,
      sessionId: "jjjj1111-0011",
      day: daysAgo(20),
      what: "The deploy login expired first",
    });
    const [record] = await db.select().from(schema.nocturneRecordsTable);
    // An active insight of the repo far past the Grouper's prompt budget.
    await insightOf(world, record, "Logins expire. ".repeat(30_000));
    await threeSessions(world);
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("too long to fit in a single grouping"),
      state: null,
    });
    expect(model.grouper()).toEqual([]);
  });

  test("more unseen entries than one Grouper call takes, without an embedding model: the run goes on, one call per lane split by id", async ({
    world,
  }) => {
    await manySessions(world, 121);
    const model = serveModel((_, model) =>
      model === GROUPER_MODEL ? "{}" : undefined,
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // 121 entries halve into lanes of 61 and 60, each one call.
    expect(model.grouper()).toHaveLength(2);
  });

  test("more unseen entries than one Grouper call takes are embedded by their compact texts, and every lane is one call", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await manySessions(world, 121);
    const embedded = await embeddingTopics(world, {
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = serveModel((_, model) =>
      model === GROUPER_MODEL ? "{}" : undefined,
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(embedded.flat()).toHaveLength(121);
    // The person's own words are never sent to embed.
    expect(embedded.flat().some((text) => text.includes(MANY_QUOTE))).toBe(
      false,
    );
    // One lane, one call, per topic: 61 even entries and 60 odd ones.
    expect(model.grouper()).toHaveLength(2);
  });

  test("two lanes of one repository that each made an insight of the same problem end as one insight, with the entries and quotes of both and the merged description", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await manySessions(world, 121);
    await embeddingTopics(world, { makeSecret, makeLlmProviderApiKey });
    const consolidations: string[] = [];
    serveModel(
      (prompt, model) => {
        if (model !== GROUPER_MODEL) return undefined;
        if (prompt.startsWith("INSIGHTS:\n")) {
          consolidations.push(prompt);
          return JSON.stringify({
            merges: [
              { keep: "C1", drop: "C2", description: "Both steps flake." },
            ],
          });
        }
        const shown = prompt.slice(prompt.indexOf("\n\nNEW:\n"));
        const ids = [...shown.matchAll(/m\d{7}:p0/g)].map(([id]) => id);
        return JSON.stringify({
          new: [
            {
              kind: "problem",
              what: `A step is flaky (${ids.length})`,
              description: `Seen ${ids.length} times.`,
              ids,
              quotes: ids.slice(0, 2),
            },
          ],
        });
      },
      () => [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(consolidations).toHaveLength(1);
    // The two insights are listed in the order of their ids, which the run made.
    expect(
      consolidations[0]
        .split("\n")
        .map((line) => line.replace(/^- C\d/, "- C#"))
        .sort(),
    ).toEqual(
      [
        "INSIGHTS:",
        `- C# [new] (problem, repo=${CANONICAL}, 61 entries): A step is flaky (61)`,
        `- C# [new] (problem, repo=${CANONICAL}, 60 entries): A step is flaky (60)`,
        "  description: Seen 61 times.",
        "  description: Seen 60 times.",
      ].sort(),
    );
    const insights = await db.select().from(schema.nocturneInsightsTable);
    expect(insights).toHaveLength(1);
    expect(insights[0].description).toBe("Both steps flake.");
    // The kept insight's two quotes, then the dropped one's up to three.
    expect(insights[0].quotes).toHaveLength(3);
    expect(
      await db.select().from(schema.nocturneInsightEntriesTable),
    ).toHaveLength(121);
  });

  test("an entry an earlier run went through and left in no insight is shown to the next run as earlier, not as new", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel((_, model) => (model === GROUPER_MODEL ? "{}" : undefined));
    await world.run();
    await fourthSession(world);
    const model = serveModel((_, model) =>
      model === GROUPER_MODEL ? "{}" : undefined,
    );

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
    const [prompt] = model.grouper();
    const [earlier, unseen] = prompt
      .slice(prompt.indexOf("EARLIER, IN NONE:\n"))
      .split("\n\nNEW:\n");
    expect(earlier.match(/\w{8}:p0/g)).toEqual(ENTRIES.slice(0, 3));
    expect(unseen.match(/\w{8}:p0/g)).toEqual(["dddd4444:p0"]);
  });

  test.for([
    {
      first: "length",
      error:
        /^The model answer to grouper:\S+ failed twice \(first hitting the output token limit, then with no JSON object\)$/,
    },
    {
      first: "no_json",
      error:
        /^The model answer to grouper:\S+ failed twice \(first with no JSON object, then hitting the output token limit\)$/,
    },
    {
      first: "length_twice",
      error:
        /^The model answered grouper:\S+ twice hitting the output token limit$/,
    },
  ] as const)(
    "a Grouper answer is asked once more after a cut or JSON-less one, and a second bad answer fails the run saying both ($first)",
    async ({ first, error }, { world }) => {
      await threeSessions(world);
      let asked = 0;
      server.use(
        http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
          if ((await modelOf(request)) !== GROUPER_MODEL) return undefined;
          const cut =
            first === "length_twice" || (first === "length") === (asked === 0);
          asked++;
          const answer = (await completion(
            cut ? GROUPED : "I would rather not.",
          ).json()) as { choices: Array<{ finish_reason: string }> };
          if (cut) answer.choices[0].finish_reason = "length";
          return HttpResponse.json(answer);
        }),
      );

      const id = await world.run();

      expect(await runRow(id)).toMatchObject({ status: "failed", error });
      expect(asked).toBe(2);
      expect(await db.select().from(schema.nocturneInsightsTable)).toEqual([]);
    },
  );

  test("an entry whose record is taken back while an earlier batch is embedded is not sent to embed", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const sessions = Math.max(EMBEDDING_BATCH_SIZE + 1, 121);
    await manySessions(world, sessions);
    const records = await db.select().from(schema.nocturneRecordsTable);
    let withdrawn: string | null = null;
    const embedded = await embeddingTopics(
      world,
      { makeSecret, makeLlmProviderApiKey },
      async (inputs) => {
        if (withdrawn !== null) return;
        // Alice deletes the one entry the first batch leaves for the next.
        const k = [...Array(sessions).keys()].find(
          (k) => !inputs.some((text) => text.includes(stepOf(k))),
        );
        if (k === undefined) throw new Error("every entry is in one batch");
        withdrawn = stepOf(k);
        const record = records.find(({ title }) => title.includes(stepOf(k)));
        if (!record) throw new Error("no record of the entry");
        await nocturneService.deleteRecord({
          caller: {
            organizationId: world.organization.id,
            userId: world.alice.id,
          },
          id: record.id,
        });
      },
    );
    serveModel((_, model) => (model === GROUPER_MODEL ? "{}" : undefined));

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(withdrawn).not.toBeNull();
    const sent = embedded.flat();
    expect(sent.length).toBeGreaterThan(EMBEDDING_BATCH_SIZE);
    expect(sent.filter((text) => text.includes(withdrawn ?? ""))).toEqual([]);
  });

  test("the embedding model is resolved once for the lane plan: a change while a batch is embedded does not reach the next", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const sessions = Math.max(EMBEDDING_BATCH_SIZE + 1, 121);
    await manySessions(world, sessions);
    const embedded = await embeddingTopics(
      world,
      { makeSecret, makeLlmProviderApiKey },
      async () => {
        await OrganizationModel.patch(world.organization.id, {
          embeddingChatApiKeyId: null,
          embeddingModel: null,
        });
      },
    );
    serveModel((_, model) => (model === GROUPER_MODEL ? "{}" : undefined));

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(embedded.map((batch) => batch.length)).toEqual([
      EMBEDDING_BATCH_SIZE,
      sessions - EMBEDDING_BATCH_SIZE,
    ]);
  });

  test("with a model that takes one text per request, an entry withdrawn while the first wave is embedded is not sent", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // Titan on Bedrock: one InvokeModel request per text, eight at a time.
    const wave = 8;
    // More than one Grouper call takes, so the lanes need embeddings.
    const sessions = 121;
    await manySessions(world, sessions);
    const records = await db.select().from(schema.nocturneRecordsTable);
    const host = "https://bedrock-runtime.us-east-1.amazonaws.com";
    const secret = await makeSecret({ secret: { apiKey: "test-key" } });
    const key = await makeLlmProviderApiKey(world.organization.id, secret.id, {
      provider: "bedrock",
      baseUrl: host,
    });
    await OrganizationModel.patch(world.organization.id, {
      embeddingChatApiKeyId: key.id,
      embeddingModel: "amazon.titan-embed-text-v2:0",
      embeddingDimensions: 2,
    });
    const sent: string[] = [];
    let withdrawn: string | null = null;
    let release = () => {};
    const waveSent = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.post(`${host}/model/:modelId/invoke`, async ({ request }) => {
        const { inputText } = (await request.json()) as { inputText: string };
        sent.push(inputText);
        if (sent.length === wave) {
          // Alice deletes an entry the first wave leaves for a later one.
          const k = [...Array(sessions).keys()].find(
            (k) => !sent.some((text) => text.includes(stepOf(k))),
          );
          if (k === undefined) throw new Error("every entry is in one wave");
          withdrawn = stepOf(k);
          const record = records.find(({ title }) => title.includes(stepOf(k)));
          if (!record) throw new Error("no record of the entry");
          await nocturneService.deleteRecord({
            caller: {
              organizationId: world.organization.id,
              userId: world.alice.id,
            },
            id: record.id,
          });
          release();
        }
        await waveSent;
        return HttpResponse.json({
          embedding: /even/.test(inputText) ? [1, 0] : [0, 1],
          inputTextTokenCount: 3,
        });
      }),
    );
    serveModel((_, model) => (model === GROUPER_MODEL ? "{}" : undefined));

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(withdrawn).not.toBeNull();
    expect(sent).toHaveLength(sessions - 1);
    expect(sent.filter((text) => text.includes(withdrawn ?? ""))).toEqual([]);
  });

  test("a worker that loses the run while a batch is embedded sends no further batch", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await manySessions(world, Math.max(EMBEDDING_BATCH_SIZE + 1, 121));
    const id = await world.create();
    let other: string | null = null;
    const embedded = await embeddingTopics(
      world,
      { makeSecret, makeLlmProviderApiKey },
      async () => {
        other ??= (await NocturneRunModel.claim(id))?.claim ?? null;
      },
    );
    const model = serveModel((_, model) =>
      model === GROUPER_MODEL ? "{}" : undefined,
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(embedded).toHaveLength(1);
    expect(model.grouper()).toEqual([]);
    expect(await runRow(id)).toMatchObject({
      status: "running",
      claimToken: other,
    });
  });

  test("a worker whose run went stale while it waited writes nothing more: the run stays failed", async ({
    world,
  }) => {
    await threeSessions(world);
    const id = await world.create();
    let swept: Awaited<ReturnType<typeof runRow>> | null = null;
    serveModel();
    // While the Curator answers, a new start finds the run stale.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if (swept === null && (await modelOf(request)) === MODEL) {
          await NocturneRunModel.createIfIdle({
            organizationId: world.organization.id,
            startedByUserId: null,
            pipelineVersion: "test",
            staleAfterMs: -60_000,
          });
          swept = await runRow(id);
        }
        return undefined;
      }),
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(swept).toMatchObject({
      status: "failed",
      error: "The run stopped without finishing",
      state: null,
      claimToken: null,
    });
    expect(await runRow(id)).toEqual(swept);
    // Its insights were stored before the Curator was asked.
    expect(await db.select().from(schema.nocturneInsightsTable)).toHaveLength(
      1,
    );
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });

  test("without a default model the run fails and says what to set", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    };
    const world = await setup(fixtures, { model: false });
    // Also when there is nothing to ask a model of.
    const empty = await world.run();
    await threeSessions(world);

    const id = await world.run();

    for (const run of [empty, id]) {
      expect(await runRow(run)).toMatchObject({
        status: "failed",
        error: expect.stringContaining("default LLM API key and default model"),
      });
    }
  });
});

describe("the Curator stage", () => {
  test("a repo scope routes a grounded skill edit, stored with its skill", async ({
    world,
  }) => {
    await threeSessions(world);
    const model = serveModel(undefined, proposeSkillEdit);

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns.at(-1)?.results).toEqual([
      expect.objectContaining({
        status: "resolved",
        destination: `repo:${CANONICAL}:.agents/skills/deploy/SKILL.md`,
      }),
      expect.objectContaining({ status: "accepted" }),
    ]);
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({
      changeKind: "skill_edit",
      scope: "team",
      repo: CANONICAL,
      target: ".agents/skills/deploy/SKILL.md",
      sessionsN: 3,
      sessionsM: 3,
    });
    expect(proposal.citations).toHaveLength(3);
  });

  test("the prompts an entry comes from reach the citations of its proposal, piece by piece", async ({
    world,
  }) => {
    await threeSessions(world);
    // What the Miner names on the entries it mines: here one prompt each.
    const records = await db
      .select({
        id: schema.nocturneRecordsTable.id,
        sessionId: schema.nocturneRecordsTable.sessionId,
        problems: schema.nocturneRecordsTable.problems,
      })
      .from(schema.nocturneRecordsTable);
    const promptOf = (sessionId: string) =>
      `prompt-of-${sessionId}` as NocturnePromptHash;
    await nocturneTransaction(async (tx) => {
      for (const record of records) {
        await tx
          .update(schema.nocturneRecordsTable)
          .set({
            problems: record.problems.map((problem) => ({
              ...problem,
              promptHashes: [promptOf(record.sessionId)],
            })),
          })
          .where(eq(schema.nocturneRecordsTable.id, record.id));
      }
    });
    serveModel(undefined, proposeSkillEdit);

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    const cited = (proposal.citations ?? []).map(
      ({ pieceKey, intentPrompts }) => [pieceKey, intentPrompts],
    );
    expect(cited.sort()).toEqual(
      records.map(({ sessionId }) => [sessionId, [promptOf(sessionId)]]).sort(),
    );
  });

  test("two people's sessions of one name are two pieces: both count, and each is cited as its own", async ({
    world,
  }) => {
    await world.record({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(16),
      what: "The deploy login expired",
    });
    await world.record({
      user: world.bob,
      sessionId: "aaaa1111-0001",
      day: daysAgo(15),
      what: "The deploy login expired again",
    });
    await world.record({
      user: world.alice,
      sessionId: "bbbb2222-0002",
      day: daysAgo(14),
      what: "The deploy login expired in the release",
    });
    // The second "aaaa1111" session's entry is told apart by a number.
    const ids = ["aaaa1111:p0", "aaaa1111~2:p0", "bbbb2222:p0"];
    serveModel(
      (_, model) =>
        model === GROUPER_MODEL
          ? JSON.stringify({
              new: [{ kind: "problem", what: "The deploy login expires", ids }],
            })
          : undefined,
      proposeSkillEdit,
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({ sessionsN: 3, sessionsM: 3 });
    const cited = (proposal.citations ?? []).map(({ userId, pieceKey }) => [
      userId,
      pieceKey,
    ]);
    expect(cited).toHaveLength(3);
    expect(cited).toEqual(
      expect.arrayContaining([
        [world.alice.id, "aaaa1111-0001"],
        [world.bob.id, "aaaa1111-0001"],
        [world.alice.id, "bbbb2222-0002"],
      ]),
    );
  });

  test("an ungrounded draft is rejected, and the agent's grounded one in a later turn is stored", async ({
    world,
  }) => {
    await threeSessions(world);
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief)],
          [ruleProposal(brief, "kubectl rollout restart")],
          [ruleProposal(brief)],
        ][n] ?? [FINISH],
    );

    await world.run();

    const [rejected, accepted] = model.turns.at(-1)?.results.slice(1) ?? [];
    expect(rejected).toMatchObject({ status: "rejected" });
    expect(String(rejected.reason)).toMatch(/^unverified_grounding\b/);
    expect(accepted).toMatchObject({ status: "accepted" });
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([
      expect.objectContaining({ changeKind: "rule", target: "AGENTS.md" }),
    ]);
  });

  test("a pnpm script the repository's package does not have is rejected; one it has grounds the rule", async ({
    world,
  }) => {
    await threeSessions(world);
    const pnpmRule = (brief: AgentBrief, command: string) =>
      submit(brief, {
        change: "rule",
        target: RULE_TARGET,
        edits: [{ old: "", new: `- Run \`${command}\` before a release.\n` }],
        grounding: [{ kind: "command", value: command }],
      });
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief)],
          [pnpmRule(brief, "pnpm run deploy-logout")],
          [pnpmRule(brief, "pnpm run deploy-login")],
        ][n] ?? [FINISH],
    );

    await world.run();

    const [rejected, accepted] = model.turns.at(-1)?.results.slice(1) ?? [];
    expect(rejected).toMatchObject({ status: "rejected" });
    expect(String(rejected.reason)).toMatch(/^unresolved_command\b/);
    expect(accepted, String(accepted?.reason)).toMatchObject({
      status: "accepted",
    });
  });

  test("the agent is told an index of its insights; their entries are in files it reads under /evidence, gone after the scope", async ({
    world,
  }) => {
    // Alice's session and its continuation after a compaction, and Bob's.
    await world.record({
      user: world.alice,
      sessionId: "aaaa1111-0001",
      day: daysAgo(16),
      what: "The deploy login expired",
    });
    await world.record({
      user: world.alice,
      sessionId: "aaaa1111-0001-c1",
      day: daysAgo(16),
      what: "The deploy login expired after the compaction",
    });
    await world.record({
      user: world.bob,
      sessionId: "cccc3333-0003",
      day: daysAgo(14),
      what: "The deploy login expired in the release",
    });
    const ids = ["aaaa1111:p0", "aaaa1111~2:p0", "cccc3333:p0"];
    const model = serveModel(
      (_, used) =>
        used === GROUPER_MODEL
          ? JSON.stringify({
              new: [
                {
                  kind: "problem",
                  what: "The deploy login expires",
                  description: "It expires before releases.",
                  ids,
                },
              ],
            })
          : undefined,
      ({ n, brief }) =>
        [
          [
            {
              name: "read_file",
              args: { path: brief.insights[0].evidence_file },
            },
          ],
          [resolve(brief)],
          [ruleProposal(brief)],
        ][n] ?? [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [first] = model.turns;
    const raw = model.bodies.find((body) => body.model === MODEL);
    const told = JSON.parse(
      /```json\n([\s\S]*)\n```/.exec(
        raw?.messages.find(({ role }) => role === "user")?.content ?? "",
      )?.[1] ?? "{}",
    ) as { evidence_root: string; insights: Array<Record<string, unknown>> };
    expect(told.evidence_root).toBe("/evidence");
    // An index: no entry of the insight is in the brief.
    expect(told.insights).toEqual([
      {
        insight_id: expect.any(String),
        kind: "problem",
        what: "The deploy login expires",
        description: "It expires before releases.",
        weight: expect.any(Number),
        people: 2,
        audience: "team",
        // The continuation is a piece of its own, of the same session.
        sessions: 2,
        pieces: 3,
        days: 2,
        evidence_file: expect.stringMatching(/^\/evidence\/.+\.md$/),
        evidence_lines: expect.any(Number),
      },
    ]);
    // The file lists the entries, one piece each.
    const pieces = first.brief.insights[0].evidence.map((e) => e.piece);
    expect(new Set(pieces).size).toBe(3);
    // The agent read it as `/evidence/...`; the host's dir is never named.
    const text = first.evidence?.texts[first.brief.insights[0].insight_id];
    const read = model.turns[1];
    expect(read.n).toBe(1);
    const toolMessage = model.bodies
      .filter((body) => body.model === MODEL)[1]
      ?.messages.find(({ role }) => role === "tool");
    expect(toolMessage?.content).toContain(text?.split("\n")[0]);
    const dir = first.evidence?.dir ?? "";
    expect(JSON.stringify(model.bodies)).not.toContain(dir);
    expect(existsSync(dir)).toBe(false);
  });

  test("a rule section two people's sessions had no use for is an insight of its repository, one insight across runs", async ({
    world,
  }) => {
    await threeSessions(world);
    const text = "# Agents\n\nRun the tests with `make test`.\n";
    const { sections } = nocturneCore.checkoutIndex({
      repo: CANONICAL,
      files: [{ path: "AGENTS.md", text }],
    });
    await nocturneTransaction((tx) =>
      tx.update(schema.nocturneRecordsTable).set({
        tasks: [
          {
            id: "t0",
            did: "Shipped a release",
            skill: null,
            steps: "",
            contentHash: sha256("Shipped a release"),
          },
        ],
        loads: {
          skills: [],
          folders: ["~/app"],
          sections: sections["AGENTS.md"].map(({ id }) => id),
          used: [],
        },
      }),
    );
    const model = serveModel(undefined, () => [FINISH]);

    expect(await runRow(await world.run())).toMatchObject({ status: "done" });

    expect(model.turns[0].brief.insights).toHaveLength(2);
    const loads = async () =>
      (await db.select().from(schema.nocturneInsightsTable)).filter(
        ({ kind }) => kind === "load",
      );
    const [first, ...others] = await loads();
    expect(others).toEqual([]);
    expect(first.noChange).toMatchObject({ category: "not_actionable" });
    const entries = await db
      .select()
      .from(schema.nocturneInsightEntriesTable)
      .where(eq(schema.nocturneInsightEntriesTable.insightId, first.id));
    expect(entries.map(({ entryId }) => entryId)).toEqual(["t0", "t0", "t0"]);

    await fourthSession(world);
    await world.run();
    expect((await loads()).map(({ id }) => id)).toEqual([first.id]);
  });

  test("a fact is a whole token outside lockfiles, and a rule that a doc states is no rule", async ({
    world,
  }) => {
    await threeSessions(world);
    /** A rule that states its grounding: only a doc that has it makes it no news. */
    const stating = (brief: AgentBrief, value: string): AgentCall => {
      const call = ruleProposal(brief, value);
      return {
        ...call,
        args: {
          ...call.args,
          edits: [{ old: "", new: `Run \`${value}\`.\n` }],
        },
      };
    };
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief)],
          [
            stating(brief, "make-lock-only-target"),
            stating(brief, "make lint-docs"),
            ruleProposal(brief),
          ],
        ][n] ?? [FINISH],
    );

    await world.run();

    const [lockfile, documented, accepted] =
      model.turns.at(-1)?.results.slice(1) ?? [];
    expect(String(lockfile.reason)).toMatch(/^unverified_grounding\b/);
    expect(String(documented.reason)).toMatch(/^already_documented\b/);
    expect(accepted).toMatchObject({ status: "accepted" });
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([
      expect.objectContaining({ changeKind: "rule", target: "AGENTS.md" }),
    ]);
  });

  test("a proposal for a target the agent did not resolve writes nothing", async ({
    world,
  }) => {
    await threeSessions(world);
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0 ? [ruleProposal(brief)] : [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns.at(-1)?.results).toEqual([
      expect.objectContaining({ status: "rejected" }),
    ]);
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });

  test("a dismissed proposal's intent is held back in a later run", async ({
    world,
  }) => {
    await threeSessions(world);
    await dismissedProposal(world);
    await fourthSession(world);
    const model = serveModel();

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
    const [resolved] = model.turns.at(-1)?.results ?? [];
    expect(resolved).toMatchObject({ status: "abstain" });
    expect(String(resolved.reason)).toMatch(/^ineligible\b.*dismissed/);
    expect(
      await db
        .select()
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, second)),
    ).toEqual([]);
  });

  test("citing a few of a dismissed proposal's pieces for its own target is still dismissed", async ({
    world,
  }) => {
    const sessions = [
      [world.alice, "aaaa1111-0001", 16],
      [world.alice, "bbbb2222-0002", 15],
      [world.bob, "cccc3333-0003", 14],
      [world.alice, "dddd4444-0004", 13],
      [world.bob, "eeee6666-0005", 12],
    ] as const;
    for (const [user, sessionId, days] of sessions) {
      await world.record({
        user,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
      });
    }
    const first = await dismissedProposal(world);
    expect(first.citations).toHaveLength(5);
    await world.record({
      user: world.bob,
      sessionId: "ffff7777-0006",
      day: daysAgo(11),
      what: "The deploy login expired on Friday",
    });
    // Two of the five dismissed pieces, one of each person: Jaccard 2/5.
    const few = [daysAgo(16), daysAgo(14)];
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0
        ? [
            {
              name: "resolve_target",
              args: {
                target: RULE_TARGET,
                citations: [
                  ...new Set(
                    brief.insights.flatMap(({ evidence }) =>
                      evidence
                        .filter(({ day }) => few.includes(day))
                        .map(({ piece }) => piece),
                    ),
                  ),
                ],
              },
            },
          ]
        : [FINISH],
    );

    await world.run();

    const [resolved] = model.turns.at(-1)?.results ?? [];
    expect(resolved).toMatchObject({ status: "abstain" });
    expect(String(resolved.reason)).toMatch(/^ineligible\b.*dismissed/);
  });

  test("one person's finding in a repository stays out of it: the repository's agent can only take it to their own setup", async ({
    world,
  }) => {
    const text = "# Deploy\n\nRun deploy.sh.\n";
    await ownDeploySkill(world, text);
    // Alice alone works in the repository.
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
      });
    }
    const repoSkill = {
      kind: "repo_skill",
      skill_path: ".agents/skills/deploy",
    };
    const ownSkill = { kind: "personal_skill", name: "deploy" };
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief, repoSkill), resolve(brief, ownSkill)],
          [
            submit(brief, {
              change: "skill_edit",
              target: ownSkill,
              edits: [
                {
                  old: "Run deploy.sh.",
                  new: "Run login.sh, then deploy.sh.",
                },
              ],
              grounding: [{ kind: "script", value: "deploy.sh" }],
            }),
          ],
        ][n] ?? [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns[0]?.brief.canonical_repo).toBe(CANONICAL);
    const [toRepo, toOwn] = model.turns[1]?.results ?? [];
    expect(toRepo).toMatchObject({ status: "abstain" });
    expect(String(toRepo?.reason)).toMatch(/^too_few_people\b/);
    expect(toOwn).toMatchObject({ status: "resolved" });
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals).toEqual([
      expect.objectContaining({
        changeKind: "skill_edit",
        scope: "personal",
        target: "~/.claude/skills/deploy/SKILL.md",
      }),
    ]);
  });

  test("one person's findings in two repositories keep their setup once in the run's state, and each repository's agent can take an edit to it", async ({
    world,
  }) => {
    const text = "# Deploy\n\nRun the one deploy script of this setup.\n";
    await ownDeploySkill(world, text);
    for (const [sessionId, days, repo] of [
      ["aaaa1111-0001", 16, REPO],
      ["bbbb2222-0002", 15, REPO],
      ["gggg8888-0008", 14, OTHER_REPO],
      ["hhhh9999-0009", 13, OTHER_REPO],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo,
      });
    }
    const id = await world.create();
    // The worker stops at the agent's first call, the plan saved.
    const shutdown = new AbortController();
    serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    const { curator } = (await runRow(id)).state as {
      curator: {
        scopes: Array<{ key: string; owners: string[]; context: object }>;
        setups: Record<string, unknown>;
      };
    };
    expect(curator.scopes.map(({ key, owners }) => [key, owners])).toEqual([
      ["repo:github.com/acme/app", [world.alice.id]],
      ["repo:github.com/acme/other", [world.alice.id]],
    ]);
    expect(Object.keys(curator.setups)).toEqual([world.alice.id]);
    // The skill's text is pinned once, not once per scope.
    expect(
      JSON.stringify(curator).split("the one deploy script of this setup")
        .length - 1,
    ).toBe(1);
    // Resumed, the readable repository's agent resolves the person's own skill.
    const ownSkill = { kind: "personal_skill", name: "deploy" };
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0 ? [resolve(brief, ownSkill)] : [FINISH],
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns[1]?.results).toEqual([
      expect.objectContaining({ status: "resolved", base_text: text }),
    ]);
  });

  test("a person's uploaded repository skills of the window keep their names from a new personal skill, and stay out of a shared repository brief", async ({
    world,
  }) => {
    const skill = (repo: string, itemPath: string, name: string) => ({
      kind: "skill" as const,
      path: itemPath,
      label: name,
      name,
      scope: { repo },
      description: "",
      sha256: sha256(itemPath),
      text: "# A skill\n",
    });
    await AgentSetupItemModel.replace({
      owner: { organizationId: world.organization.id, userId: world.alice.id },
      items: [
        skill(CANONICAL, "~/dev/app/.agents/skills/deploy/SKILL.md", "Deploy"),
        // Unnamed: its folder names it; its repo is a remote.
        skill(REPO, "~/dev/app/.claude/skills/release-notes/SKILL.md", ""),
        // A repository she did not work in this window.
        skill(OTHER_REPO, "~/dev/other/.agents/skills/lint/SKILL.md", "lint"),
      ],
    });
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
      ["cccc3333-0003", 14],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
      });
    }
    const id = await world.create();
    // The worker stops at the agent's first call, the plan saved.
    const shutdown = new AbortController();
    serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    const { curator } = (await runRow(id)).state as {
      curator: {
        scopes: Array<{ key: string }>;
        setups: Record<string, { inventory: { repo_skills: string[] } }>;
      };
    };
    expect(curator.scopes.map(({ key }) => key)).toEqual([`repo:${CANONICAL}`]);
    expect(curator.setups[world.alice.id].inventory.repo_skills).toEqual([
      "Deploy",
      "release-notes",
    ]);
    const ownSkill = { kind: "personal_skill", name: "DEPLOY" };
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0 ? [resolve(brief, ownSkill)] : [FINISH],
    );

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // The repository's brief is shared: no person's skill names are in it.
    expect(model.turns[0]?.brief.canonical_repo).toBe(CANONICAL);
    expect(model.turns[0]?.brief).not.toHaveProperty("repo_skill_names");
    // A name the agent never typed reaches the model in no request.
    expect(JSON.stringify(model.bodies)).not.toContain("release-notes");
    // Yet her own new skill of such a name is turned away from it.
    const [resolved] = model.turns[1]?.results ?? [];
    expect(resolved).toMatchObject({ status: "abstain" });
    expect(String(resolved?.reason)).toMatch(/^skill_name_taken\b/);
  });

  test("a person's own brief names the repository skills they uploaded", async ({
    world,
  }) => {
    await AgentSetupItemModel.replace({
      owner: { organizationId: world.organization.id, userId: world.alice.id },
      items: [
        {
          kind: "skill",
          path: "~/dev/app/.agents/skills/deploy/SKILL.md",
          label: "deploy",
          name: "deploy",
          scope: { repo: CANONICAL },
          description: "",
          sha256: sha256("# Deploy\n"),
          text: "# Deploy\n",
        },
      ],
    });
    // Her finding spans the repository and work outside any: her own scope.
    for (const [sessionId, days, repo] of [
      ["aaaa1111-0001", 16, REPO],
      ["bbbb2222-0002", 15, ""],
      ["cccc3333-0003", 14, ""],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo,
      });
    }
    const model = serveModel(undefined, () => [FINISH]);

    await world.run();

    expect(model.turns[0]?.brief.canonical_repo).toBeNull();
    expect(model.turns[0]?.brief).toMatchObject({
      repo_skill_names: ["deploy"],
    });
  });

  test("policy rules are kept with their handoff only when they stop the risk and let the usual call through", async ({
    world,
  }) => {
    const { enabled } = config.openappa;
    config.openappa.enabled = true;
    onTestFinished(() => {
      config.openappa.enabled = enabled;
    });
    const content = `[policy]
version = 2
[[policy.tool]]
name = "mail__send"
delta = {}
[[policy.tool]]
name = "mail__read"
delta = {}
[[policy.authority]]
name = "hitl"
permits = { attention = ["human-approval"] }
[externals.authorities.hitl]
builtin = "hitl"
`;
    await GuardrailsPolicyModel.save({
      organizationId: world.organization.id,
      updatedBy: world.alice.id,
      content,
      contentHash: sha256(content),
      expectedRevision: 0,
    });
    await threeSessions(world);
    const target = { kind: "repo_handoff" };
    const send = "mcp/mail/send {}\n";
    const draft = {
      rules: `[[policy.tool]]
name = "mail__send"
delta = {}
requires = { attention = ["human-approval"] }
`,
      risk: `${send}expect authority hitl\n`,
      allowed: "mcp/mail/read {}\nexpect allow\n",
    };
    const handOff = (brief: AgentBrief, policy: typeof draft) =>
      submit(brief, {
        change: "handoff",
        target,
        edits: [],
        handoff: {
          title: "Mail to everyone goes out unasked",
          owner: "coding_agent",
          problem: "The deploy login mail went to everyone.",
          recommended_action: "Ask a person before mail to everyone.",
          done_condition: "Mail to everyone waits for approval.",
          policy,
        },
      });
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief, target)],
          [handOff(brief, { ...draft, risk: `${send}expect allow\n` })],
          [handOff(brief, draft)],
        ][n] ?? [FINISH],
    );

    expect(await runRow(await world.run())).toMatchObject({ status: "done" });

    expect(model.turns.at(-1)?.results.map(({ status }) => status)).toEqual([
      "resolved_scope",
      "rejected",
      "accepted",
    ]);
    const [proposal, ...others] = await db
      .select()
      .from(schema.nocturneProposalsTable);
    expect(others).toEqual([]);
    expect(proposal.body.handoff?.policy).toMatchObject(draft);
  });

  test("a dismissed handoff holds back its own problem only, and a run hands each problem off once", async ({
    world,
  }) => {
    await threeSessions(world);
    const target = { kind: "repo_handoff" };
    const handOff = (
      brief: AgentBrief,
      problem: string,
      recommended_action = "Renew the login in `make deploy-login` before every release.",
    ) =>
      submit(brief, {
        change: "handoff",
        target,
        edits: [],
        handoff: {
          title: problem,
          owner: "coding_agent",
          problem,
          recommended_action,
          done_condition: "A release finishes without a login prompt.",
        },
      });
    const LOGIN = "The deploy login expires during releases.";
    serveModel(
      undefined,
      ({ n, brief }) =>
        [[resolve(brief, target)], [handOff(brief, LOGIN)]][n] ?? [FINISH],
    );
    await world.run();
    const [first] = await db.select().from(schema.nocturneProposalsTable);
    await NocturneLabelModel.upsert({
      organizationId: world.organization.id,
      targetType: "proposal",
      targetId: first.id,
      label: "bad",
      feedback: "Not this",
      userId: world.alice.id,
    });
    await fourthSession(world);
    const OTHER = "The release script leaves the old build running.";
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief, target)],
          // The dismissed problem in other words.
          [
            handOff(
              brief,
              "the deploy login expires during releases!",
              "Refresh the login token first.",
            ),
          ],
          [handOff(brief, OTHER)],
          [handOff(brief, OTHER, "Stop the old build before deploying.")],
        ][n] ?? [FINISH],
    );

    const second = await world.run();

    const [, reworded, other, again] = model.turns.at(-1)?.results ?? [];
    expect(reworded).toMatchObject({ status: "rejected" });
    expect(String(reworded.reason)).toMatch(/^handoff_dismissed\b/);
    expect(other).toMatchObject({ status: "accepted" });
    expect(again).toMatchObject({ status: "rejected" });
    expect(
      await db
        .select({ body: schema.nocturneProposalsTable.body })
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, second)),
    ).toEqual([
      {
        body: expect.objectContaining({
          handoff: expect.objectContaining({ problem: OTHER }),
        }),
      },
    ]);
  });

  test("two people's finding in a repository goes to the repository, and one agent reads a repository's insights whatever their people", async ({
    world,
    makeUser,
  }) => {
    const carol = await makeUser({ name: "Carol" });
    const dave = await makeUser({ name: "Dave" });
    const pairs = [
      { people: [world.alice, world.bob], sessions: ["aaaa1111", "bbbb2222"] },
      { people: [carol, dave], sessions: ["cccc3333", "dddd4444"] },
    ];
    for (const [k, { people, sessions }] of pairs.entries()) {
      for (const [n, user] of people.entries()) {
        await world.record({
          user,
          sessionId: `${sessions[n]}-000${2 * k + n + 1}`,
          day: daysAgo(16 - 2 * k - n),
          what: `The deploy login expired ${k}`,
        });
      }
    }
    const grouped = JSON.stringify({
      into: [],
      new: pairs.map(({ sessions }, k) => ({
        kind: "problem",
        what: `The deploy login expires ${k}`,
        ids: sessions.map((session) => `${session}:p0`),
      })),
    });
    const model = serveModel(
      (_, modelName) => (modelName === GROUPER_MODEL ? grouped : undefined),
      // The agent works on the first insight alone.
      (turn) =>
        proposeSkillEdit({
          ...turn,
          brief: { ...turn.brief, insights: turn.brief.insights.slice(0, 1) },
        }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const briefs = model.turns.filter(({ n }) => n === 0);
    expect(briefs).toHaveLength(1);
    expect(briefs[0]?.brief.insights).toHaveLength(2);
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({
      changeKind: "skill_edit",
      scope: "team",
      repo: CANONICAL,
    });
  });

  test("a repository the organization does not allow is not cloned: its scope abstains", async ({
    world,
  }) => {
    await NocturneSettingsModel.putRepoAccess({
      organizationId: world.organization.id,
      githubAppConfigId: null,
      repoAllowlist: ["github.com/acme/other"],
    });
    await threeSessions(world);
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns).toEqual([]);
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
    expect(
      await db
        .select({ noChange: schema.nocturneInsightsTable.noChange })
        .from(schema.nocturneInsightsTable),
    ).toEqual([
      {
        noChange: expect.objectContaining({
          reason: expect.any(String),
          runId: id,
        }),
      },
    ]);
  });

  test("one person's habit outside any repository goes to their own skill", async ({
    world,
  }) => {
    const text = "# Deploy\n\nRun deploy.sh.\n";
    await ownDeploySkill(world, text);
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    const target = { kind: "personal_skill", name: "deploy" };
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0
        ? [resolve(brief, target)]
        : n === 1
          ? [
              submit(brief, {
                change: "skill_edit",
                target,
                edits: [
                  {
                    old: "Run deploy.sh.",
                    new: "Run login.sh, then deploy.sh.",
                  },
                ],
                grounding: [{ kind: "script", value: "deploy.sh" }],
              }),
            ]
          : [FINISH],
    );

    await world.run();

    expect(model.turns[0]?.brief.canonical_repo).toBeNull();
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({
      changeKind: "skill_edit",
      scope: "personal",
      repo: null,
      target: "~/.claude/skills/deploy/SKILL.md",
    });
    expect(proposal.citations?.map(({ userId }) => userId)).toEqual([
      world.alice.id,
      world.alice.id,
    ]);
  });

  test("a person's own handoff is published to their own scope, and once dismissed, a later run is told so and refuses it again", async ({
    world,
  }) => {
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    const target = { kind: "personal_handoff" };
    const handOff = (brief: AgentBrief) =>
      submit(brief, {
        change: "handoff",
        target,
        edits: [],
        // No repository to ground a command in: the sessions' evidence alone.
        grounding: [{ kind: "evidence", value: "login" }],
        handoff: {
          title: "Deploy login expires mid-release",
          owner: "human",
          problem: "The deploy login expires during releases.",
          recommended_action: "Renew the login before every release.",
          done_condition: "A release finishes without a login prompt.",
        },
      });
    const script: AgentScript = ({ n, brief }) =>
      [[resolve(brief, target)], [handOff(brief)]][n] ?? [FINISH];
    serveModel(undefined, script);

    const first = await world.run();

    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(
      await db
        .select({
          scope: schema.nocturneProposalsTable.scope,
          changeKind: schema.nocturneProposalsTable.changeKind,
          target: schema.nocturneProposalsTable.target,
        })
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, first)),
    ).toEqual([
      { scope: "personal", changeKind: "handoff", target: "personal" },
    ]);
    await NocturneLabelModel.upsert({
      organizationId: world.organization.id,
      targetType: "proposal",
      targetId: proposal.id,
      label: "bad",
      feedback: "Not this",
      userId: world.alice.id,
    });
    await world.record({
      user: world.alice,
      sessionId: "dddd4444-0004",
      day: daysAgo(13),
      what: "The deploy login expired on Friday",
      repo: "",
    });
    const model = serveModel(undefined, script);

    const second = await world.run();

    const [, resubmitted] = model.turns.at(-1)?.results ?? [];
    expect(resubmitted).toMatchObject({ status: "rejected" });
    expect(String(resubmitted.reason)).toMatch(/^handoff_dismissed\b/);
    expect(
      await db
        .select()
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, second)),
    ).toEqual([]);
  });

  test("a person's handoff still pending from one repository is not handed off again from another; another problem is", async ({
    world,
  }) => {
    const LATER = "github.com/acme/later";
    const record = async (repo: string, sessions: Array<[string, number]>) => {
      for (const [sessionId, days] of sessions)
        await world.record({
          user: world.alice,
          sessionId,
          day: daysAgo(days),
          what: "The deploy login expired",
          repo,
        });
    };
    const target = { kind: "personal_handoff" };
    const handOff = (brief: AgentBrief, problem: string) =>
      submit(brief, {
        change: "handoff",
        target,
        edits: [],
        grounding: [{ kind: "evidence", value: "login" }],
        handoff: {
          title: problem,
          owner: "human",
          problem,
          recommended_action: "Renew the login before every release.",
          done_condition: "A release finishes without a login prompt.",
        },
      });
    const LOGIN = "The deploy login expires during releases.";
    await record(REPO, [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ]);
    serveModel(
      undefined,
      ({ n, brief }) =>
        [[resolve(brief, target)], [handOff(brief, LOGIN)]][n] ?? [FINISH],
    );
    await world.run();
    expect(
      await db
        .select({ scope: schema.nocturneProposalsTable.scope })
        .from(schema.nocturneProposalsTable),
    ).toEqual([{ scope: "personal" }]);
    await record(LATER_REPO, [
      ["gggg8888-0008", 14],
      ["hhhh9999-0009", 13],
    ]);
    const OTHER = "The release script leaves the old build running.";
    // Only the other repository's agent hands anything off.
    const model = serveModel(undefined, ({ n, brief }) =>
      brief.canonical_repo === LATER
        ? ([
            [resolve(brief, target)],
            [handOff(brief, LOGIN)],
            [handOff(brief, OTHER)],
          ][n] ?? [FINISH])
        : [FINISH],
    );

    const second = await world.run();

    const later = model.turns.findLast(
      ({ brief }) => brief.canonical_repo === LATER,
    );
    const [, same, other] = later?.results ?? [];
    expect(same).toMatchObject({ status: "rejected" });
    expect(other).toMatchObject({ status: "accepted" });
    expect(
      await db
        .select({ body: schema.nocturneProposalsTable.body })
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, second)),
    ).toEqual([
      {
        body: expect.objectContaining({
          handoff: expect.objectContaining({ problem: OTHER }),
        }),
      },
    ]);
  });

  test("a new skill's reference files keep to the budget", async ({
    world,
  }) => {
    await threeSessions(world);
    const target = { kind: "repo_skill", skill_path: ".agents/skills/release" };
    const entry =
      "---\nname: release\ndescription: Cut a release.\n---\n# Release\n\nRun `make deploy-login` first; see references/steps.md.\n";
    const newSkill = (brief: AgentBrief, lines: number) =>
      submit(brief, {
        change: "new_skill",
        target,
        edits: [{ old: "", new: entry }],
        references: [{ file: "steps.md", text: "- a step\n".repeat(lines) }],
      });
    const model = serveModel(undefined, ({ n, brief, results }) => {
      const budget = Number(results[0]?.remaining_budget_tokens ?? 0);
      return (
        [
          [resolve(brief, target)],
          [newSkill(brief, budget + 5)],
          [newSkill(brief, 3)],
        ][n] ?? [FINISH]
      );
    });

    await world.run();

    const [over, within] = model.turns.at(-1)?.results.slice(1) ?? [];
    expect(over).toMatchObject({ status: "rejected" });
    expect(String(over.reason)).toMatch(/^fit_reference\b/);
    expect(within).toMatchObject({ status: "accepted" });
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({
      changeKind: "new_skill",
      target: ".agents/skills/release/SKILL.md",
      body: expect.objectContaining({
        edits: [{ old: "", new: entry }],
        new_skill: {
          name: "release",
          references: [{ file: "steps.md", text: "- a step\n".repeat(3) }],
        },
      }),
    });
  });

  test("two valid edits of one file over the batch's budget: the second is rejected", async ({
    world,
  }) => {
    await threeSessions(world);
    // Exactly `k` tokens: 4k characters, the last a newline.
    const lines = (k: number, word: string) =>
      `${Array.from({ length: k }, (_, i) => `- ${word} ${i}\n`)
        .join("")
        .slice(0, 4 * k - 1)}\n`;
    const model = serveModel(undefined, ({ n, brief, results }) => {
      // Each edit alone fits, its growth too; together they exceed the budget.
      const each =
        Math.min(
          Number(results[0]?.remaining_budget_tokens ?? 0),
          Number(results[0]?.remaining_growth_tokens ?? 0),
        ) - 2;
      return (
        [
          [resolve(brief, DEPLOY_SKILL)],
          [
            submit(brief, {
              change: "skill_edit",
              target: DEPLOY_SKILL,
              edits: [
                { old: "# Deploy\n", new: `# Deploy\n${lines(each, "check")}` },
              ],
            }),
          ],
          [
            submit(brief, {
              change: "skill_edit",
              target: DEPLOY_SKILL,
              edits: [{ old: "", new: lines(each, "then") }],
            }),
          ],
        ][n] ?? [FINISH]
      );
    });

    await world.run();

    const [first, second] = model.turns.at(-1)?.results.slice(1) ?? [];
    expect(first).toMatchObject({ status: "accepted" });
    expect(second).toMatchObject({ status: "rejected" });
    expect(String(second.reason)).toMatch(/^fit\b.*batch_/);
    expect(await db.select().from(schema.nocturneProposalsTable)).toHaveLength(
      1,
    );
  });

  test("a setup change of two files and a handoff go through the hosted sink and read back typed", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const world = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await threeSessions(world);
    const makefile = { kind: "repo_file", rel_path: "Makefile" };
    const script = { kind: "repo_file", rel_path: "scripts/release.sh" };
    const handoff = { kind: "repo_handoff" };
    const setupChange = (brief: AgentBrief, extra: object[]) =>
      submit(brief, {
        change: "setup",
        target: makefile,
        edits: [{ old: "deploy:\n", new: "deploy: deploy-login\n" }],
        additional_files: extra,
      });
    const model = serveModel(undefined, ({ n, brief }) => {
      const scriptEdit = {
        target: script,
        edits: [{ old: "make deploy\n", new: "make deploy || exit 1\n" }],
      };
      return (
        [
          [resolve(brief, makefile), resolve(brief, handoff)],
          [setupChange(brief, [scriptEdit])],
          [resolve(brief, script)],
          [setupChange(brief, [scriptEdit])],
          // Asked again in other words: the same call twice is answered once.
          [
            {
              ...resolve(brief, script),
              args: { target: script, citations: piecesOf(brief).toReversed() },
            },
          ],
          [
            submit(brief, {
              change: "handoff",
              target: handoff,
              edits: [],
              handoff: {
                title: "Deploy login expires mid-release",
                owner: "coding_agent",
                problem: "The deploy login expires during releases.",
                recommended_action:
                  "Renew the login in `make deploy-login` before every release.",
                done_condition: "A release finishes without a login prompt.",
              },
            }),
          ],
        ][n] ?? [FINISH]
      );
    });

    await world.run();

    const [
      makefileReceipt,
      handoffReceipt,
      withoutReceipt,
      before,
      accepted,
      after,
      handedOff,
    ] = model.turns.at(-1)?.results ?? [];
    expect(makefileReceipt).toMatchObject({ status: "resolved" });
    expect(handoffReceipt).toMatchObject({ status: "resolved_scope" });
    // Without a receipt for the second file, nothing of it is taken.
    expect(withoutReceipt).toMatchObject({ status: "rejected" });
    expect(accepted).toMatchObject({ status: "accepted" });
    // No agent loads these files: no budget, before or after.
    for (const receipt of [before, after]) {
      expect(receipt).toMatchObject({
        remaining_budget_tokens: null,
        remaining_growth_tokens: null,
      });
    }
    expect(handedOff).toMatchObject({ status: "accepted" });

    const rows = await db.select().from(schema.nocturneProposalsTable);
    const byKind = new Map(
      rows.map((row) => [
        row.changeKind,
        NocturneProposalBodySchema.parse(row.body),
      ]),
    );
    expect(byKind.get("setup")).toMatchObject({
      weight: expect.any(Number),
      budget_tokens: null,
      // " deploy-login": 13 characters.
      fit: { changed_tokens: 4, allowed_growth_tokens: null },
      additional_files: [
        {
          path: "scripts/release.sh",
          edits: [{ old: "make deploy\n", new: "make deploy || exit 1\n" }],
          fit: { changed_tokens: 3, net_tokens: 3 },
        },
      ],
      handoff: null,
    });
    expect(byKind.get("handoff")).toMatchObject({
      weight: expect.any(Number),
      budget_tokens: expect.any(Number),
      fit: null,
      additional_files: [],
      handoff: {
        owner: "coding_agent",
        title: "Deploy login expires mid-release",
        done_condition: "A release finishes without a login prompt.",
      },
    });
  });
});

const DEPLOY_SKILL = {
  kind: "repo_skill",
  skill_path: ".agents/skills/deploy",
};

/** An edit of the repo's deploy skill: the login before the deploy. */
function deploySkillEdit(brief: AgentBrief): AgentCall {
  return submit(brief, {
    change: "skill_edit",
    target: DEPLOY_SKILL,
    edits: [
      {
        old: "Run `make deploy`.",
        new: "Run `make deploy-login`, then `make deploy`.",
      },
    ],
  });
}

/** Resolves the repo's deploy skill, edits it, finishes. */
const proposeSkillEdit: AgentScript = ({ n, brief }) =>
  [[resolve(brief, DEPLOY_SKILL)], [deploySkillEdit(brief)]][n] ?? [FINISH];

/** A submission from the brief's insights and pieces, grounded on `make deploy-login`. */
function submit(
  brief: AgentBrief,
  draft: {
    change: string;
    target: object;
    edits: Array<{ old: string; new: string }>;
    references?: Array<{ file: string; text: string }>;
    grounding?: Array<{ kind: string; value: string }>;
    additional_files?: object[];
    handoff?: object;
  },
): AgentCall {
  return {
    name: "submit_proposal",
    args: {
      insight_ids: brief.insights.map(({ insight_id }) => insight_id),
      citations: piecesOf(brief),
      grounding: [{ kind: "command", value: "make deploy-login" }],
      rationale: "Renew the deploy login before a release",
      ...draft,
    },
  };
}

describe("the Curator stage, steering", () => {
  const steer = async (
    world: World,
    steering: { organization: string; alice: string; bob: string },
  ) => {
    const organizationId = world.organization.id;
    await NocturneSettingsModel.putAdminSettings({
      organizationId,
      instructions: steering.organization,
      decisionLlmApiKeyId: null,
      decisionModelId: null,
    });
    for (const [user, instructions] of [
      [world.alice, steering.alice],
      [world.bob, steering.bob],
    ] as const) {
      await NocturneUserSettingsModel.put({
        organizationId,
        userId: user.id,
        instructions,
      });
    }
  };

  test("a repository's brief gets the organization's steering only, even when it may edit a person's setup; what the run froze holds when it resumes", async ({
    world,
  }) => {
    await steer(world, {
      organization: "Keep CI fast",
      alice: "Alice keeps her skills short",
      bob: "Bob likes long rules",
    });
    // Alice alone works in the repository: its agent may edit her setup.
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
      });
    }
    const id = await world.create();
    // The worker stops at the agent's first call, the plan saved.
    const shutdown = new AbortController();
    serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    const { curator } = (await runRow(id)).state as {
      curator: {
        scopes: Array<{ key: string; owners: string[]; input: object }>;
      };
    };
    expect(curator.scopes).toEqual([
      expect.objectContaining({
        key: `repo:${CANONICAL}`,
        owners: [world.alice.id],
        input: expect.objectContaining({
          org_instructions: "Keep CI fast",
          personal_instructions: null,
        }),
      }),
    ]);
    // Changed while the run is paused: the next run reads it, not this one.
    await steer(world, {
      organization: "Changed mid-run",
      alice: "Changed mid-run",
      bob: "Changed mid-run",
    });
    const model = serveModel(undefined, () => [FINISH]);

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns[0]?.brief.canonical_repo).toBe(CANONICAL);
    expect(model.turns[0]?.brief.steering).toEqual({
      organization: "Keep CI fast",
    });
  });

  test("a person's own brief gets the organization's steering and theirs, never another person's", async ({
    world,
  }) => {
    await steer(world, {
      organization: "Keep CI fast",
      alice: "Alice keeps her skills short",
      bob: "Bob likes long rules",
    });
    // Her finding spans the repository and work outside any: her own scope.
    for (const [sessionId, days, repo] of [
      ["aaaa1111-0001", 16, REPO],
      ["bbbb2222-0002", 15, ""],
      ["cccc3333-0003", 14, ""],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo,
      });
    }
    const model = serveModel(undefined, () => [FINISH]);

    await world.run();

    expect(model.turns[0]?.brief.canonical_repo).toBeNull();
    expect(model.turns[0]?.brief.steering).toEqual({
      organization: "Keep CI fast",
      personal: "Alice keeps her skills short",
    });
  });
});

describe("the Curator stage, later edits", () => {
  test("a person's own file resolves with when it last changed on their computer, as their program read it with its text", async ({
    world,
  }) => {
    const changed = new Date(`${daysAgo(2)}T08:00:00Z`);
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n", changed);
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    const ownSkill = { kind: "personal_skill", name: "deploy" };
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0 ? [resolve(brief, ownSkill)] : [FINISH],
    );

    await world.run();

    expect(model.turns[1]?.results).toEqual([
      expect.objectContaining({
        status: "resolved",
        base_mtime: changed.toISOString(),
      }),
    ]);
  });

  test("a replacement of lines a commit changed after the cited failures is turned away and leaves nothing; an append to the file still goes", async ({
    world,
  }) => {
    for (const [user, sessionId, days] of [
      [world.alice, "aaaa1111-0001", 16],
      [world.alice, "bbbb2222-0002", 15],
      [world.bob, "cccc3333-0003", 14],
    ] as const) {
      await world.record({
        user,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: LATER_REPO,
      });
    }
    const replace = (brief: AgentBrief) =>
      submit(brief, {
        change: "skill_edit",
        target: DEPLOY_SKILL,
        edits: [
          {
            old: "Run `make deploy-login` first.",
            new: "Run `make deploy-login`, then `make deploy`.",
          },
        ],
      });
    const append = (brief: AgentBrief) =>
      submit(brief, {
        change: "skill_edit",
        target: DEPLOY_SKILL,
        edits: [
          { old: "", new: "\nA login expires after a day: renew it first.\n" },
        ],
      });
    const model = serveModel(
      undefined,
      ({ n, brief }) =>
        [
          [resolve(brief, DEPLOY_SKILL)],
          [replace(brief)],
          [resolve(brief, DEPLOY_SKILL)],
          [append(brief)],
        ][n] ?? [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [before, rejected, after, accepted] =
      model.turns.at(-1)?.results ?? [];
    expect(rejected).toMatchObject({ status: "rejected" });
    expect(String(rejected?.reason)).toMatch(
      /^touched_lines_edited_after_evidence\b/,
    );
    // The rejected draft spent nothing of the file's room.
    const room = (result: typeof before) => ({
      budget: result?.remaining_budget_tokens,
      growth: result?.remaining_growth_tokens,
    });
    expect(room(before).budget).toBeGreaterThan(0);
    expect(room(after)).toEqual(room(before));
    expect(accepted).toMatchObject({ status: "accepted" });
    // The rejected draft's edit is no proposal; the append is.
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals).toEqual([
      expect.objectContaining({
        changeKind: "skill_edit",
        repo: "github.com/acme/later",
        target: ".agents/skills/deploy/SKILL.md",
      }),
    ]);
  });
});

describe("the Curator stage, failing", () => {
  test("a file too large or not text is no base: its target abstains", async ({
    world,
  }) => {
    await threeSessions(world);
    const file = (rel_path: string) => ({ kind: "repo_file", rel_path });
    const model = serveModel(undefined, ({ n, brief }) =>
      n === 0
        ? [
            resolve(brief, file("assets/blob.txt")),
            resolve(brief, file("docs/huge.txt")),
          ]
        : [FINISH],
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [blob, huge] = model.turns.at(-1)?.results ?? [];
    expect(blob).toMatchObject({ status: "abstain" });
    expect(String(blob.reason)).toMatch(/^base_not_text\b/);
    expect(huge).toMatchObject({ status: "abstain" });
    expect(String(huge.reason)).toMatch(/^base_too_large\b/);
  });

  test("evidence older than the window adds no piece, day or person", async ({
    world,
  }) => {
    await threeSessions(world);
    await world.record({
      user: world.bob,
      sessionId: "dddd4444-0004",
      day: daysAgo(120),
      what: "The deploy login expired long ago",
    });
    const model = serveModel();

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [insight] = await db.select().from(schema.nocturneInsightsTable);
    const grouped = await db
      .select()
      .from(schema.nocturneInsightEntriesTable)
      .where(eq(schema.nocturneInsightEntriesTable.insightId, insight.id));
    expect(grouped).toHaveLength(4);
    const brief = model.turns[0]?.brief;
    const evidence = brief?.insights.flatMap((i) => i.evidence) ?? [];
    expect(evidence).toHaveLength(3);
    expect(evidence.every((e) => !e.piece.startsWith("dddd4444"))).toBe(true);
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    expect(proposal).toMatchObject({ sessionsN: 3 });
    expect(proposal.citations).toHaveLength(3);
  });

  test("when no scope's agent finishes, the run fails and says why", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel((_, model) => {
      if (model === MODEL) throw new Error("the provider is down");
      return undefined;
    });

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "failed" });
    // A repository scope is named: everyone may read which one failed.
    expect(row.error).toContain(`repo:${CANONICAL}`);
    expect(await scopeFailures(world, id)).toEqual([
      {
        scope: { kind: "repo", scopeKey: `repo:${CANONICAL}` },
        turn: 0,
        purpose: "agent",
        beforeAnsweredTurn: true,
        reason: "model_failed",
        detail: expect.any(String),
      },
    ]);
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });

  test("a person's own scope that fails is counted in the run's error, never named; its failure says whose it is", async ({
    world,
  }) => {
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    serveModel((_, model) => {
      if (model === MODEL) throw new Error("the provider is down");
      return undefined;
    });

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "failed" });
    expect(row.error).not.toContain(world.alice.id);
    expect(await scopeFailures(world, id)).toEqual([
      expect.objectContaining({
        scope: { kind: "personal", userId: world.alice.id },
        turn: 0,
        purpose: "agent",
        beforeAnsweredTurn: true,
        reason: "model_failed",
      }),
    ]);
  });

  test("a person's own scope that fails while a repository's finishes: the run is done, its error counts the person's scope and never names them", async ({
    world,
  }) => {
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
    await threeSessions(world);
    for (const [sessionId, days] of [
      ["gggg8888-0008", 16],
      ["hhhh9999-0009", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    serveModel(undefined, () => [FINISH]);
    // The person's own scope, briefed with no repository, is refused.
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as ProviderRequest;
        if (body.model !== MODEL) return;
        if (agentTurn(body).brief.canonical_repo !== null) return;
        return HttpResponse.json({ error: { message: "no" } }, { status: 400 });
      }),
    );

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "done" });
    expect(row.error).not.toContain(world.alice.id);
    expect(await scopeFailures(world, id)).toEqual([
      expect.objectContaining({
        scope: { kind: "personal", userId: world.alice.id },
        turn: 0,
        purpose: "agent",
        beforeAnsweredTurn: true,
        reason: "model_failed",
      }),
    ]);
  });

  test("a model answer cut at its output limit runs none of its calls", async ({
    world,
  }) => {
    await threeSessions(world);
    const model = serveModel();
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if ((await modelOf(request)) !== MODEL) return;
        const turn = agentTurn((await request.json()) as ProviderRequest);
        model.turns.push(turn);
        const answer = (await toolCalls(turn.n, proposeRule(turn)).json()) as {
          choices: Array<{ finish_reason: string }>;
        };
        answer.choices[0].finish_reason = "length";
        return HttpResponse.json(answer);
      }),
    );

    const id = await world.run();

    const row = await runRow(id);
    expect(row).toMatchObject({ status: "failed" });
    expect(row.error).toContain(`repo:${CANONICAL}`);
    expect(await scopeFailures(world, id)).toEqual([
      {
        scope: { kind: "repo", scopeKey: `repo:${CANONICAL}` },
        turn: 0,
        purpose: "agent",
        beforeAnsweredTurn: true,
        reason: "truncated",
        detail: null,
      },
    ]);
    expect(model.turns).toHaveLength(1);
    // The cut answer was paid for, and the scope's trajectory says so.
    expect(row.stageTokens?.curator).toEqual({ input: 10, output: 5 });
    const [trajectory] = await NocturneTrajectoryModel.findForRun({
      organizationId: world.organization.id,
      runId: id,
    });
    expect(trajectory).toMatchObject({
      turnCount: 1,
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });
});

describe("the Curator stage, resumed", () => {
  test("a resumed scope whose rejected proposal is no longer rejected is told nothing of it, from its first call, and no longer holds its intent back", async ({
    world,
  }) => {
    await threeSessions(world);
    const first = await dismissedProposal(world);
    await fourthSession(world);
    const id = await world.create();
    const shutdown = new AbortController();
    const model = serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    expect(model.turns.map(({ brief }) => brief.rejected_feedback)).toEqual([
      [expect.objectContaining({ feedback: "Not how we release" })],
    ]);
    // The run kept its scope, with the rejection it was told.
    const { state } = await runRow(id);
    const kept = (
      state as { curator?: { scopes: Array<{ rejected: unknown[] }> } }
    ).curator?.scopes;
    expect(kept?.map(({ rejected }) => rejected.length)).toEqual([1]);
    // Someone takes the rejection back.
    await NocturneLabelModel.upsert({
      organizationId: world.organization.id,
      targetType: "proposal",
      targetId: first.id,
      label: "good",
      feedback: "",
      userId: world.bob.id,
    });
    const calls = model.models.length;

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(model.models[calls]).toBe(MODEL);
    expect(
      model.turns.slice(1).map(({ brief }) => brief.rejected_feedback),
    ).toEqual(model.turns.slice(1).map(() => []));
    expect(model.turns.length).toBeGreaterThan(1);
    // Nor does the sink hold back the dismissal the rejection was: the
    // rule file resolves for the same intent.
    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [resolved] = model.turns.at(-1)?.results ?? [];
    expect(resolved).toMatchObject({ status: "resolved" });
  });

  test("a resumed scope whose landed change rests on a record taken back since is told nothing of it, and the trajectory that may quote it goes", async ({
    world,
  }) => {
    // Alice's habit outside any repository goes to her own setup.
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    // An older session of hers, which the run does not read, is all that a
    // change her computer applied rests on.
    await world.record({
      user: world.alice,
      sessionId: "0000aaaa-0000",
      day: daysAgo(20),
      what: "The release notes went stale",
      repo: "",
    });
    const [older] = await db
      .select()
      .from(schema.nocturneRecordsTable)
      .where(eq(schema.nocturneRecordsTable.sessionId, "0000aaaa-0000"));
    const path = "~/.claude/CLAUDE.md";
    const [change] = await db
      .insert(schema.nocturneProposalsTable)
      .values({
        organizationId: world.organization.id,
        runId: await world.create(),
        changeKind: "rule",
        scope: "personal",
        repo: null,
        target: path,
        body: nocturneProposalBody({
          to: {
            scope: "personal",
            path,
            destination: `personal:${world.alice.id}:${path}`,
          },
        }),
        sessionsN: 1,
        sessionsM: 1,
        citations: [
          {
            userId: world.alice.id,
            pieceKey: older.sessionId,
            promptHashes: older.promptHashes,
            canonicalRepo: null,
            day: older.day,
          },
        ],
      })
      .returning();
    await NocturneApplyModel.saveDeviceResult({
      organizationId: world.organization.id,
      proposalId: change.id,
      sink: "archestra_cli",
      userId: world.alice.id,
      result: { state: "done" },
    });
    // The run reads her two newest sessions, not the older one.
    const id = await world.create(2);
    const shutdown = new AbortController();
    const model = serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    expect(model.turns.map(({ brief }) => brief.merged_proposals)).toEqual([
      [expect.objectContaining({ change: "rule", path })],
    ]);
    const trajectories = () =>
      db
        .select()
        .from(schema.nocturneCuratorTrajectoriesTable)
        .where(eq(schema.nocturneCuratorTrajectoriesTable.runId, id));
    expect(await trajectories()).toHaveLength(1);

    // Alice deletes the older session while the run is stopped.
    await nocturneService.deleteRecord({
      caller: { organizationId: world.organization.id, userId: world.alice.id },
      id: older.id,
    });

    expect(await trajectories()).toEqual([]);
    const calls = model.turns.length;
    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const resumed = model.turns.slice(calls);
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed.map(({ brief }) => brief.merged_proposals)).toEqual(
      resumed.map(() => []),
    );
  });

  test("a resumed scope whose landed change lost a cited piece with no record is told nothing of it, and the trajectory that may quote it goes", async ({
    world,
  }) => {
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    // A change her computer applied cites two cuts superseded since: no
    // record is left of either, so none pins the run.
    const cut = (pieceKey: string) => ({
      userId: world.alice.id,
      pieceKey,
      promptHashes: [],
      canonicalRepo: null,
      day: daysAgo(20),
    });
    const path = "~/.claude/CLAUDE.md";
    const [change] = await db
      .insert(schema.nocturneProposalsTable)
      .values({
        organizationId: world.organization.id,
        runId: await world.create(),
        changeKind: "rule",
        scope: "personal",
        repo: null,
        target: path,
        body: nocturneProposalBody({
          to: {
            scope: "personal",
            path,
            destination: `personal:${world.alice.id}:${path}`,
          },
        }),
        sessionsN: 2,
        sessionsM: 2,
        citations: [cut("2222cccc-0000-c1"), cut("3333dddd-0000-c1")],
      })
      .returning();
    await NocturneApplyModel.saveDeviceResult({
      organizationId: world.organization.id,
      proposalId: change.id,
      sink: "archestra_cli",
      userId: world.alice.id,
      result: { state: "done" },
    });
    const id = await world.create(2);
    const shutdown = new AbortController();
    const model = serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    expect(model.turns.map(({ brief }) => brief.merged_proposals)).toEqual([
      [expect.objectContaining({ change: "rule", path })],
    ]);
    const trajectories = () =>
      db
        .select()
        .from(schema.nocturneCuratorTrajectoriesTable)
        .where(eq(schema.nocturneCuratorTrajectoriesTable.runId, id));
    expect(await trajectories()).toHaveLength(1);

    // Alice takes one cut back while the run is stopped; the change still
    // stands on the other.
    await nocturneEvidence.retract({
      organizationId: world.organization.id,
      userId: world.alice.id,
      pieceKey: "2222cccc-0000-c1",
      reason: "deleted",
    });

    expect(await trajectories()).toEqual([]);
    // Nothing scrubbed the run: it resumes its curator.
    expect(await runRow(id)).toMatchObject({
      state: expect.objectContaining({ stage: "curator" }),
    });
    const calls = model.turns.length;
    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const resumed = model.turns.slice(calls);
    expect(resumed.length).toBeGreaterThan(0);
    expect(resumed.map(({ brief }) => brief.merged_proposals)).toEqual(
      resumed.map(() => []),
    );
  });

  test("a landed change that loses a cited piece between two turns is never sent again: the scope starts over without it", async ({
    world,
  }) => {
    await ownDeploySkill(world, "# Deploy\n\nRun deploy.sh.\n");
    for (const [sessionId, days] of [
      ["aaaa1111-0001", 16],
      ["bbbb2222-0002", 15],
    ] as const) {
      await world.record({
        user: world.alice,
        sessionId,
        day: daysAgo(days),
        what: "The deploy login expired",
        repo: "",
      });
    }
    // A change her computer applied cites two cuts superseded since: no
    // record is left of either, so none pins the run.
    const cut = (pieceKey: string) => ({
      userId: world.alice.id,
      pieceKey,
      promptHashes: [],
      canonicalRepo: null,
      day: daysAgo(20),
    });
    const path = "~/.claude/CLAUDE.md";
    const [change] = await db
      .insert(schema.nocturneProposalsTable)
      .values({
        organizationId: world.organization.id,
        runId: await world.create(),
        changeKind: "rule",
        scope: "personal",
        repo: null,
        target: path,
        body: nocturneProposalBody({
          to: {
            scope: "personal",
            path,
            destination: `personal:${world.alice.id}:${path}`,
          },
        }),
        sessionsN: 2,
        sessionsM: 2,
        citations: [cut("2222cccc-0000-c1"), cut("3333dddd-0000-c1")],
      })
      .returning();
    await NocturneApplyModel.saveDeviceResult({
      organizationId: world.organization.id,
      proposalId: change.id,
      sink: "archestra_cli",
      userId: world.alice.id,
      result: { state: "done" },
    });
    const model = serveModel();
    // Alice takes one cut back while the agent's first turn is answered.
    let retracted = false;
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        if (!retracted && (await modelOf(request)) === MODEL) {
          retracted = true;
          await nocturneEvidence.retract({
            organizationId: world.organization.id,
            userId: world.alice.id,
            pieceKey: "2222cccc-0000-c1",
            reason: "deleted",
          });
        }
        return undefined;
      }),
    );

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [first, ...later] = model.turns;
    expect(first.brief.merged_proposals).toEqual([
      expect.objectContaining({ change: "rule", path }),
    ]);
    expect(later.length).toBeGreaterThan(0);
    expect(later.map(({ brief }) => brief.merged_proposals)).toEqual(
      later.map(() => []),
    );
    // The scope started over from its first turn, and its trajectory holds
    // only the turns after it.
    expect(later[0].n).toBe(0);
    const [trajectory] = await db
      .select()
      .from(schema.nocturneCuratorTrajectoriesTable)
      .where(eq(schema.nocturneCuratorTrajectoriesTable.runId, id));
    expect(
      await db
        .select()
        .from(schema.nocturneCuratorTurnsTable)
        .where(
          eq(schema.nocturneCuratorTurnsTable.trajectoryId, trajectory.id),
        ),
    ).toHaveLength(later.length);
  });

  test("a resumed scope whose dismissal still stands keeps its turns and its accepted proposal, and still holds the dismissed intent back", async ({
    world,
  }) => {
    await threeSessions(world);
    await dismissedProposal(world);
    await fourthSession(world);
    const id = await world.create();
    // A skill edit (the dismissal holds back rules) is accepted, then the
    // run stops; the dismissed rule is asked for once it is back.
    const shutdown = new AbortController();
    const model = serveModel(
      (_, used) => {
        if (used === MODEL && model.turns.length === 2) shutdown.abort();
        return undefined;
      },
      ({ n, brief }) => {
        switch (n) {
          case 0:
            return [resolve(brief, DEPLOY_SKILL)];
          case 1:
            return [deploySkillEdit(brief)];
          case 2:
            return [resolve(brief)];
          default:
            return [FINISH];
        }
      },
    );
    await runUntilShutdown(id, shutdown);

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    // The turns before the stop are not asked for again.
    expect(model.turns.map(({ n }) => n)).toEqual([0, 1, 2, 2, 3]);
    expect(model.turns.at(-1)?.results).toEqual([
      expect.objectContaining({ status: "resolved" }),
      expect.objectContaining({ status: "accepted" }),
      expect.objectContaining({ status: "abstain" }),
    ]);
    expect(String(model.turns.at(-1)?.results[2]?.reason)).toMatch(
      /^ineligible\b.*dismissed/,
    );
    expect(
      await db
        .select()
        .from(schema.nocturneProposalsTable)
        .where(eq(schema.nocturneProposalsTable.runId, id)),
    ).toEqual([
      expect.objectContaining({
        changeKind: "skill_edit",
        target: ".agents/skills/deploy/SKILL.md",
      }),
    ]);
  });

  test("a run stopped between resolving a target and proposing for it proposes against the same base", async ({
    world,
  }) => {
    await threeSessions(world);
    const id = await world.create();
    const shutdown = new AbortController();
    const model = serveModel((_, used) => {
      if (used === MODEL && model.turns.length === 1) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    // The run's state keeps the resolved base by its hash, not its text.
    const { state } = await runRow(id);
    expect(JSON.stringify(state)).toContain("base_hash");
    expect(JSON.stringify(state)).not.toContain("Run the tests with");

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(model.turns.map(({ n }) => n)).toEqual([0, 1, 1, 2]);
    expect(model.turns.at(-1)?.results).toEqual([
      expect.objectContaining({
        status: "resolved",
        base_text: "# Agents\n\nRun the tests with `make test`.\n",
      }),
      expect.objectContaining({ status: "accepted" }),
    ]);
    expect(await db.select().from(schema.nocturneProposalsTable)).toHaveLength(
      1,
    );
  });

  test("a repository's proposals are published before a person's own scope starts, which is told of them; a resumed run stores them once", async ({
    world,
  }) => {
    await twoScopes(world);
    const shutdown = new AbortController();
    const published: string[][] = [];
    const personal: AgentBrief[] = [];
    serveModel(undefined, (turn) => {
      if (turn.brief.canonical_repo !== null) return proposeRule(turn);
      personal.push(turn.brief);
      return [FINISH];
    });
    server.use(
      http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
        const body = (await request.clone().json()) as ProviderRequest;
        if (body.model !== MODEL) return;
        if (agentTurn(body).brief.canonical_repo !== null) return;
        published.push(await proposalIds());
        // The worker stops while the person's own scope is first asked.
        shutdown.abort();
        return;
      }),
    );

    const id = await world.create();
    await runUntilShutdown(id, shutdown);
    expect((await runRow(id)).status).toBe("running");
    const before = await proposalIds();
    expect(before).toHaveLength(1);

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({ status: "done" });
    expect(await proposalIds()).toEqual(before);
    expect(published).toEqual([before, before]);
    for (const { run_proposals: told } of personal) {
      expect(told).toMatchObject([
        { repo: CANONICAL, change: "rule", target: "AGENTS.md" },
      ]);
    }
  });

  test.for([
    { review: "none", kept: false },
    { review: "failed apply", kept: false },
    { review: "applied", kept: true },
    { review: "rated", kept: true },
  ] as const)(
    "a run that starts over after it published a proposal proposes anew, and keeps the one before only if someone rated or applied it ($review)",
    async ({ review, kept }, { world, makeUser }) => {
      await twoScopes(world);
      // Enough people for a rule without Bob.
      await fourthSession(world, await makeUser({ name: "Carol" }));
      const retract = await retractor(world);
      serveModel(undefined, (turn) =>
        turn.brief.canonical_repo === null ? [FINISH] : proposeRule(turn),
      );
      let before: string[] | null = null;
      server.use(
        http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
          const body = (await request.clone().json()) as ProviderRequest;
          if (body.model !== MODEL || before) return;
          if (agentTurn(body).brief.canonical_repo !== null) return;
          before = await proposalIds();
          if (review === "failed apply" || review === "applied") {
            await db.insert(schema.nocturneAppliesTable).values({
              organizationId: world.organization.id,
              proposalId: before[0],
              sink: "pull_request",
              state: review === "applied" ? "done" : "failed",
              userId: world.alice.id,
            });
          }
          if (review === "rated") {
            await NocturneLabelModel.upsert({
              organizationId: world.organization.id,
              targetType: "proposal",
              targetId: before[0],
              label: "good",
              feedback: "",
              userId: world.alice.id,
            });
          }
          await retract();
          return;
        }),
      );

      const id = await world.run();

      expect(await runRow(id)).toMatchObject({ status: "done" });
      expect(before).toHaveLength(1);
      const after = await proposalIds();
      // The same edit again: beside a kept one it is not stored twice.
      expect(after).toHaveLength(1);
      expect(after[0] === before?.[0]).toBe(kept);
    },
  );

  test("a finished run saved by the previous version still tells the next run what it saw", async ({
    world,
  }) => {
    await threeSessions(world);
    serveModel((_, model) => (model === GROUPER_MODEL ? "{}" : undefined));
    const first = await world.run();
    const { state } = await runRow(first);
    expect(state).toMatchObject({ stage: "done" });
    await db
      .update(schema.nocturneRunsTable)
      .set({ state: { ...(state as object), version: 6 } })
      .where(eq(schema.nocturneRunsTable.id, first));
    await fourthSession(world);

    const second = await world.run();

    expect(await runRow(second)).toMatchObject({ status: "done" });
  });

  test("a run whose saved state is of another version fails, and says nothing of its contents", async ({
    world,
  }) => {
    await threeSessions(world);
    const id = await world.create();
    const shutdown = new AbortController();
    const model = serveModel((_, used) => {
      if (used === MODEL) shutdown.abort();
      return undefined;
    });
    await runUntilShutdown(id, shutdown);
    const { state } = await runRow(id);
    await db
      .update(schema.nocturneRunsTable)
      .set({ state: { ...(state as object), version: 6 } })
      .where(eq(schema.nocturneRunsTable.id, id));
    const calls = [model.prompts.length, model.turns.length];

    await handleNocturneRun({ runId: id }, { taskId: "task" });

    expect(await runRow(id)).toMatchObject({
      status: "failed",
      error: "The run failed unexpectedly (NocturneUnknownStateError)",
    });
    expect([model.prompts.length, model.turns.length]).toEqual(calls);
    expect(await db.select().from(schema.nocturneProposalsTable)).toEqual([]);
  });
});

describe("the review scores", () => {
  test("each routed proposal is scored before it is published, by the organization's decision model", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await threeSessions(world);
    const decisions = await serveDecisions(
      world,
      { makeSecret, makeLlmProviderApiKey },
      "answer",
    );
    serveModel(minedAgain);

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const [proposal] = await db.select().from(schema.nocturneProposalsTable);
    const { decision_score: score } = NocturneProposalBodySchema.parse(
      proposal.body,
    );
    // Expected level 3 of 4, and its worst flag 0.2.
    expect(score).toMatchObject({
      provider: "jev",
      model: "jev-1.16.0",
      actionable_quality: 0.75,
      distribution: [0, 0, 0.25, 0.5, 0.25],
      flags: {
        generic_platitude: 0.2,
        umbrella_or_bundled: 0.1,
        short_lived_or_trivial: 0,
        rewrites_unrelated_user_text: 0.05,
      },
      cost: { inputTokens: 100, outputTokens: 0 },
    });
    expect(score?.review_score).toBeCloseTo(0.75 * 0.8, 10);
    const scored = decisions.requests.filter(({ body }) =>
      questionsOf(body).includes("actionable_quality"),
    );
    expect(scored).toHaveLength(1);
    // The decision calls are counted apart from the stages' calls.
    const [run] = await db
      .select({ stageTokens: schema.nocturneRunsTable.stageTokens })
      .from(schema.nocturneRunsTable)
      .where(eq(schema.nocturneRunsTable.id, id));
    expect(run.stageTokens?.decision?.input).toBe(
      100 * decisions.requests.length,
    );
  });

  test("a proposal whose score call fails is published unscored", async ({
    world,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await threeSessions(world);
    await serveDecisions(
      world,
      { makeSecret, makeLlmProviderApiKey },
      "fail_scores",
    );
    serveModel(minedAgain);

    const id = await world.run();

    expect(await runRow(id)).toMatchObject({ status: "done" });
    const proposals = await db.select().from(schema.nocturneProposalsTable);
    expect(proposals).toHaveLength(1);
    expect(
      NocturneProposalBodySchema.parse(proposals[0].body).decision_score,
    ).toBeUndefined();
  });
});

/**
 * The Miner's record of each triaged piece, and the Grouper's grouping of
 * them: a piece mined again gives its problem the next id.
 */
function minedAgain(_prompt: string, model: string): string | undefined {
  if (model === MINER_MODEL) return MINED;
  if (model === GROUPER_MODEL) return GROUPED.replaceAll(":p0", ":p1");
  return undefined;
}

/** The question names a decision request asked. */
function questionsOf(body: unknown): string[] {
  return Object.keys(
    (body as { questions: Record<string, unknown> }).questions,
  );
}

/**
 * The organization's decision key on a fake Jev endpoint: a triage mines
 * every piece, and a proposal scores level 3 of 4 with a worst flag of 0.2,
 * unless `fail_scores`, when scoring answers an error.
 */
async function serveDecisions(
  world: World,
  fixtures: Pick<Fixtures, "makeSecret" | "makeLlmProviderApiKey">,
  mode: "answer" | "fail_scores",
) {
  const decisions = await startFakeDecisionServer(({ body }) => {
    const names = questionsOf(body);
    if (!names.includes("actionable_quality")) {
      return decisionReply({
        friction: { type: "noul", noul: 0.9 },
        chore: { type: "noul", noul: 0.1 },
        setup: { type: "noul", noul: 0 },
        sensitive: { type: "noul", noul: 0.01 },
      });
    }
    if (mode === "fail_scores") {
      return { kind: "json", status: 500, body: { error: "down" } };
    }
    return decisionReply({
      actionable_quality: {
        type: "score",
        score: 3,
        probabilities: { "0": 0, "1": 0, "2": 0.25, "3": 0.5, "4": 0.25 },
      },
      generic_platitude: { type: "noul", noul: 0.2 },
      umbrella_or_bundled: { type: "noul", noul: 0.1 },
      short_lived_or_trivial: { type: "noul", noul: 0 },
      rewrites_unrelated_user_text: { type: "noul", noul: 0.05 },
    });
  });
  onTestFinished(decisions.close);
  // The fake is a real server: let MSW pass its requests through.
  server.use(
    http.all(
      ({ request }) => request.url.startsWith(decisions.origin),
      () => passthrough(),
    ),
  );
  // Each test its own secret: the decision breaker keys on it.
  const secret = await fixtures.makeSecret({
    secret: { apiKey: `jev-${crypto.randomUUID()}` },
  });
  const key = await fixtures.makeLlmProviderApiKey(
    world.organization.id,
    secret.id,
    { provider: "jev", baseUrl: `${decisions.origin}/v1/systemone` },
  );
  await NocturneSettingsModel.putAdminSettings({
    organizationId: world.organization.id,
    instructions: null,
    decisionLlmApiKeyId: key.id,
    decisionModelId: null,
  });
  return decisions;
}

function decisionReply(answers: Record<string, unknown>): FakeDecisionReply {
  return {
    kind: "json",
    status: 200,
    body: {
      model: "jev-1.16.0",
      answers,
      usage: { input_tokens: 100, output_tokens: 0, cost: 0.000004 },
    },
  };
}
