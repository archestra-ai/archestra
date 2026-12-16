import { promisify } from "node:util";
import { gunzip } from "node:zlib";
import {
  minerParts,
  minerPrompt,
  parseMinerAnswer,
  pipelineVersion,
  readClaudeCodeSession,
  systemPrompt,
} from "@archestra/dreamer-rs";
import { generateText } from "ai";
import { createDirectLLMModel } from "@/clients/llm-client";
import config from "@/config";
import { resolveApiKeyFromChatApiKey } from "@/knowledge-base/kb-llm-client";
import { LlmProviderApiKeyModelLinkModel, OrganizationModel } from "@/models";
import CodingSessionModel from "@/models/coding-session";
import DreamerRecordModel from "@/models/dreamer-record";
import { TaskInterruptedByShutdownError } from "@/task-queue/task-interrupted-error";
import type { TaskHandlerContext } from "@/types";
import type { DreamerProblem, DreamerTask } from "@/types/dreamer";
import type { CodingSessionMinerState } from "@/types/session-upload";
import {
  defaultMaxOutputTokens,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";

/**
 * The dreamer's review of an uploaded coding session, on the deployment: the
 * same Miner that `archestra dreamer mine` runs on a computer, with the
 * organization's default model in place of `claude -p`. It reviews only the
 * prompts that the last review did not, and stores the record where the
 * dreamer job reads records (`dreamer_records`). A session the Miner finds
 * private gets no record. Prompts and answers are never logged.
 */
export async function handleCodingSessionMine(
  payload: Record<string, unknown>,
  context: TaskHandlerContext,
): Promise<void> {
  if (typeof payload.codingSessionId !== "string") {
    throw new Error("Missing codingSessionId");
  }
  if (!config.dreamer.enabled) return;
  try {
    await review({
      codingSessionId: payload.codingSessionId,
      signal: context.shutdownSignal ?? new AbortController().signal,
    });
  } catch (error) {
    if (context.shutdownSignal?.aborted) {
      throw new TaskInterruptedByShutdownError();
    }
    throw error;
  }
}

// === internal ===

/** One model call; the CLI allows 15 minutes for one `claude -p`. */
const CALL_TIMEOUT_MS = 15 * 60_000;
/** Calls for one part: an answer with no JSON is asked once more. */
const ATTEMPTS = 2;
/** The characters of the first prompt that name a session with no title. */
const TITLE_CHARS = 120;

const gunzipAsync = promisify(gunzip);

type Ask = (params: { prompt: string; signal: AbortSignal }) => Promise<string>;

/** The core's `Session`, as far as this module reads it. */
type CoreSession = {
  id: string;
  title: string;
  end: string | null;
  prompts: number;
  events: Array<{ role: string; text: string }>;
};

/** The core's `Record`, as far as this module reads it. */
type CoreRecord = {
  tasks: Array<{ id: string; did: string; skill: string; steps: string }>;
  problems: Array<{
    id: string;
    what: string;
    quote: string;
    skill: string;
    needed: string;
  }>;
};

type Part = { done: number; upto: number };

async function review(params: {
  codingSessionId: string;
  signal: AbortSignal;
}): Promise<void> {
  // The session's transcript: `<session id>.jsonl`.
  const row = await CodingSessionModel.findForMining(params.codingSessionId);
  if (!row) return;
  const before = row.minerState;
  // A session the Miner found private is never reviewed again.
  if (before?.skipped) return;

  const file = await gunzipAsync(row.gzip);
  const sessionJson = readClaudeCodeSession(row.sessionId, file);
  const session = JSON.parse(sessionJson) as CoreSession;
  const reviewed = before?.reviewedPrompts ?? 0;
  const parts = (JSON.parse(minerParts(sessionJson)) as Part[])
    .filter((part) => part.upto > reviewed)
    .map((part) => ({ done: Math.max(part.done, reviewed), upto: part.upto }));
  if (parts.length === 0) return;

  const ask = await resolveModel(row.organizationId);
  let record = before?.record ? JSON.stringify(before.record) : undefined;
  for (const part of parts) {
    const prompt = minerPrompt(sessionJson, JSON.stringify(part), record);
    const outcome = await answer({
      ask,
      prompt,
      record,
      signal: params.signal,
    });
    if ("skip" in outcome) {
      await save(row.id, {
        minerVersion: pipelineVersion(),
        reviewedPrompts: session.prompts,
        record: null,
        skipped: String(outcome.skip),
      });
      return;
    }
    record = JSON.stringify(outcome.record);
  }

  const done = JSON.parse(record ?? "{}") as Partial<CoreRecord>;
  await DreamerRecordModel.upsertMany({
    organizationId: row.organizationId,
    userId: row.userId,
    records: [
      {
        sessionId: row.sessionId,
        repo: row.repo,
        project: row.project,
        day: (session.end ?? "").slice(0, 10),
        title: titleOf(session),
        promptsReviewed: session.prompts,
        minerVersion: pipelineVersion(),
        tasks: (done.tasks ?? []).map(toTask),
        problems: (done.problems ?? []).map(toProblem),
      },
    ],
  });
  await save(row.id, {
    minerVersion: pipelineVersion(),
    reviewedPrompts: session.prompts,
    record: done,
    skipped: null,
  });
}

/** The Miner's answer to one part; an answer with no JSON is asked once more. */
async function answer(params: {
  ask: Ask;
  prompt: string;
  record: string | undefined;
  signal: AbortSignal;
}): Promise<{ record: unknown } | { skip: unknown }> {
  let failure: unknown;
  for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
    const text = await params.ask({
      prompt: params.prompt,
      signal: params.signal,
    });
    try {
      return JSON.parse(parseMinerAnswer(text, params.record));
    } catch (error) {
      failure = error;
    }
  }
  throw new Error("The model's answer held no JSON object", {
    cause: failure,
  });
}

