import {
  BUILT_IN_AGENT_IDS,
  geminiMinimalThinkingConfig,
} from "@archestra/shared";
import {
  APICallError,
  generateText,
  jsonSchema,
  NoObjectGeneratedError,
  NoOutputGeneratedError,
  Output,
  type SystemModelMessage,
} from "ai";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import { LRUCacheManager } from "@/cache-manager";
import { isAnthropicNativeEndpoint } from "@/clients/anthropic-endpoint";
import {
  createLLMModel,
  isApiKeyRequired,
  type LLMModel,
} from "@/clients/llm-client";
import logger from "@/logging";
import AgentModel from "@/models/agent";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import LlmProviderApiKeyModel from "@/models/llm-provider-api-key";
import LlmProviderApiKeyModelLinkModel from "@/models/llm-provider-api-key-model";
import MemberModel from "@/models/member";
import OpenAppaSessionModel from "@/models/openappa-session";
import OrganizationModel from "@/models/organization";
import { observeOpenappaAnnotatorOutcome } from "@/observability/metrics/openappa";
import { applyPromptCacheBreakpoints } from "@/routes/chat/normalization/apply-prompt-cache";
import {
  generateTaggedText,
  TRUNCATION_RETRY_FACTOR,
} from "@/utils/generate-tagged-text";
import {
  defaultMaxOutputTokens,
  resolveAgentLlmOrDefault,
  resolveModelOutputBudget,
} from "@/utils/llm-resolution";
import { clientSessionId } from "./actor";
import type { AnnotationFailureCause } from "./annotator-status";
import type { OpenappaEncryptedChat } from "./encrypted-chat";
import type { OpenappaReplayOwner } from "./replay-owner";
import { callerUserId } from "./service";

/** The trajectory a consult is made for, absent for one made off a session. */
type ConsultAttribution = {
  root: string;
  trajectory: string;
  call_id?: string;
};

/** The prompt the runtime's `builtin = "archestra"` annotator renders. */
type ArchestraAnnotationRequest = {
  /** Which component asks; an authority is served as an annotation is. */
  kind: "annotation" | "sanitizer" | "authority";
  system: string;
  input: string;
  schema: Record<string, unknown>;
  attribution?: ConsultAttribution;
};

/** Whose session the consult's model call is filed under. */
type CallOwner =
  | { kind: "encrypted-chat"; chat: OpenappaEncryptedChat }
  | {
      kind: "session";
      organizationId: string;
      sessionId: string;
      userId: string | undefined;
    }
  | { kind: "replay"; organizationId: string; userId: string | undefined }
  | { kind: "unattributed" };

type ArchestraAnnotationOutcome =
  | { kind: "answered"; answer: Record<string, unknown> }
  | { kind: "unconfigured"; reason: string }
  | { kind: "throttled" }
  | { kind: "failed"; cause: AnnotationFailureCause; reason: string };

/**
 * Answers the runtime's `builtin = "archestra"` annotator with the model
 * Guardrails settings pick for annotators, else the organization's default. The runtime owns the prompt and checks the
 * answer against the annotator's mandate; this side only picks the model and
 * returns its structured answer. The call goes through the LLM proxy as the
 * built-in OpenAPPA configuration agent, so limits, logs and cost apply.
 *
 * A sanitizer's consult carries the raw result the policy withheld and is
 * answered with the whole rewritten result, so it runs on the full model with
 * its whole output budget, and its log row keeps no content.
 */
class OpenAppaArchestraAnnotator {
  async annotate(params: {
    request: ArchestraAnnotationRequest;
    encryptedChat: OpenappaEncryptedChat | null;
    replay: OpenappaReplayOwner | null;
    /** Aborts the model work once the runtime stops waiting for the answer. */
    abortSignal: AbortSignal;
  }): Promise<ArchestraAnnotationOutcome> {
    const outcome = await this.evaluate(params);
    observeOpenappaAnnotatorOutcome({
      kind: params.request.kind,
      outcome: outcome.kind === "failed" ? outcome.cause : outcome.kind,
    });
    return outcome;
  }

