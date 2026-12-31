import { z } from "zod";
import type { ThinkingEffort } from "./thinking-effort";

/** Claude Code's stable alias follows the current Opus release. */
export const DEFAULT_CLAUDE_CODE_MODEL = "opus";

/**
 * Supported LLM providers
 */
export const SupportedProvidersSchema = z.enum([
  "openai",
  "gemini",
  "anthropic",
  "bedrock",
  "cohere",
  "cerebras",
  "mistral",
  "perplexity",
  "groq",
  "xai",
  "openrouter",
  "vllm",
  "ollama",
  "ollama-native",
  "zhipuai",
  "deepseek",
  "minimax",
  "kimi",
  "kimi-code",
  "azure",
  "github-copilot",
  "microsoft-365-copilot",
  "archestra",
  "voyage",
  "jev",
]);

export const SupportedProvidersDiscriminatorSchema = z.enum([
  "openai:chatCompletions",
  "openai:responses",
  "openai:embeddings",
  "gemini:generateContent",
  "gemini:embeddings",
  "anthropic:messages",
  "bedrock:converse",
  // Bedrock InvokeModel with an Anthropic model: the wire format is the
  // Anthropic Messages API (what the Anthropic SDK's Bedrock client and
  // Claude Code send), transported over Bedrock.
  "bedrock:invoke",
  "bedrock:embeddings",
  "cohere:chat",
  "cohere:embeddings",
  "cerebras:chatCompletions",
  "mistral:chatCompletions",
  "perplexity:chatCompletions",
  // Perplexity's Agent API, the provider's second transport: a Responses-shaped
  // surface serving the vendor-prefixed models and the only Perplexity endpoint
  // that accepts tools. See PERPLEXITY_AGENT_MODELS.
  "perplexity:responses",
  "groq:chatCompletions",
  "xai:chatCompletions",
  // Official managed native Grok sessions speak Responses. API-key and virtual
  // paths stay on chat completions.
  "xai:responses",
  "openrouter:chatCompletions",
  "vllm:chatCompletions",
  "ollama:chatCompletions",
  "ollama-native:chat",
  "zhipuai:chatCompletions",
  "deepseek:chatCompletions",
  "minimax:chatCompletions",
  "kimi:chatCompletions",
  "kimi-code:chatCompletions",
  "azure:chatCompletions",
  "azure:responses",
  "azure:images",
  "azure:decisions",
  "azure:rerank",
  "azure:parse",
  "azure:audio",
  "openai:audio",
  "openai:images",
  "openai:passthrough",
  "anthropic:passthrough",
  "gemini:passthrough",
  // One row per item of a provider batch, written when the batch is settled.
  "openai:batch",
  "anthropic:batch",
  "gemini:batch",
  "azure:batch",
  "bedrock:batch",
  "openai:realtime",
  "azure:realtime",
  "github-copilot:chatCompletions",
  "github-copilot:responses",
  "github-copilot:messages",
  "microsoft-365-copilot:chatCompletions",
  "archestra:chatCompletions",
  "voyage:embeddings",
  "jev:decisions",
]);

export const SupportedProviders = Object.values(SupportedProvidersSchema.enum);

/**
 * Providers whose direct-call transport is verified to forward
 * `application/pdf` file parts to the vendor API — the transports knowledge
 * OCR can run on. Membership is about the TRANSPORT, not the model:
 * `ollama-native`'s converter silently drops non-image file parts, so a
 * "vision" model there would transcribe nothing while appearing configured.
 * The OpenAI-compatible transports (azure, openrouter, vllm) serialize PDF
 * file parts faithfully; whether the endpoint's model accepts them is
 * endpoint-dependent and surfaces per document.
 */
export const OCR_PDF_INPUT_PROVIDERS: readonly SupportedProvider[] = [
  "anthropic",
  "openai",
  "gemini",
  "bedrock",
  "azure",
  "openrouter",
  "vllm",
];
export type SupportedProvider = z.infer<typeof SupportedProvidersSchema>;

/**
 * Providers whose credentials can be model pool members. Personal credentials
 * remain restricted to their owner when a request selects pool members. Cohere
 * and Microsoft 365 Copilot have no translator for pooled request formats.
 */
export const MODEL_POOL_PROVIDERS = [
  "github-copilot",
  "anthropic",
  "bedrock",
  "openai",
  "azure",
  "cerebras",
  "deepseek",
  "gemini",
  "groq",
  "kimi",
  "kimi-code",
  "minimax",
  "mistral",
  "ollama",
  "openrouter",
  "perplexity",
  "vllm",
  "xai",
  "zhipuai",
] as const satisfies readonly SupportedProvider[];
export type ModelPoolProvider = (typeof MODEL_POOL_PROVIDERS)[number];

export function isModelPoolProvider(
  provider: SupportedProvider,
): provider is ModelPoolProvider {
  return (MODEL_POOL_PROVIDERS as readonly string[]).includes(provider);
}

/**
 * Whether a Bedrock model id names a Claude model, which Bedrock also serves
 * in Anthropic's own Messages format. Covers plain ids, cross-region profiles
 * (`us.anthropic.claude-…`) and their ARNs; an application inference profile
 * ARN does not say which model it wraps.
 */
export function isClaudeOnBedrock(modelId: string): boolean {
  return /(?:^|[./])anthropic\.claude-/.test(modelId.trim());
}

/**
 * Whether a GitHub Copilot model id names a Claude model, which Copilot also
 * serves in Anthropic's own Messages format (`/v1/messages`). Copilot spells
 * them as bare ids (`claude-sonnet-4.5`).
 */
export function isClaudeOnGithubCopilot(modelId: string): boolean {
  return /^claude-/i.test(modelId.trim());
}

/**
 * The wire formats a single provider can serve one model catalog over, spelled
 * as the provider spells them. Only GitHub Copilot publishes this per model
 * today (`supported_endpoints` on its `/models` entries), and it is the only
 * discriminator available there: its Codex and GPT-5.x models accept only
 * `/responses` while the rest accept only `/chat/completions`, and both
 * families use bare ids like `gpt-5.5` and `gpt-4o`, so — unlike Perplexity,
 * where a vendor prefix marks the Agent API — nothing about the id says which
 * surface a model belongs to. Persisted per model so the surface survives to
 * request time.
 */
export const ProviderEndpointSchema = z.enum([
  "/chat/completions",
  "/responses",
]);
export type SupportedProviderEndpoint = z.infer<typeof ProviderEndpointSchema>;

/**
 * The `reasoning_effort` values a client can send on the OpenAI wire, from the
 * shallowest to the deepest. Which of them a model accepts differs per model
 * and per provider (GitHub Copilot answers an unlisted level with a 400), so
 * the model catalogue reports the accepted subset per model.
 */