async function save(id: string, minerState: CodingSessionMinerState) {
  await CodingSessionModel.saveMinerState({ id, minerState });
}

function titleOf(session: CoreSession): string {
  if (session.title) return session.title;
  const first = session.events.find(({ role }) => role === "user");
  return [...(first?.text ?? "")].slice(0, TITLE_CHARS).join("");
}

function toTask(task: CoreRecord["tasks"][number]): DreamerTask {
  return {
    id: task.id,
    did: task.did,
    skill: task.skill || null,
    steps: task.steps,
  };
}

function toProblem(problem: CoreRecord["problems"][number]): DreamerProblem {
  return {
    id: problem.id,
    what: problem.what,
    quote: problem.quote || null,
    skill: problem.skill || null,
    needed: problem.needed || null,
  };
}

/**
 * A model call with the organization's default LLM key and model, as the
 * dreamer job makes them (`resolveModel` in services/dreamer-job.ts).
 */
async function resolveModel(organizationId: string): Promise<Ask> {
  const organization = await OrganizationModel.getById(organizationId);
  const keyId = organization?.defaultLlmApiKeyId;
  const modelId = organization?.defaultModelId;
  if (!keyId || !modelId) throw new Error(NO_MODEL);
  const resolved = await resolveApiKeyFromChatApiKey(keyId);
  const model = (
    await LlmProviderApiKeyModelLinkModel.getModelsForApiKey(keyId)
  ).find(({ id }) => id === modelId);
  if (!resolved || !model) throw new Error(NO_MODEL);
  const llm = createDirectLLMModel({
    provider: resolved.provider,
    apiKey: resolved.apiKey ?? undefined,
    modelName: model.modelId,
    baseUrl: resolved.baseUrl,
    chatApiKeyId: keyId,
  });
  const maxOutputTokens = defaultMaxOutputTokens(
    resolved.provider,
    await resolveModelOutputBudget({
      provider: resolved.provider,
      modelName: model.modelId,
      chatApiKeyId: keyId,
    }),
  );
  const system = systemPrompt();
  return async ({ prompt, signal }) => {
    const result = await generateText({
      model: llm,
      system,
      prompt,
      maxOutputTokens,
      abortSignal: AbortSignal.any([
        signal,
        AbortSignal.timeout(CALL_TIMEOUT_MS),
      ]),
    });
    return result.text;
  };
}

const NO_MODEL =
  "The dreamer needs the organization's default LLM API key and default model to review uploaded sessions.";