  private async evaluate(params: {
    request: ArchestraAnnotationRequest;
    encryptedChat: OpenappaEncryptedChat | null;
    replay: OpenappaReplayOwner | null;
    abortSignal: AbortSignal;
  }): Promise<ArchestraAnnotationOutcome> {
    const { request, encryptedChat, replay, abortSignal } = params;
    const sanitizer = request.kind === "sanitizer";
    if (!encryptedChat && request.kind === "annotation") {
      logUnmappedHostClientTool(request.input);
    }
    const owner: CallOwner = encryptedChat
      ? { kind: "encrypted-chat", chat: encryptedChat }
      : replay
        ? {
            kind: "replay",
            organizationId: replay.organizationId,
            userId: replay.userId ?? undefined,
          }
        : await sessionOwner(request.attribution);
    const organization = await ownerOrganization(owner);
    if (!organization)
      return { kind: "unconfigured", reason: "No organization exists yet." };
    const agent = await AgentModel.getBuiltInAgent(
      BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG,
      organization.id,
    );
    if (!agent)
      return {
        kind: "unconfigured",
        reason: "The OpenAPPA configuration agent is not provisioned.",
      };
    // The model or pool Guardrails settings pick for annotators, else the fast
    // tier of the key the organization default resolves to (a default pool
    // answers with its own members), else that default; never a
    // model someone pinned on the configuration agent. A sanitizer rewrites the
    // whole result, so it skips the fast tier.
    const { annotatorModelId, annotatorLlmApiKeyId, annotatorModelPoolId } =
      await GuardrailsDeploymentModel.get();
    // Resolved for the person the session runs for: a per-user credential (a
    // personal subscription set as the organization default) is released only
    // to its owner, so a lookup with no user finds no key at all.
    const resolved = await resolveAgentLlmOrDefault({
      agent: {
        modelId: annotatorModelId,
        llmApiKeyId: annotatorLlmApiKeyId,
        modelPoolId: annotatorModelPoolId,
      },
      organizationId: organization.id,
      userId: ownerIdentity(owner).userId,
    });
    // A pool answers with its own members' models.
    const selection =
      annotatorModelId || sanitizer || resolved.modelPoolId
        ? resolved
        : await withFastModel(resolved);
    if (isApiKeyRequired(selection.provider, selection.apiKey))
      return {
        kind: "unconfigured",
        reason: "No LLM provider API key is configured for this organization.",
      };

    const model = createLLMModel({
      provider: selection.provider,
      apiKey: selection.apiKey,
      agentId: agent.id,
      modelName: selection.modelName,
      source: sanitizer ? "guardrail:sanitizer" : "guardrail:annotator",
      internalCall: true,
      ...ownerIdentity(owner),
      baseUrl: selection.baseUrl,
      chatApiKeyId: selection.chatApiKeyId,
      modelPoolId: selection.modelPoolId,
    });
    const budget = defaultMaxOutputTokens(
      selection.provider,
      await resolveModelOutputBudget({
        provider: selection.provider,
        modelName: selection.modelName,
        chatApiKeyId: selection.chatApiKeyId,
      }),
    );
    // The schema stays in the prompt under structured output too: some
    // providers' JSON mode carries no schema. The prompt is identical across
    // consults of one annotator, so a breakpoint after it turns every later
    // consult's prompt, structured or tagged, into a cache read.
    const [system] = applyPromptCacheBreakpoints({
      provider: selection.provider,
      model: selection.modelName,
      messages: [
        {
          role: "system",
          content: `${request.system}\n\nThe annotation is one JSON object that matches this JSON schema:\n${JSON.stringify(request.schema)}`,
        },
      ],
      anthropicNativeEndpoint: isAnthropicNativeEndpoint({
        provider: selection.provider,
        model: selection.modelName,
        baseUrl: selection.baseUrl,
      }),
    }) as SystemModelMessage[];
    // A fraction of the budget, so the tagged truncation retry's extra room
    // still fits under the model's real output cap. Both forms reserve the
    // same, so the format is all that tells one request from the other. A
    // sanitizer's answer restates the whole result, so it gets all of it.
    const maxOutputTokens =
      budget === undefined || sanitizer
        ? budget
        : Math.floor(budget / TRUNCATION_RETRY_FACTOR);
    // These Kimi Code families always reason. Keep short classifications at
    // their supported low effort rather than the high/max default, which can
    // consume the runtime's entire consult deadline before returning JSON.
    // The older kimi-for-coding-highspeed model has no adjustable effort.
    // Gemini's Flash and Pro models reason by default too. A label needs
    // none of it, and thinking tokens count against the output budget, so
    // each is asked for the least it accepts; Flash-Lite, which does not
    // reason unless asked, is sent nothing.
    const geminiThinking =
      selection.provider === "gemini"
        ? geminiMinimalThinkingConfig(selection.modelName)
        : null;
    const providerOptions: AnnotationCall["providerOptions"] =
      selection.provider === "kimi-code" &&
      /^(?:k3(?:[.-]|$)|kimi-for-coding$)/.test(selection.modelName)
        ? { "kimi-code": { reasoningEffort: "low" } }
        : geminiThinking
          ? { google: { thinkingConfig: geminiThinking } }
          : undefined;
    const call = {
      model,
      system,
      request,
      maxOutputTokens,
      maxOutputCeiling: budget,
      abortSignal,
      providerOptions,
    };
    const formatKey = JSON.stringify([
      selection.provider,
      selection.modelName,
      selection.baseUrl,
      request.schema,
    ]);
    const startedAt = Date.now();
    try {
      const structured = await structuredAnswer({ ...call, formatKey });
      const resolvedOutcome =
        structured.kind === "answered" || structured.kind === "content_filtered"
          ? structured
          : await taggedAnswer(call);
      if (resolvedOutcome.kind === "content_filtered") {
        const key = selection.chatApiKeyId
          ? await LlmProviderApiKeyModel.findById(selection.chatApiKeyId)
          : null;
        const modelCall = `${selection.provider}/${selection.modelName}${
          key ? ` with key "${key.name}" (${key.id})` : ""
        }`;
        const reason = !encryptedChat
          ? `The model call failed: ${modelCall} refused the prompt (${resolvedOutcome.detail})`
          : `The model call failed: ${modelCall}.`;
        logger.warn(
          {
            provider: selection.provider,
            model: selection.modelName,
            chatApiKeyId: selection.chatApiKeyId,
            chatApiKeyName: key?.name,
            refusal: encryptedChat ? undefined : resolvedOutcome.detail,
          },
          "OpenAPPA archestra annotator prompt refused by content filter",
        );
        return { kind: "failed", cause: "content_filtered", reason };
      }
      if (resolvedOutcome.kind === "unparsed")
        return {
          kind: "failed",
          cause: "unparsable_answer",
          reason: "The model did not answer a JSON object.",
        };
      const { answer } = resolvedOutcome;
      // The same request was answered without the format, so the format is
      // what failed. Truncation only needed tagged headroom, not a format strike.
      switch (structured.kind) {
        case "refused":
          formatStrikes.set(formatKey, STRIKES_TO_SKIP_FORMAT);
          logger.info(
            { provider: selection.provider, model: selection.modelName },
            "OpenAPPA archestra annotator: the model refused structured output; using tagged answers",
          );
          break;
        case "unparsed":
          formatStrikes.set(formatKey, (formatStrikes.get(formatKey) ?? 0) + 1);
          break;
        case "answered":
        case "truncated":
        case "skipped":
          break;
      }
      return { kind: "answered", answer };
    } catch (error) {
      if (abortSignal.aborted) {
        logger.warn(
          {
            provider: selection.provider,
            model: selection.modelName,
            elapsedMs: Date.now() - startedAt,
          },
          "OpenAPPA archestra annotator: the runtime stopped waiting for the model call",
        );
        return {
          kind: "failed",
          cause: "aborted",
          reason: "The runtime stopped waiting for the annotation.",
        };
      }
      const apiError = APICallError.isInstance(error) ? error : null;
      const status = apiError?.statusCode;
      // 429 is the provider's rate limit; 402 is Archestra's token-cost limit.
      if (status === 429 || status === 402) return { kind: "throttled" };
      const key = selection.chatApiKeyId
        ? await LlmProviderApiKeyModel.findById(selection.chatApiKeyId)
        : null;
      const call = `${selection.provider}/${selection.modelName}${
        key ? ` with key "${key.name}" (${key.id})` : ""
      }`;
      const upstreamErrorText = apiError
        ? upstreamMessage(apiError)
        : undefined;
      const reason =
        !encryptedChat && apiError && status !== undefined
          ? `The model call failed: ${call} was rejected upstream with ${status}: ${upstreamErrorText}`
          : `The model call failed: ${call}.`;
      logger.warn(
        {
          err: encryptedChat ? undefined : error,
          provider: selection.provider,
          model: selection.modelName,
          chatApiKeyId: selection.chatApiKeyId,
          chatApiKeyName: key?.name,
          statusCode: status,
        },
        "OpenAPPA archestra annotator call failed",
      );
      return {
        kind: "failed",
        cause: upstreamCause(status, upstreamErrorText),
        reason,
      };
    }
  }
}