export const ReasoningEffortLevelSchema = z.enum([
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
export type ReasoningEffortLevel = z.infer<typeof ReasoningEffortLevelSchema>;

/**
 * The known levels among `values`, deduplicated and in
 * {@link ReasoningEffortLevelSchema} order. A provider's own spelling is kept
 * only when it is one of ours: an unknown level is something no client of
 * this catalogue can send.
 */
export function toReasoningEffortLevels(
  values: readonly unknown[],
): ReasoningEffortLevel[] {
  const present = new Set(values);
  return ReasoningEffortLevelSchema.options.filter((level) =>
    present.has(level),
  );
}

/**
 * True for providers that serve one model catalog over more than one wire
 * format, where the model id alone does not say which. Gates the per-model
 * surface lookup on the chat hot path so single-surface providers — every
 * other one — pay nothing for it.
 *
 * Perplexity is deliberately absent: it also serves two surfaces, but its
 * catalogs are disjoint by construction and `requiresPerplexityAgentApi`
 * reads the answer straight off the id, with no row to fetch.
 */
export function providerHasMultipleSurfaces(
  provider: SupportedProvider,
): boolean {
  return provider === "github-copilot";
}

/**
 * True when a model must be invoked through the Responses API — i.e. the
 * provider published its supported endpoints and `/chat/completions` was not
 * among them. Absent or empty data answers `false` so a model whose surface is
 * unknown keeps the chat-completions default rather than being routed to a
 * surface it may not serve.
 */
export function requiresResponsesApi(
  supportedEndpoints: readonly string[] | null | undefined,
): boolean {
  if (!supportedEndpoints || supportedEndpoints.length === 0) {
    return false;
  }
  return (
    supportedEndpoints.includes("/responses") &&
    !supportedEndpoints.includes("/chat/completions")
  );
}

/**
 * Type guard to check if a value is a valid SupportedProvider
 */
export function isSupportedProvider(
  value: unknown,
): value is SupportedProvider {
  return SupportedProvidersSchema.safeParse(value).success;
}

export type SupportedProviderDiscriminator = z.infer<
  typeof SupportedProvidersDiscriminatorSchema
>;

export const providerDisplayNames: Record<SupportedProvider, string> = {
  openai: "OpenAI",
  anthropic: "Anthropic",
  bedrock: "AWS Bedrock",
  gemini: "Gemini",
  cohere: "Cohere",
  cerebras: "Cerebras",
  mistral: "Mistral AI",
  perplexity: "Perplexity AI",
  groq: "Groq",
  xai: "xAI",
  openrouter: "OpenRouter",
  // Named for the generic path rather than the one engine: the `vllm` adapter
  // only speaks the OpenAI `/v1/chat/completions` shape, so every server
  // implementing it — llama.cpp, LM Studio, SGLang, TGI, LocalAI — runs
  // through this entry. Under the old "vLLM" label none of those operators had
  // a reason to open it. vLLM stays reachable through `providerSearchAliases`
  // and the picker's own subtext.
  vllm: "OpenAI-compatible",
  ollama: "Ollama (OpenAI-compatible)",
  "ollama-native": "Ollama (Native)",
  zhipuai: "Zhipu AI",
  deepseek: "DeepSeek",
  minimax: "MiniMax",
  kimi: "Moonshot (Kimi)",
  "kimi-code": "Kimi Code",
  azure: "Azure AI Foundry",
  "github-copilot": "GitHub Copilot",
  "microsoft-365-copilot": "Microsoft 365 Copilot",
  // white-label-ok: names the `archestra` upstream LLM provider a deployment connects to, not this deployment's own brand
  archestra: "Archestra",
  voyage: "Voyage AI",
  jev: "Jev",
};

/**
 * Extra terms a provider picker's search matches, beyond the entry's own
 * label. Nothing here renders — aliases only widen search.
 *
 * The `vllm` entry is the platform's generic OpenAI-compatible path: it holds
 * a base URL and talks `/v1/chat/completions`, so every self-hosted inference
 * server speaking that shape runs through it. Without aliases each of those is
 * reachable only by someone who already knows to look under "vLLM", which is
 * the discovery problem — an operator searches for the server they actually
 * run.
 *
 * Deliberately independent of the white-label display override: relabelling
 * the entry does not stop it serving llama.cpp, so the aliases survive a
 * rename.
 */
const providerSearchAliases: Partial<
  Record<SupportedProvider, readonly string[]>
> = {
  vllm: [
    "vLLM",
    "OpenAI compatible",
    "llama.cpp",
    "llamacpp",
    "LM Studio",
    "SGLang",
    "TGI",
    "text-generation-inference",
    "LocalAI",
    "self-hosted",
  ],
};

/**
 * The alias terms for a provider as one searchable string, ready to append to
 * a picker item's `searchText`. Empty for providers that need no aliases.
 */
export function providerSearchTerms(provider: SupportedProvider): string {
  return (providerSearchAliases[provider] ?? []).join(" ");
}

/**
 * Providers that serve embeddings only — they publish no chat/completion API at
 * all, so they exist in this enum purely to be selectable as a knowledge-base
 * embedding provider.
 *
 * `SupportedProvider` is otherwise a list of *chat* providers, and a good deal
 * of the platform (the model router, the connection page's proxy instructions,
 * tokenizers, cost limits) reasonably assumes every member can hold a
 * conversation. Rather than let those surfaces advertise a provider that would
 * 404 on every chat request, they filter on this set. The chat/embedding split
 * at the *model* level is separate and already handled by
 * `embeddingDimensions` — this set is the *provider*-level half of it.
 */
const EMBEDDING_ONLY_PROVIDER_LIST = [
  "voyage",
] as const satisfies ReadonlyArray<SupportedProvider>;

export const EMBEDDING_ONLY_PROVIDERS = new Set<SupportedProvider>(
  EMBEDDING_ONLY_PROVIDER_LIST,
);

export type EmbeddingOnlyProvider =
  (typeof EMBEDDING_ONLY_PROVIDER_LIST)[number];

/**
 * Providers that serve classification decisions only: a model answers typed
 * questions (choice, yes/no, score) about a piece of state, with probabilities,
 * instead of holding a conversation. Jev is TypeSafe's tool-call classifier;
 * OpenRouter serves the same wire format at `/api/alpha/decisions`, so a Jev key
 * pointed at that endpoint works unchanged. The LLM proxy forwards decisions
 * requests (`/v1/jev`), and no chat or embedding surface offers these providers.
 */
const DECISIONS_ONLY_PROVIDER_LIST = [
  "jev",
] as const satisfies ReadonlyArray<SupportedProvider>;

const DECISIONS_ONLY_PROVIDERS = new Set<SupportedProvider>(
  DECISIONS_ONLY_PROVIDER_LIST,
);

type DecisionsOnlyProvider = (typeof DECISIONS_ONLY_PROVIDER_LIST)[number];

/**
 * The providers that can actually hold a conversation — `SupportedProvider`
 * minus the embeddings-only and decisions-only ones. Chat-shaped exhaustive
 * maps key off this so adding a *chat* provider still breaks them (the point of
 * those maps), while a non-chat provider is not forced to invent a chat
 * implementation it does not have.
 */
export type ChatProvider = Exclude<
  SupportedProvider,
  EmbeddingOnlyProvider | DecisionsOnlyProvider
>;

/**
 * True when the provider publishes a chat/completion API. Chat-only surfaces
 * gate on this so a non-chat provider is never offered for a conversation, a
 * chat proxy endpoint, or a model-router mapping.
 */
export function providerSupportsChat(
  provider: SupportedProvider,
): provider is ChatProvider {
  return (
    !EMBEDDING_ONLY_PROVIDERS.has(provider) &&
    !DECISIONS_ONLY_PROVIDERS.has(provider)
  );
}

/**
 * Providers where an API key can be omitted when creating a provider key.
 * Self-hosted providers are always optional. Azure is optional only when
 * Microsoft Entra ID authentication is enabled in the backend environment, and
 * Gemini only when it runs on Vertex AI.
 */
const PROVIDERS_WITH_OPTIONAL_API_KEY = new Set<SupportedProvider>([
  "ollama",
  "ollama-native",
  "vllm",
]);

/**
 * Providers without a published per-token rate: the operator runs the server
 * (vLLM, self-hosted Ollama), or the vendor bills a flat subscription metered on
 * compute time (Ollama's cloud). vLLM rates remain unknown until configured.
 *
 * Listed explicitly rather than derived from the self-hosted-provider set it
 * currently matches, so that adding a keyless provider that does bill per token
 * cannot silently make its traffic free.
 */
export const PROVIDERS_BILLING_NO_TOKEN_RATE = new Set<SupportedProvider>([
  "ollama",
  "ollama-native",
  "vllm",
]);

/**
 * Providers that have no usable default endpoint, so an env-seeded key without an
 * explicit base URL is unusable: vLLM has no default at all (the OpenAI-compatible
 * SDK would silently fall back to api.openai.com), and Azure has no resource URL.
 * Bedrock is intentionally excluded — at runtime it infers a region (us-east-1
 * fallback) so chat works key-only/IAM even without a base URL (only its model-list
 * sync needs one). Gemini is excluded — its SDK supplies its own default.
 */
export const PROVIDERS_REQUIRING_BASE_URL = new Set<SupportedProvider>([
  "azure",
  "vllm",
  // Archestra-as-provider points at another Archestra instance's OpenAI-compatible
  // proxy endpoint (e.g. https://other/v1/proxy/openai/<agentId>); there is no
  // default, so a key without a base URL would silently route to api.openai.com.
  "archestra",
]);

/**
 * Providers where a provider key IS a server, not just a credential: each key
 * carries its own base URL and only the models that server happens to host, so
 * two keys of the same provider can serve disjoint catalogs.
 *
 * This is the normal shape for self-hosted inference — `vllm serve` runs one
 * model per process, so an operator hosting several models runs several servers
 * — and it is what makes request-time endpoint selection model-dependent:
 * sending a model to a sibling server that does not host it is a guaranteed
 * upstream 404, so resolution prefers whichever key's endpoint actually serves
 * the requested model (see `LlmProviderApiKeyModel.findKeyServingModel`).
 *
 * Deliberately NOT every provider: for a credential-style provider (OpenAI,
 * Anthropic, …) every key reaches the same catalog, so switching keys would
 * only change which account is billed — never whether the call can succeed.
 */
const PROVIDERS_WITH_ENDPOINT_LOCAL_MODELS = new Set<SupportedProvider>([
  "vllm",
  "ollama",
  "ollama-native",
  // An Azure key names one AI Foundry resource, and a deployment exists only
  // within the resource it was created in.
  "azure",
  // Points at one other Archestra instance's proxy, which exposes that
  // instance's models.
  "archestra",
]);

export function providerHasEndpointLocalModels(
  provider: SupportedProvider,
): boolean {
  return PROVIDERS_WITH_ENDPOINT_LOCAL_MODELS.has(provider);
}

/**
 * Providers whose credential is an individual user's token rather than a shared
 * service key (GitHub Copilot: a per-user GitHub OAuth token tied to that
 * account's Copilot seat; Microsoft 365 Copilot: a per-user Entra ID refresh token
 * tied to that account's Microsoft 365 Copilot license — the Graph Chat API
 * only supports delegated auth). Sharing one token across users is a ToS gray
 * area and breaks per-user attribution, so for these providers:
 * - keys are personal-scope only (no team/org scope, no virtual-key sharing);
 * - request-time resolution uses ONLY the acting user's personal key — never an
 *   agent's attached key, a conversation key, a team/org key, or the shared env
 *   fallback;
 * - a missing personal key surfaces a "link your account" prompt, not a fallback.
 */
export const PROVIDERS_REQUIRING_PER_USER_CREDENTIAL =
  new Set<SupportedProvider>(["github-copilot", "microsoft-365-copilot"]);

export function providerRequiresPerUserCredential(
  provider: SupportedProvider,
): boolean {
  return PROVIDERS_REQUIRING_PER_USER_CREDENTIAL.has(provider);
}

export function isProviderApiKeyOptional(params: {
  provider: SupportedProvider;
  azureEntraIdEnabled?: boolean;
  anthropicKeylessAuthEnabled?: boolean;
  /** @deprecated Pass anthropicKeylessAuthEnabled instead. */
  anthropicWifEnabled?: boolean;
  /** Gemini runs on Vertex AI, which signs in with Google Cloud credentials. */
  geminiVertexAiEnabled?: boolean;
}): boolean {
  return (
    PROVIDERS_WITH_OPTIONAL_API_KEY.has(params.provider) ||
    (params.provider === "azure" && params.azureEntraIdEnabled === true) ||
    (params.provider === "gemini" && params.geminiVertexAiEnabled === true) ||
    (params.provider === "anthropic" &&
      (params.anthropicKeylessAuthEnabled === true ||
        params.anthropicWifEnabled === true))
  );
}

/**
 * Self-hosted providers whose endpoint typically points at a localhost / in-cluster
 * URL — the only ones the Docker-localhost connection hint applies to. This is the
 * *unconditional* optional-key set (Ollama, vLLM): cloud keyless providers (Azure
 * Entra ID, Anthropic WIF) are optional only via runtime flags, so they are excluded
 * automatically without a per-provider denylist.
 */
export function isSelfHostedProvider(provider: SupportedProvider): boolean {
  return PROVIDERS_WITH_OPTIONAL_API_KEY.has(provider);
}

/**
 * Total parameter count at or below which a model is surfaced as "small". 8B is
 * where the open-weight families that ship a tool-calling chat template start
 * (Llama 3.1 8B, Qwen3 8B), so it is the boundary below which a model is likely
 * to have been trained for chat rather than for tool use.
 *
 * A statement about SIZE, not quality, and the copy must stay that way:
 * parameter count is a poor predictor of agentic skill — Llama 3.3 70B scores
 * as low as a 12B model on published agentic benchmarks, so a threshold on size
 * can only ever say "small", never "weak".
 *
 * The bound is inclusive, but it sits just under the counts real 8B builds
 * report — Llama 3 8B reports 8_030_261_248 — so the nominal-8B tier falls
 * outside it and only genuinely smaller models are marked. That ~30M gap is
 * deliberate, not an off-by-one: closing it flips every 8B model to badged.
 *
 * Keep this at or below ~20B. Above that it starts catching mixture-of-experts
 * models (gpt-oss:20b, qwen3:30b-a3b), whose total parameter count describes
 * neither their compute per token nor their capability — at which point MoE
 * handling becomes load-bearing and this constant is no longer sufficient.
 */
export const SMALL_MODEL_MAX_PARAMETERS = 8_000_000_000;

/**
 * True when a model's reported size is small enough to warn about. Requires a
 * known count: null means the serving backend reported no size, and no claim is
 * made. Only Ollama reports one today, so this is null everywhere else.
 */
export function isSmallModel(parameterCount: number | null): boolean {
  return (
    parameterCount !== null && parameterCount <= SMALL_MODEL_MAX_PARAMETERS
  );
}

/**
 * Providers reachable through the OpenAI-compatible Model Router — either
 * because they already speak the OpenAI wire, or because the router translates
 * for them. Single source of truth: the router builds its own lookup from this
 * list, and the connection UI hides the router option for anything absent, so a
 * provider cannot appear to support the router while 404ing on it.
 *
 * `ollama-native` is deliberately absent: it speaks Ollama's `/api/chat` wire,
 * which the router has no translation for.
 */
export const MODEL_ROUTER_SUPPORTED_PROVIDERS = [
  // OpenAI-wire
  "openai",
  "azure",
  "cerebras",
  "deepseek",
  "groq",
  "kimi",
  "kimi-code",
  "minimax",
  "mistral",
  "ollama",
  "openrouter",
  "perplexity",
  "vllm",
  "xai",
  "zhipuai",
  // OpenAI-wire on chat completions, plus a native Responses surface that the
  // router hands Responses-only models to directly (see
  // `providerHasMultipleSurfaces`). Its credential is per-user, so it is
  // routable only through the owner's own personal virtual key.
  "github-copilot",
  // Translated by the router
  "anthropic",
  "bedrock",
  "cohere",
  "gemini",
] as const satisfies ReadonlyArray<SupportedProvider>;

export function isModelRouterSupportedProvider(
  provider: SupportedProvider,
): boolean {
  return (MODEL_ROUTER_SUPPORTED_PROVIDERS as readonly string[]).includes(
    provider,
  );
}

/**
 * Router providers served over Chat Completions only. Their thinking models
 * return `reasoning_content` that must be sent back on every tool-call turn,
 * and the router's Responses translation keeps neither the reasoning in the
 * output nor the field on the replayed assistant message, so a tool loop
 * breaks on its second turn. The router refuses them on `/responses`, and the
 * runtime compatibility checks below refuse them for Responses images, so the
 * picker, the launch preflight and the router agree.
 */
export const CHAT_COMPLETIONS_ONLY_ROUTER_PROVIDERS = [
  "kimi",
  "kimi-code",
] as const satisfies ReadonlyArray<SupportedProvider>;

export function isChatCompletionsOnlyRouterProvider(
  provider: SupportedProvider,
): boolean {
  return (CHAT_COMPLETIONS_ONLY_ROUTER_PROVIDERS as readonly string[]).includes(
    provider,
  );
}

/** Whether a runtime command invokes the maintained Claude Code runtime or wrapper. */
export function isClaudeCodeRuntimeCommand(command?: string | null): boolean {
  return (
    command === "archestra-claude-code" ||
    command === "archestra-claude-code-runtime"
  );
}

export type ClaudeSubscriptionRuntime = {
  command?: readonly string[] | null;
  claudeCode?: { authentication: "provider" | "subscription" } | null;
};

/**
 * An agent's runtime with the Claude account its runs read. An agent saved
 * before people could choose its account stores no `accountLock`. On any
 * image but the maintained Claude Code runtime, such an agent always ran on
 * its provider connection, whatever Claude account it stored: it still does,
 * and what it stores stays as it is, until someone saves its accounts.
 */
export function withClaudeAccountItRuns<
  Runtime extends ClaudeSubscriptionRuntime,
>(params: {
  runtime: Runtime;
  /** The agent was saved before people could choose its account. */
  savedBeforeChoosing: boolean;
}): Runtime {
  const { runtime } = params;
  if (
    !params.savedBeforeChoosing ||
    isClaudeCodeRuntimeCommand(runtime.command?.[0]) ||
    runtime.claudeCode?.authentication !== "subscription"
  ) {
    return runtime;
  }
  return {
    ...runtime,
    claudeCode: { ...runtime.claudeCode, authentication: "provider" },
  };
}

/**
 * The Claude account a new agent starts on, from the settings of the runtime
 * it is created on. A kind the runtime's account rule names is the account.
 * Without a rule, the maintained Claude Code runtime starts new agents on the
 * account its settings store. A custom image ran every agent on its provider
 * connection whatever Claude account its settings stored, so there a stored
 * subscription starts nobody on one.
 */
export function startingClaudeAuthentication(params: {
  runtime: ClaudeSubscriptionRuntime;
  /** The account kind the runtime's rule names, if it names one. */
  ruleKind: "subscription" | "key" | null | undefined;
}): "provider" | "subscription" | undefined {
  if (params.ruleKind) {
    return params.ruleKind === "subscription" ? "subscription" : "provider";
  }
  const authentication = params.runtime.claudeCode?.authentication;
  return authentication === "subscription" &&
    !isClaudeCodeRuntimeCommand(params.runtime.command?.[0])
    ? "provider"
    : authentication;
}

/** Whether a runtime command invokes the maintained Codex runtime or wrapper. */
export function isCodexRuntimeCommand(command?: string | null): boolean {
  return command === "archestra-codex" || command === "archestra-codex-runtime";
}

/** Whether a runtime command invokes the maintained Grok Build runtime or wrapper. */
export function isGrokRuntimeCommand(command?: string | null): boolean {
  return command === "archestra-grok" || command === "archestra-grok-runtime";
}

/** Whether a runtime command invokes the maintained Kimi Code runtime or wrapper. */
export function isKimiRuntimeCommand(command?: string | null): boolean {
  return command === "archestra-kimi" || command === "archestra-kimi-runtime";
}

/** Whether a runtime command invokes the maintained GitHub Copilot CLI runtime or wrapper. */
export function isCopilotRuntimeCommand(command?: string | null): boolean {
  return (
    command === "archestra-copilot" || command === "archestra-copilot-runtime"
  );
}

/** Protocols supported by the maintained runtime entrypoint, or all for custom images. */
export function getAgentRuntimeAllowedProtocols(
  runtimeCommand?: readonly string[] | null,
): readonly ("openai_responses" | "openai_chat" | "anthropic")[] {
  const command = runtimeCommand?.[0];
  if (isClaudeCodeRuntimeCommand(command)) {
    return ["anthropic"];
  }
  if (isCodexRuntimeCommand(command)) {
    return ["openai_responses", "openai_chat"];
  }
  // These runtimes and wrappers use Chat Completions on a custom model endpoint.
  if (
    isGrokRuntimeCommand(command) ||
    isKimiRuntimeCommand(command) ||
    isCopilotRuntimeCommand(command)
  ) {
    return ["openai_chat"];
  }
  return ["openai_responses", "openai_chat", "anthropic"];
}

/**
 * Determines whether a provider can be served by an Agent Runtime image's
 * inference protocol. Model-specific restrictions intentionally live below so
 * credential pickers can filter providers without inventing an empty model id.
 */
export function getAgentRuntimeProviderCompatibility(params: {
  inferenceProtocol: "openai_responses" | "openai_chat" | "anthropic";
  /** The runtime entrypoint; maintained vendor runtimes constrain providers. */
  runtimeCommand?: readonly string[] | null;
  provider: SupportedProvider;
}): { compatible: true } | { compatible: false; message: string } {
  const runtimeCommand = params.runtimeCommand?.[0];
  if (isClaudeCodeRuntimeCommand(runtimeCommand)) {
    if (
      !getAgentRuntimeAllowedProtocols(params.runtimeCommand).includes(
        params.inferenceProtocol,
      )
    ) {
      return {
        compatible: false,
        message:
          "The maintained Claude Code runtime requires the Anthropic API inference protocol.",
      };
    }
    if (params.provider === "anthropic" || params.provider === "bedrock") {
      return { compatible: true };
    }
    return {
      compatible: false,
      message: `The maintained Claude Code runtime requires an Anthropic model or a Claude model on AWS Bedrock, but the Agent's selected model uses ${providerDisplayNames[params.provider]}.`,
    };
  }
  if (isCodexRuntimeCommand(runtimeCommand) && params.provider !== "openai") {
    return {
      compatible: false,
      message: `The maintained Codex runtime requires an OpenAI model, but the Agent's selected model uses ${providerDisplayNames[params.provider]}.`,
    };
  }
  if (isKimiRuntimeCommand(runtimeCommand) && params.provider !== "kimi-code") {
    return {
      compatible: false,
      message: `The maintained Kimi Code runtime requires a Kimi Code model, but the Agent's selected model uses ${providerDisplayNames[params.provider]}.`,
    };
  }
  if (
    params.inferenceProtocol === "anthropic" &&
    params.provider !== "anthropic"
  ) {
    return {
      compatible: false,
      message: `This Agent Runtime image expects the Anthropic API, but the Agent's selected model uses ${providerDisplayNames[params.provider]}. Choose an Anthropic model or use an OpenAI-compatible Agent Runtime image.`,
    };
  }
  if (
    params.inferenceProtocol !== "anthropic" &&
    !isModelRouterSupportedProvider(params.provider)
  ) {
    return {
      compatible: false,
      message: `${providerDisplayNames[params.provider]} models are not available through the OpenAI-compatible model router used by this Agent Runtime image.`,
    };
  }
  if (
    params.inferenceProtocol === "openai_responses" &&
    isChatCompletionsOnlyRouterProvider(params.provider)
  ) {
    return {
      compatible: false,
      message: `${providerDisplayNames[params.provider]} models are available through the model router's Chat Completions endpoint only. Choose an Agent Runtime image that uses OpenAI Chat Completions.`,
    };
  }
  return { compatible: true };
}

/**
 * Determines whether the model can be served by an Agent Runtime image's
 * inference protocol. Keep this beside the model-router contract so the UI and
 * runtime preflight apply the same compatibility rules.
 */
export function getAgentRuntimeModelCompatibility(params: {
  inferenceProtocol: "openai_responses" | "openai_chat" | "anthropic";
  /** The runtime entrypoint; maintained vendor runtimes constrain providers. */
  runtimeCommand?: readonly string[] | null;
  provider: SupportedProvider;
  modelId?: string | null;
  supportedEndpoints?: readonly string[] | null;
}): { compatible: true } | { compatible: false; message: string } {
  const providerCompatibility = getAgentRuntimeProviderCompatibility(params);
  if (!providerCompatibility.compatible) return providerCompatibility;

  if (
    isClaudeCodeRuntimeCommand(params.runtimeCommand?.[0]) &&
    params.provider === "bedrock" &&
    params.modelId &&
    !isClaudeOnBedrock(params.modelId)
  ) {
    return {
      compatible: false,
      message:
        "The Claude Code runtime requires a Claude model when using AWS Bedrock.",
    };
  }
  if (
    params.inferenceProtocol === "openai_chat" &&
    (requiresResponsesApi(params.supportedEndpoints) ||
      (params.provider === "openai" &&
        requiresOpenAiResponsesApi(params.modelId ?? "")))
  ) {
    return {
      compatible: false,
      message: `This Agent Runtime image uses Chat Completions, but model "${params.modelId}" requires the Responses API. Choose a Chat Completions model or an image that uses OpenAI Responses.`,
    };
  }
  return { compatible: true };
}

/**
 * Whether a model nobody set, the organization's default, fully fits an
 * Agent Runtime: an agent runs it without anyone choosing it only then. A
 * maintained runtime built for one provider family fits that family's
 * models alone, served natively by its protocol; a provider-neutral harness
 * (OpenCode, Hermes, OpenClaw, the Copilot CLI on a custom endpoint, a
 * custom image) fits whatever it can run. A model someone set or chose is
 * held to `getAgentRuntimeModelCompatibility` only.
 */
export function getAgentRuntimeDefaultModelFit(
  params: Parameters<typeof getAgentRuntimeModelCompatibility>[0],
): { compatible: true } | { compatible: false; message: string } {
  const compatibility = getAgentRuntimeModelCompatibility(params);
  if (!compatibility.compatible) return compatibility;
  const native = nativeRuntimeProviders(params.runtimeCommand?.[0]);
  if (native && !native.providers.includes(params.provider)) {
    return {
      compatible: false,
      message: `The maintained ${native.runtime} runtime runs the organization's default model only when it is ${native.family}, but the default uses ${providerDisplayNames[params.provider]}.`,
    };
  }
  return { compatible: true };
}

/**
 * The provider family a maintained runtime is built for, or null for a
 * provider-neutral one. The Copilot CLI runs any model on the custom
 * OpenAI-compatible endpoint it is given, so it has none.
 */
function nativeRuntimeProviders(command?: string | null): {
  runtime: string;
  family: string;
  providers: readonly SupportedProvider[];
} | null {
  if (isClaudeCodeRuntimeCommand(command)) {
    return {
      runtime: "Claude Code",
      family: "an Anthropic model or a Claude model on AWS Bedrock",
      providers: ["anthropic", "bedrock"],
    };
  }
  if (isCodexRuntimeCommand(command)) {
    return {
      runtime: "Codex",
      family: "an OpenAI model",
      providers: ["openai"],
    };
  }
  if (isGrokRuntimeCommand(command)) {
    return {
      runtime: "Grok Build",
      family: "an xAI model",
      providers: ["xai"],
    };
  }
  if (isKimiRuntimeCommand(command)) {
    return {
      runtime: "Kimi Code",
      family: "a Kimi Code model",
      providers: ["kimi-code"],
    };
  }
  return null;
}

export function getProvidersWithOptionalApiKey(params?: {
  azureEntraIdEnabled?: boolean;
  anthropicKeylessAuthEnabled?: boolean;
  /** @deprecated Pass anthropicKeylessAuthEnabled instead. */
  anthropicWifEnabled?: boolean;
  geminiVertexAiEnabled?: boolean;
}): SupportedProvider[] {
  const providers = [...PROVIDERS_WITH_OPTIONAL_API_KEY];
  if (params?.azureEntraIdEnabled === true) {
    providers.push("azure");
  }
  if (params?.geminiVertexAiEnabled === true) {
    providers.push("gemini");
  }
  if (
    params?.anthropicKeylessAuthEnabled === true ||
    params?.anthropicWifEnabled === true
  ) {
    providers.push("anthropic");
  }
  return providers;
}

/**
 * Perplexity model definitions — single source of truth.
 * Perplexity has no /models endpoint, so models are maintained here.
 * @see https://ai-sdk.dev/providers/ai-sdk-providers/perplexity#model-capabilities
 */
export const PERPLEXITY_MODELS = [
  { id: "sonar-pro", displayName: "Sonar Pro" },
  { id: "sonar", displayName: "Sonar" },
  { id: "sonar-reasoning-pro", displayName: "Sonar Reasoning Pro" },
  { id: "sonar-deep-research", displayName: "Sonar Deep Research" },
] as const;

/**
 * Perplexity models whose chain of thought is retrievable over the
 * chat-completions API.
 *
 * Perplexity only emits reasoning when the request opts into the `concise`
 * stream mode; the default `full` mode suppresses it entirely. The proxy sends
 * that opt-in for these models only, so the plain Sonar models keep the
 * default wire format.
 *
 * sonar-deep-research is deliberately absent: under `concise` it streams an
 * empty reasoning stage (a bare `chat.reasoning.done`, no steps) — its
 * research trace is not exposed on this API in any mode — so opting it in
 * yields no reasoning while changing its wire format for nothing.
 */
export const PERPLEXITY_REASONING_MODELS = ["sonar-reasoning-pro"] as const;

export function isPerplexityReasoningModel(model: string): boolean {
  return (PERPLEXITY_REASONING_MODELS as readonly string[]).includes(model);
}

/**
 * Perplexity Agent API model definitions — single source of truth.
 *
 * The `perplexity` provider's second surface, taking the same `pplx-` keys as
 * the `sonar*` chat-completions models above: it speaks a Responses-shaped
 * `input`/`output` wire format at `/v1/responses` and is the only Perplexity
 * endpoint that accepts `tools`. Its catalog is vendor-prefixed
 * (`perplexity/…`, `anthropic/…`, …) while the chat-completions catalog is the
 * bare `sonar*` family, and that slash is what routes a model to this
 * transport — see requiresPerplexityAgentApi. Like Sonar, it publishes no
 * usable /models endpoint, so the catalog is maintained here.
 *
 * Presets (`fast`, `low`, `medium`, `high`, `xhigh`) are deliberately absent.
 * They are a separate request field rather than a model id — each one bundles a
 * model with built-in web-search and fetch steps that bill per invocation — so
 * surfacing them as pseudo-models would misreport both the model in use and the
 * cost. They belong with built-in tool support, which this transport does not
 * carry.
 *
 * The list is the subset of the documented catalog that the live endpoint
 * actually serves (verified 2026-07-30): the documented `perplexity/sonar` and
 * every `openai/*` id (gpt-5.6-sol/-terra/-luna, gpt-5.4-mini) answer a bare
 * `invalid request` however they are asked — with or without tools or
 * reasoning options — so cataloguing them would only mint models that error
 * on every turn.
 *
 * @see https://docs.perplexity.ai/docs/agent-api/models
 */
export const PERPLEXITY_AGENT_MODELS = [
  { id: "perplexity/glm-5.2", displayName: "GLM 5.2" },
  { id: "perplexity/kimi-k3", displayName: "Kimi K3" },
  { id: "perplexity/kimi-k2.7-code", displayName: "Kimi K2.7 Code" },
  { id: "anthropic/claude-opus-5", displayName: "Claude Opus 5" },
  { id: "anthropic/claude-sonnet-5", displayName: "Claude Sonnet 5" },
  { id: "anthropic/claude-haiku-4-5", displayName: "Claude Haiku 4.5" },
  { id: "google/gemini-3.1-pro-preview", displayName: "Gemini 3.1 Pro" },
  { id: "google/gemini-3.6-flash", displayName: "Gemini 3.6 Flash" },
  { id: "xai/grok-4.5", displayName: "Grok 4.5" },
] as const;

/**
 * MiniMax model definitions — single source of truth.
 * MiniMax does not provide a /v1/models endpoint, so models are maintained here.
 * @see https://platform.minimax.io/docs/guides/models-intro
 */
export const MINIMAX_MODELS = [
  { id: "MiniMax-M3", displayName: "MiniMax-M3" },
  { id: "MiniMax-M3-highspeed", displayName: "MiniMax-M3-highspeed" },
  { id: "MiniMax-M2.7", displayName: "MiniMax-M2.7" },
  { id: "MiniMax-M2.7-highspeed", displayName: "MiniMax-M2.7-highspeed" },
  { id: "MiniMax-M2.5", displayName: "MiniMax-M2.5" },
  { id: "MiniMax-M2.5-highspeed", displayName: "MiniMax-M2.5-highspeed" },
] as const;

/**
 * The single pseudo-model exposed by the Microsoft 365 Copilot provider. The Graph
 * Chat API has no model selection — requests always run against the user's
 * Microsoft 365 Copilot — so the provider serves exactly this static model.
 */
export const MICROSOFT_365_COPILOT_MODELS = [
  { id: "microsoft-365-copilot", displayName: "Microsoft 365 Copilot" },
] as const;

/**
 * AWS regions that serve the Bedrock runtime, for the key form's region picker.
 * AWS adds regions faster than this list can track, so it is a convenience
 * shortlist rather than an authoritative set — a region missing here is still
 * reachable by typing its runtime endpoint into the form's custom-endpoint
 * field, which is what `bedrockRegionFromBaseUrl` reads back.
 */
export const BEDROCK_REGIONS = [
  { id: "us-east-1", label: "US East (N. Virginia)" },
  { id: "us-east-2", label: "US East (Ohio)" },
  { id: "us-west-2", label: "US West (Oregon)" },
  { id: "ca-central-1", label: "Canada (Central)" },
  { id: "sa-east-1", label: "South America (São Paulo)" },
  { id: "eu-west-1", label: "Europe (Ireland)" },
  { id: "eu-west-2", label: "Europe (London)" },
  { id: "eu-west-3", label: "Europe (Paris)" },
  { id: "eu-central-1", label: "Europe (Frankfurt)" },
  { id: "eu-north-1", label: "Europe (Stockholm)" },
  { id: "eu-south-1", label: "Europe (Milan)" },
  { id: "ap-south-1", label: "Asia Pacific (Mumbai)" },
  { id: "ap-northeast-1", label: "Asia Pacific (Tokyo)" },
  { id: "ap-northeast-2", label: "Asia Pacific (Seoul)" },
  { id: "ap-northeast-3", label: "Asia Pacific (Osaka)" },
  { id: "ap-southeast-1", label: "Asia Pacific (Singapore)" },
  { id: "ap-southeast-2", label: "Asia Pacific (Sydney)" },
] as const;

/**
 * The region Bedrock falls back to when none can be determined. Mirrors the
 * backend's `getBedrockRegion` default so the form shows the region a key would
 * actually run against rather than an empty control.
 */
export const DEFAULT_BEDROCK_REGION = "us-east-1";

/** The Bedrock runtime (data-plane) endpoint for a region. */
export function bedrockRuntimeBaseUrl(region: string): string {
  return `https://bedrock-runtime.${region}.amazonaws.com`;
}

/**
 * Recover the AWS region from a Bedrock runtime endpoint. This is the single
 * definition of that parse — the backend resolves a key's region with it at
 * request time, and the key form uses it to show the region back when editing.
 *
 * Deliberately anchored on the `bedrock-runtime.` host label, so it also reads
 * VPC/PrivateLink endpoints that embed it. Returns null when no region can be
 * read, which is what makes an unparseable custom endpoint visible in the UI
 * instead of silently resolving to the default region.
 */
export function bedrockRegionFromBaseUrl(
  baseUrl: string | null | undefined,
): string | null {
  return baseUrl?.match(/bedrock-runtime\.([a-z0-9-]+)\./)?.[1] ?? null;
}

/**
 * Default provider base URLs.
 * Used as placeholder hints in the UI and as fallback values when no per-key base URL is configured.
 */
export const DEFAULT_PROVIDER_BASE_URLS: Record<SupportedProvider, string> = {
  // Embeddings-only: both the text (`/embeddings`) and multimodal
  // (`/multimodalembeddings`) endpoints hang off this root.
  voyage: "https://api.voyageai.com/v1",
  openai: "https://api.openai.com/v1",
  anthropic: "https://api.anthropic.com",
  gemini: "https://generativelanguage.googleapis.com",
  bedrock: "",
  cohere: "https://api.cohere.ai",
  cerebras: "https://api.cerebras.ai/v1",
  mistral: "https://api.mistral.ai/v1",
  // Sonar's chat-completions paths are rooted at the bare host; the Agent API
  // transport derives its `/v1`-suffixed base from this same value — see
  // perplexityAgentApiBaseUrl.
  perplexity: "https://api.perplexity.ai",
  groq: "https://api.groq.com/openai/v1",
  xai: "https://api.x.ai/v1",
  openrouter: "https://openrouter.ai/api/v1",
  vllm: "",
  ollama: "http://localhost:11434/v1",
  "ollama-native": "http://localhost:11434",
  zhipuai: "https://api.z.ai/api/paas/v4",
  deepseek: "https://api.deepseek.com",
  minimax: "https://api.minimax.io/v1",
  kimi: "https://api.moonshot.ai/v1",
  "kimi-code": "https://api.kimi.ai/coding/v1",
  azure: "https://<resource>.openai.azure.com/openai",
  "github-copilot": "https://api.githubcopilot.com",
  "microsoft-365-copilot": "https://graph.microsoft.com/beta",
  // No default: the upstream is another Archestra instance's proxy endpoint,
  // supplied per key (e.g. https://your-archestra/v1/proxy/openai/<agentId>).
  archestra: "",
  // The full decisions endpoint, not a root: TypeSafe and OpenRouter
  // (https://openrouter.ai/api/alpha/decisions) serve the format at different
  // paths, so a key stores the whole URL and the proxy posts to it as is.
  jev: "https://api.typesafe.ai/v1/systemone",
};

/**
 * OpenRouter's built-in "Auto Router" — routes each request to a model OpenRouter
 * picks dynamically, billed at that model's rate. Not free.
 */
export const OPENROUTER_AUTO_MODEL_ID = "openrouter/auto";

/**
 * OpenRouter's built-in "Free Models Router" — routes each request to a free
 * model OpenRouter picks, filtering for the features the request needs. Always
 * zero-cost; used as the auto-default for fresh OpenRouter organizations.
 */
export const OPENROUTER_FREE_MODEL_ID = "openrouter/free";

/**
 * Prefix of OpenRouter "latest" alias ids (e.g. `~anthropic/claude-sonnet-latest`)
 * that always redirect to the newest model in a family.
 */
export const OPENROUTER_LATEST_ALIAS_PREFIX = "~";

/**
 * Model tier a forked subagent runs on. `normal` is the parent's own model;
 * `smart` and `fast` stay on the parent's key and resolve to the agent's trio,
 * then the organization's, then PROVIDER_MODEL_TIERS.
 */
export const SubagentModelTierSchema = z.enum(["fast", "normal", "smart"]);
export type SubagentModelTier = z.infer<typeof SubagentModelTierSchema>;

interface ProviderModelTiers {
  normal: string;
  smart?: string;
  fast?: string;
}

/**
 * Fast-tier models per provider, most- to least-preferred, matched as
 * substrings of a key's synced model ids; a `pro` variant never matches. For
 * short, latency-bound internal calls such as guardrail annotation. A provider
 * without an entry has no fast default and keeps its usual model.
 */
export const PROVIDER_FAST_MODEL_PATTERNS: Partial<
  Record<SupportedProvider, string[]>
> = {
  anthropic: ["claude-haiku-5-5"],
  bedrock: ["claude-haiku-5-5"],
  openai: ["gpt-6-luna", "gpt-5.6-luna"],
  openrouter: ["anthropic/claude-haiku-5.5", "openai/gpt-6-luna"],
  gemini: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
};

/**
 * Jev's versioned decision models. Jev publishes no model-listing endpoint, so
 * this static list is its catalog. Pinned versions, not the moving
 * `jev-latest` / `jev-preview` aliases: a stored scorer spec must keep meaning
 * the same model.
 */
export const JEV_MODEL_IDS = ["jev-1.13.0", "jev-1.16.0"] as const;
export type JevModelId = (typeof JEV_MODEL_IDS)[number];

/**
 * The default trio per provider: what runs when no agent, organization or
 * conversation picked a model. Matched as a substring of a key's model ids
 * (see findTierDefault); a key that serves none of them falls back to its first
 * model, and an unset or unmatched `smart` / `fast` runs the parent's model.
 */
export const PROVIDER_MODEL_TIERS: Record<
  SupportedProvider,
  ProviderModelTiers
> = {
  // Embeddings-only: never used to start a conversation, only as the fallback
  // embedding model when no synced "best" row exists.
  voyage: { normal: "voyage-4" },
  jev: { normal: "jev-1.13.0" },
  anthropic: {
    fast: "claude-haiku-5-5",
    normal: "claude-sonnet-5-5",
    smart: "claude-opus-5-5",
  },
  openai: { fast: "gpt-6-luna", normal: "gpt-6.1-sol", smart: "gpt-6-astra" },
  openrouter: {
    fast: "anthropic/claude-haiku-5.5",
    normal: "anthropic/claude-sonnet-5.5",
    smart: "anthropic/claude-opus-5.5",
  },
  gemini: {
    fast: "gemini-3.5-flash-lite",
    normal: "gemini-3.8-flash",
    // Gemini 4 Argon has no public API yet; switch `smart` to it once it ships.
    smart: "gemini-3.8-flash",
  },
  cohere: { normal: "command-a-plus-05-2026" },
  groq: { normal: "openai/gpt-oss-120b" },
  xai: { normal: "grok-4.3" },
  ollama: { normal: "llama3.2" },
  "ollama-native": { normal: "llama3.2" },
  vllm: { normal: "default" },
  cerebras: { normal: "zai-glm-4.7" },
  mistral: { normal: "mistral-medium-2604" },
  perplexity: { normal: "sonar-pro" },
  zhipuai: { normal: "glm-5.1" },
  deepseek: { normal: "deepseek-v4-pro" },
  bedrock: {
    fast: "claude-haiku-5-5",
    normal: "anthropic.claude-sonnet-5-5",
    smart: "claude-opus-5-5",
  },
  minimax: { normal: "MiniMax-M3" },
  kimi: { normal: "kimi-k3.1-pro" },
  "kimi-code": { normal: "k3.1-pro" },
  azure: { normal: "gpt-5.5" },
  "github-copilot": {
    // Copilot has no Haiku 5.5 yet, and older Claude is not worth defaulting to.
    fast: "gpt-6-luna",
    normal: "claude-sonnet-5.5",
    smart: "claude-opus-5.5",
  },
  "microsoft-365-copilot": { normal: MICROSOFT_365_COPILOT_MODELS[0].id },
  // Fallback only; users pick from the upstream's fetched model list.
  archestra: { normal: "gpt-4o" },
};

/** The provider's default-trio model for `tier` among `models`, if any. */
export function findTierDefault<T extends { modelId: string }>(
  models: T[],
  provider: SupportedProvider,
  tier: SubagentModelTier,
): T | undefined {
  const pattern = PROVIDER_MODEL_TIERS[provider][tier]?.toLowerCase();
  if (!pattern) return undefined;
  return [...models]
    .sort((a, b) => a.modelId.localeCompare(b.modelId))
    .find((m) => m.modelId.toLowerCase().includes(pattern));
}

/**
 * Cache token price as a multiple of the model's per-token INPUT price.
 * `read` = cache-read (cheap reuse); `write` = cache-creation (5-minute TTL)
 * surcharge; `write1h` = 1-hour TTL cache-write surcharge.
 *
 * Used as the fallback when a model has no explicit (synced or admin-set) cache
 * price: Anthropic/Bedrock bill a separate write surcharge (1.25x at 5m, 2x at
 * 1h), while OpenAI/Gemini/DeepSeek auto-cache with only a read discount and no
 * write surcharge. Providers absent from this map have no cache pricing model,
 * so cache cost/savings are not derived for them.
 */
export const CACHE_PRICE_MULTIPLIERS: Partial<
  Record<SupportedProvider, { read: number; write: number; write1h?: number }>
> = {
  anthropic: { read: 0.1, write: 1.25, write1h: 2 },
  bedrock: { read: 0.1, write: 1.25, write1h: 2 },
  openai: { read: 0.25, write: 0 },
  gemini: { read: 0.25, write: 0 },
  deepseek: { read: 0.1, write: 0 },
};

/**
 * A bracketed context-variant marker some clients append to a Claude model id,
 * such as the `[1m]` in `claude-opus-4-8[1m]`.
 */
const CLAUDE_CONTEXT_VARIANT_SUFFIX = /\[\d+[km]\]$/i;
const ONE_MILLION_TOKEN_CONTEXT = 1_000_000;

/**
 * Select Claude's explicit 1M client variant when the model's catalogued
 * architectural window supports it.
 *
 * Claude Code cannot infer subscription entitlements behind an LLM gateway,
 * so callers that know the model serves 1M tokens must name the `[1m]`
 * variant. Models with a smaller or unknown window retain their original id.
 */
export function resolveClaudeContextVariant(params: {
  modelId: string;
  contextLength: number | null;
}): string {
  if (
    !/claude/i.test(params.modelId) ||
    stripClaudeContextVariantSuffix(params.modelId) !== params.modelId ||
    params.contextLength == null ||
    params.contextLength < ONE_MILLION_TOKEN_CONTEXT
  ) {
    return params.modelId;
  }

  return `${params.modelId}[1m]`;
}

/**
 * Drop a client-side context-variant marker from a Claude model id.
 *
 * The marker is a client convention, not part of any Anthropic model id: every
 * Claude model with a 1M-token window has it by default, needs no beta header,
 * and bills at standard pricing, so the marked id names the same model at the
 * same price. Carried through to storage it becomes a second model record that
 * no catalog lists, leaving it permanently unpriced and billed at the fallback
 * estimate.
 *
 * Scoped to Claude ids, and to markers shaped like a token count, so an
 * unrecognised bracketed segment on any other provider is left alone.
 */
export function stripClaudeContextVariantSuffix(modelId: string): string {
  return /claude/i.test(modelId)
    ? modelId.replace(CLAUDE_CONTEXT_VARIANT_SUFFIX, "")
    : modelId;
}

/**
 * True for OpenAI models served only (or only fully) through the Responses API
 * (`/v1/responses`), so the chat client must route them to the Responses
 * transport instead of `/v1/chat/completions`:
 *
 * - models without a chat-completions endpoint at all, see
 *   `lacksOpenAiChatCompletions`.
 * - every gpt-5.6 and gpt-6 model (sol/terra/luna/astra and any other
 *   variant): reasoning is on by default and `/chat/completions` rejects
 *   function tools with any reasoning effort (400 api_validation_error: "use
 *   /v1/responses or set reasoning_effort to 'none'"). Disabling reasoning
 *   would degrade the model, so route both whole families to Responses,
 *   including calls without tools. "gpt-5.6" and "gpt-6" are matched up to a
 *   `-`/`.`/end boundary so tiers, point releases (`gpt-6.1-sol`) and dated
 *   snapshots are covered without matching e.g. `gpt-5.61` or `gpt-60`.
 */
export function requiresOpenAiResponsesApi(modelId: string): boolean {
  return (
    lacksOpenAiChatCompletions(modelId) ||
    /(?:^|\/)gpt-(?:5\.6|6)(?:$|[-.])/i.test(modelId)
  );
}

/**
 * True for OpenAI models that `/v1/chat/completions` does not serve at all
 * (OpenAI answers 404), so a client that sends one there can only be told to
 * use `/v1/responses`:
 *
 * - "pro" reasoning models: `/chat/completions` returns `api_not_found_error`
 *   ("not a chat model"). "pro" is matched as a hyphen/slash-delimited token,
 *   so dated snapshots (`gpt-5.5-pro-2026-01-01`) are covered.
 * - Codex models: OpenAI serves the coding-specialized `gpt-*-codex` family
 *   through Responses rather than Chat Completions. The suffix boundary also
 *   covers variants such as `-mini`, `-max`, and dated snapshots.
 *
 * gpt-5.6 and gpt-6 are not here: OpenAI answers their chat completions and
 * rejects only function tools, with its own error naming the fix.
 */
export function lacksOpenAiChatCompletions(modelId: string): boolean {
  return (
    /(?:^|[-/])pro(?:[-/]|$)/i.test(modelId) ||
    /(?:^|\/)gpt-[^/]+-codex(?:$|[-.])/i.test(modelId)
  );
}

/**
 * True when the provider has no chat-completions endpoint for the model at
 * all, so only a Responses request can reach it. A model served there only
 * without function tools (gpt-5.6, gpt-6) is not one of them.
 */
export function modelLacksChatCompletions(model: {
  provider: string;
  modelId: string;
  supportedEndpoints: readonly string[] | null | undefined;
}): boolean {
  return (
    requiresResponsesApi(model.supportedEndpoints) ||
    (model.provider === "openai" && lacksOpenAiChatCompletions(model.modelId))
  );
}

/**
 * True when a request with function tools can reach the model only on the
 * Responses API: it has no chat-completions endpoint, or (gpt-5.6, gpt-6)
 * that endpoint rejects tools. The platform's own chats and agents send
 * tools on the chat wire, so they cannot run on such a model.
 */
export function modelRequiresResponsesApi(model: {
  provider: string;
  modelId: string;
  supportedEndpoints: readonly string[] | null | undefined;
}): boolean {
  return (
    requiresResponsesApi(model.supportedEndpoints) ||
    (model.provider === "openai" && requiresOpenAiResponsesApi(model.modelId))
  );
}

/**
 * True for `perplexity` models served by the Agent API rather than
 * chat-completions. The two catalogs are disjoint by construction: the Agent
 * API's ids are vendor-prefixed (`perplexity/glm-5.2`, `anthropic/…`,
 * see PERPLEXITY_AGENT_MODELS) while the chat-completions family is the bare
 * `sonar*` ids, so the slash is the discriminator.
 */
export function requiresPerplexityAgentApi(modelId: string): boolean {
  return modelId.includes("/");
}

/**
 * The Agent API base for a `perplexity` credential: the same host as the
 * chat-completions base (the provider's one configurable URL, default or
 * per-key), with the `/v1` that roots the Agent API's paths — the SDK then
 * appends `/responses` to reach its OpenAI-compatible alias.
 */
export function perplexityAgentApiBaseUrl(chatBaseUrl?: string | null): string {
  let base = chatBaseUrl || DEFAULT_PROVIDER_BASE_URLS.perplexity;
  // Trimmed by slicing rather than a `/\/+$/` replace: the base URL is
  // operator-supplied per key, and a backtracking anchored match on it is a
  // denial-of-service vector for a string of many slashes.
  while (base.endsWith("/")) {
    base = base.slice(0, -1);
  }
  return `${base}/v1`;
}

/**
 * True for Anthropic models where thinking is on by default (Claude Opus 5,
 * Sonnet 5, Fable 5, Mythos 5, Mythos Preview): the model reasons — and bills
 * those tokens — on every request, but the API returns the thinking text only
 * when the request opts in with `thinking: {display: "summarized"}`. Matched
 * as substrings so dated snapshots (`claude-sonnet-5-20250929`) are covered.
 *
 * Models where thinking is off until requested (Opus 4.8/4.7, Sonnet 4.6 and
 * earlier) are deliberately excluded: turning thinking on there would add
 * cost, which is a product decision rather than a display fix.
 */
export function anthropicThinksByDefault(modelId: string): boolean {
  const id = modelId.toLowerCase();
  return ANTHROPIC_DEFAULT_THINKING_MODEL_MARKERS.some((marker) =>
    id.includes(marker),
  );
}

const ANTHROPIC_UNCONDITIONAL_THINKING_MODEL_MARKERS = [
  "fable-5",
  "mythos-5",
  "mythos-preview",
];

const ANTHROPIC_DEFAULT_THINKING_MODEL_MARKERS = [
  "opus-5",
  "sonnet-5",
  // Everything that thinks unconditionally also thinks by default, so a new
  // Fable/Mythos generation is added in one place rather than two.
  ...ANTHROPIC_UNCONDITIONAL_THINKING_MODEL_MARKERS,
];

/**
 * True when a chosen reasoning depth is worth offering for an Anthropic model.
 *
 * Deliberately the same set as {@link anthropicThinksByDefault}, and delegating
 * rather than listing markers again so the two cannot drift. The reasoning is
 * that `output_config.effort` only *means* reasoning depth while thinking is
 * on: Opus 4.5–4.8 and Sonnet 4.6 accept the field but keep thinking off until
 * a request asks for it, so a depth there would move token spend without
 * producing any of the reasoning the control names.
 *
 * Reaching them would mean sending `thinking: {type: "adaptive"}` alongside the
 * effort, which the display wrapper in `clients/llm-client.ts` currently treats
 * as a caller opting out of summaries — a bigger change than this control.
 *
 * Older models (Sonnet 4.5, Haiku 4.5 and earlier) reject the field outright.
 */
export function anthropicSupportsThinkingEffort(modelId: string): boolean {
  return anthropicThinksByDefault(modelId);
}

/**
 * The `output_config.effort` a chosen depth maps to, or null when the model is
 * outside {@link anthropicSupportsThinkingEffort}.
 *
 * Mapped by name. Anthropic's own default is `high` rather than `medium`, but
 * that is auto's business, not this function's: a conversation nobody has
 * touched never reaches here, so the levels can mean what they say instead of
 * being shifted to keep one of them standing in for "unchanged".
 */
export function anthropicEffortForThinkingEffort(
  modelId: string,
  effort: ThinkingEffort,
): ThinkingEffort | null {
  return anthropicSupportsThinkingEffort(modelId) ? effort : null;
}

/**
 * Maps models.dev provider IDs to Archestra provider names.
 * This is the single source of truth for all synchronization logic.
 *
 * Providers mapped to `null` are explicitly skipped during models.dev sync.
 * This includes providers that use custom authentication flows (e.g., Bedrock
 * uses SigV4, Azure uses Azure-specific auth) and are therefore managed
 * through their own dedicated sync pathways.
 */
export const MODELS_DEV_PROVIDER_MAP: Record<string, SupportedProvider | null> =
  {
    openai: "openai",
    openrouter: "openrouter",
    anthropic: "anthropic",
    google: "gemini",
    "google-vertex": "gemini",
    cohere: "cohere",
    cerebras: "cerebras",
    mistral: "mistral",
    minimax: "minimax",
    // These providers use OpenAI-compatible API in Archestra
    llama: "openai",
    deepseek: "deepseek",
    moonshotai: "kimi",
    // Kimi Code membership plans list their model ids (k3.1-pro,
    // kimi-for-coding, ...) at $0; both regions list the same ids.
    "kimi-code-plan-global": "kimi-code",
    "kimi-code-plan-cn": "kimi-code",
    groq: "groq",
    "fireworks-ai": "openai",
    togetherai: "openai",
    xai: "xai",
    // Explicitly unsupported providers (return null to skip during models.dev sync)
    // Bedrock and Azure have dedicated auth flows and are not synced via models.dev
    "amazon-bedrock": null,
    azure: null,
    // GitHub Copilot model availability depends on the user's subscription tier,
    // so models are synced from Copilot's own /models endpoint, not models.dev
    "github-copilot": null,
    // Microsoft 365 Copilot exposes a single static pseudo-model (the Graph Chat
    // API has no model selection), so there is nothing to sync from models.dev
    "microsoft-365-copilot": null,
    perplexity: null,
    nvidia: null,
  };

/**
 * models.dev providers whose model *list* cannot come from models.dev — which
 * models a credential can reach is decided by the subscription or deployment
 * behind it — but whose models.dev catalog is still the best source of
 * per-model metadata (modalities, prices, limits) for the models the
 * provider's own endpoint reports.
 *
 * Consulted only when enriching provider-fetched models during model sync;
 * never used to create model rows directly from models.dev (that stays
 * governed by MODELS_DEV_PROVIDER_MAP, where these providers map to null).
 */
export const MODELS_DEV_ENRICHMENT_PROVIDER_MAP: Record<
  string,
  SupportedProvider
> = {
  "github-copilot": "github-copilot",
  azure: "azure",
};

/**
 * Absolute ceiling for a configured Ollama `num_ctx`, sitting comfortably above
 * the largest advertised context window in circulation. This is only a guard
 * against a runaway typo; the meaningful limit is the model's own
 * `contextLength`, which the update route enforces per row — except on rows
 * whose architectural length is unknown (proxy-discovered models), where this
 * is the only ceiling.
 *
 * Shared so the models-page form can mirror the server rule rather than letting
 * an out-of-range value reach the backend and come back as a bare 400.
 */
export const MAX_CONFIGURABLE_NUM_CTX = 10_000_000;

/**
 * Absolute ceiling for an admin-set context window or max-output-token count on
 * the models page. Like {@link MAX_CONFIGURABLE_NUM_CTX} it is a runaway-typo
 * guard rather than a claim about any real model: these overrides exist because
 * a provider reported nothing, so there is no per-row limit to check them
 * against.
 *
 * Shared so the models-page form mirrors the server rule instead of letting an
 * out-of-range value reach the backend and come back as a bare 400.
 */
export const MAX_CUSTOM_MODEL_TOKEN_LIMIT = 10_000_000;

/** Ollama only ever honours a handful of stop sequences. */
export const MAX_STOP_SEQUENCES = 16;
export const MAX_STOP_SEQUENCE_LENGTH = 256;