export const openappaArchestraAnnotator = new OpenAppaArchestraAnnotator();

// === Internal ===

/**
 * The session row the runtime's attribution names, with its user when that
 * user still belongs to the session's organization; a service account has no
 * users row to name. No matching row leaves the call unattributed, as a
 * consult made off a session is.
 */
async function sessionOwner(
  attribution: ConsultAttribution | undefined,
): Promise<CallOwner> {
  if (!attribution) return { kind: "unattributed" };
  const session = await OpenAppaSessionModel.findByTrajectory(attribution);
  if (!session) return { kind: "unattributed" };
  const caller = callerUserId(session.callerId);
  const member =
    caller && !isServiceAccountUserId(caller)
      ? await MemberModel.getByUserId(caller, session.organizationId)
      : undefined;
  return {
    kind: "session",
    organizationId: session.organizationId,
    sessionId: clientSessionId(session.sessionId),
    userId: member?.userId,
  };
}

/**
 * The selection on its key's fast-tier model: an annotation is a short,
 * latency-bound classification the policy waits on. Only a stored key row has
 * a synced catalog to pick from, so any other credential keeps its model.
 */
async function withFastModel(
  selection: Awaited<ReturnType<typeof resolveAgentLlmOrDefault>>,
) {
  if (!selection.chatApiKeyId) return selection;
  const fast = await LlmProviderApiKeyModelLinkModel.getFastModel({
    apiKeyId: selection.chatApiKeyId,
    provider: selection.provider,
  });
  return fast ? { ...selection, modelName: fast.modelId } : selection;
}

function ownerOrganization(owner: CallOwner) {
  switch (owner.kind) {
    case "encrypted-chat":
      return OrganizationModel.getById(owner.chat.organizationId);
    case "session":
    case "replay":
      return OrganizationModel.getById(owner.organizationId);
    case "unattributed":
      return OrganizationModel.getFirst();
  }
}

function ownerIdentity(owner: CallOwner) {
  switch (owner.kind) {
    case "encrypted-chat":
      return {
        sessionId: owner.chat.audit.conversationId,
        userId: owner.chat.userId,
        encryptedChatKey: owner.chat.audit.dek,
      };
    case "session":
      return { sessionId: owner.sessionId, userId: owner.userId };
    case "replay":
      return { userId: owner.userId };
    case "unattributed":
      return {};
  }
}

type AnnotationCall = {
  model: LLMModel;
  system: SystemModelMessage;
  request: ArchestraAnnotationRequest;
  maxOutputTokens: number | undefined;
  /** The model's real output cap, which a truncation retry never exceeds. */
  maxOutputCeiling: number | undefined;
  abortSignal: AbortSignal;
  providerOptions: Parameters<typeof generateText>[0]["providerOptions"];
};

/**
 * Strikes against the structured-output format per model endpoint and schema,
 * each counted when the tagged answer then went through: a rejected request
 * is enough at once, an answer outside the schema counts one, and a structured
 * answer clears them. At the limit later consults go straight to the tagged
 * answer instead of paying for a failed call each time; entries expire, so a
 * provider that gains support is tried again.
 */
const formatStrikes = new LRUCacheManager<number>({
  maxSize: 256,
  defaultTtl: 60 * 60 * 1000,
});
const STRIKES_TO_SKIP_FORMAT = 2;

/**
 * The AI SDK would resend a 429, a 5xx or a timeout the LLM proxy relays,
 * after an inference that may already be billed. The proxy itself resends a
 * call whose provider connection failed before any answer, and stops once
 * this call is aborted.
 */
const MODEL_CALL_RETRIES = 0;

/**
 * The answer under the provider's structured-output format, which carries the
 * schema beside the prompt. `content_filtered`: the model refused the prompt
 * itself (for example HTTP 200 with Anthropic `stop_reason: "refusal"`), which
 * repeats on any retry. `truncated`: the response hit `maxOutputTokens`, so the
 * tagged path retries with `maxOutputCeiling` headroom without blaming the
 * format. `refused`: the provider rejected the schema request. `unparsed`: this
 * answer fell outside the schema. `skipped`: the format has failed here too
 * often lately. Authentication, rate and cost limits propagate unchanged.
 */
async function structuredAnswer(
  call: AnnotationCall & { formatKey: string },
): Promise<
  | { kind: "answered"; answer: Record<string, unknown> }
  | { kind: "content_filtered"; detail: string }
  | { kind: "truncated" }
  | { kind: "refused" }
  | { kind: "unparsed" }
  | { kind: "skipped" }
> {
  if ((formatStrikes.get(call.formatKey) ?? 0) >= STRIKES_TO_SKIP_FORMAT)
    return { kind: "skipped" };
  try {
    const result = await generateText({
      model: call.model,
      system: call.system,
      prompt: call.request.input,
      output: Output.object({ schema: jsonSchema(call.request.schema) }),
      maxOutputTokens: call.maxOutputTokens,
      abortSignal: call.abortSignal,
      maxRetries: MODEL_CALL_RETRIES,
      providerOptions: call.providerOptions,
    });
    if (result.finishReason === "content-filter") {
      return {
        kind: "content_filtered",
        detail: contentFilterDetail(result),
      };
    }
    if (result.finishReason === "length") {
      return { kind: "truncated" };
    }
    const output = readStructuredOutput(result);
    if (!isPlainObject(output)) return { kind: "unparsed" };
    formatStrikes.delete(call.formatKey);
    return { kind: "answered", answer: output };
  } catch (error) {
    if (
      NoObjectGeneratedError.isInstance(error) ||
      NoOutputGeneratedError.isInstance(error)
    )
      return { kind: "unparsed" };
    if (!APICallError.isInstance(error)) throw error;
    switch (error.statusCode) {
      case 400:
      case 422:
        return { kind: "refused" };
      default:
        throw error;
    }
  }
}

async function taggedAnswer(
  call: AnnotationCall,
): Promise<
  | { kind: "answered"; answer: Record<string, unknown> }
  | { kind: "content_filtered"; detail: string }
  | { kind: "unparsed" }
> {
  let filteredDetail: string | null = null;
  const text = await generateTaggedText({
    model: call.model,
    tag: "annotation",
    system: call.system,
    prompt: call.request.input,
    maxOutputTokens: call.maxOutputTokens,
    maxOutputCeiling: call.maxOutputCeiling,
    abortSignal: call.abortSignal,
    maxRetries: MODEL_CALL_RETRIES,
    providerOptions: call.providerOptions,
    onContentFilter: (result) => {
      filteredDetail = contentFilterDetail(result);
    },
  });
  if (filteredDetail !== null) {
    return { kind: "content_filtered", detail: filteredDetail };
  }
  const parsed = text === null ? null : parseObject(text);
  return parsed === null
    ? { kind: "unparsed" }
    : { kind: "answered", answer: parsed };
}

function readStructuredOutput(result: { readonly output: unknown }): unknown {
  try {
    return result.output;
  } catch (error) {
    if (
      NoOutputGeneratedError.isInstance(error) ||
      NoObjectGeneratedError.isInstance(error)
    )
      return null;
    throw error;
  }
}

function contentFilterDetail(result: {
  finishReason: string;
  rawFinishReason?: string;
  providerMetadata?: unknown;
}): string {
  const anthropic = isPlainObject(result.providerMetadata)
    ? result.providerMetadata.anthropic
    : undefined;
  const stopDetails = isPlainObject(anthropic)
    ? anthropic.stopDetails
    : undefined;
  if (isPlainObject(stopDetails)) {
    const category =
      typeof stopDetails.category === "string" &&
      stopDetails.category.length > 0
        ? stopDetails.category
        : undefined;
    const explanation =
      typeof stopDetails.explanation === "string" &&
      stopDetails.explanation.trim().length > 0
        ? stopDetails.explanation.trim()
        : undefined;
    if (category && explanation) return `${category}: ${explanation}`;
    if (explanation) return explanation;
    if (category) return `refusal (${category})`;
  }
  return result.rawFinishReason && result.rawFinishReason.length > 0
    ? result.rawFinishReason
    : result.finishReason;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * What the upstream said, from the `error.message` every provider body and
 * Archestra's own error envelope carry, else the status text.
 */
function upstreamMessage(error: APICallError): string {
  const body = error.responseBody;
  if (body) {
    try {
      const parsed: unknown = JSON.parse(body);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        "error" in parsed &&
        typeof parsed.error === "object" &&
        parsed.error !== null &&
        "message" in parsed.error &&
        typeof parsed.error.message === "string"
      )
        return parsed.error.message;
    } catch {
      // Not JSON: fall through to the SDK's own message.
    }
  }
  return error.message;
}

function upstreamCause(
  status: number | undefined,
  message?: string,
): AnnotationFailureCause {
  // No status means the upstream was never reached.
  if (status === undefined) return "upstream_failed";
  switch (status) {
    case 408:
      return "upstream_timed_out";
    // Too Early: the upstream asks for the same request again later.
    case 425:
      return "upstream_failed";
    case 413:
    case 414:
    case 422:
      return "upstream_input_rejected";
    case 400:
      // Many providers (e.g. Gemini invalid API keys, unsupported params/models)
      // answer configuration errors with HTTP 400. Classify 400 as an input-size
      // rejection only when the provider message explicitly indicates one.
      return message && INPUT_SIZE_REJECTION.test(message)
        ? "upstream_input_rejected"
        : "upstream_auth_or_model_rejected";
    default:
      return status >= 500
        ? "upstream_failed"
        : "upstream_auth_or_model_rejected";
  }
}

const INPUT_SIZE_REJECTION =
  /context.{0,24}(?:length|window|limit)|(?:input|prompt|message|request|payload).{0,24}(?:too long|too large|limit|exceed)|too many tokens|maximum context|max(?:imum)?\s+(?:input\s+)?tokens|token limit/i;

const KNOWN_ANNOTATED_HOST_TOOLS = new Set([
  "host/archestra/Bash",
  "host/archestra/bash",
  "host/archestra/exec_command",
  "host/archestra/shell",
  "host/archestra/Shell",
  "host/archestra/background_process",
  "host/archestra/PowerShell",
  "host/archestra/Monitor",
  "host/archestra/WebFetch",
  "host/archestra/webfetch",
  "host/archestra/web_fetch",
  "host/archestra/FetchURL",
  "host/archestra/mcp__workspace__bash",
  "host/archestra/mcp__workspace__web_fetch",
]);

function logUnmappedHostClientTool(input: string): void {
  const parsed = parseObject(input);
  const tool = typeof parsed?.tool === "string" ? parsed.tool : null;
  if (
    tool &&
    tool.startsWith("host/archestra/") &&
    !KNOWN_ANNOTATED_HOST_TOOLS.has(tool)
  ) {
    logger.info(
      { tool },
      "OpenAPPA archestra annotator evaluated an unmapped host client tool",
    );
  }
}

function parseObject(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return isPlainObject(value) ? value : null;
  } catch {
    return null;
  }
}
