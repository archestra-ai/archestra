export type AzureModelKind =
  | "text"
  | "image"
  | "audio"
  | "realtime"
  | "translation"
  | "embedding";

export type AzureModelOperation =
  | "chat"
  | "responses"
  | "image-generation"
  | "image-edit"
  | "audio-speech"
  | "audio-transcription"
  | "audio-translation"
  | "realtime-turn"
  | "embedding";

export type AzureModelEvidence = {
  kind: AzureModelKind;
  underlyingModelName: string | null;
  operations: AzureModelOperation[];
  source: "deployment" | "catalog";
  /** Resolved during this resource's sync, before globally shared model rows merge. */
  inputModalities?: ModelInputModality[] | null;
  outputModalities?: ModelOutputModality[] | null;
  supportsToolCalling?: boolean | null;
};

/** Only canonical provider-reported backing names may be passed here. */
export function getAzureModelKind(underlyingModelName: string): AzureModelKind {
  const name = underlyingModelName.toLowerCase();
  if (name.startsWith("text-embedding-") || /^(?:cohere-)?embed-v/.test(name))
    return "embedding";
  if (
    name.startsWith("gpt-image-") ||
    /^dall-e-[23]$/.test(name) ||
    name.startsWith("mai-image-") ||
    name.startsWith("flux")
  )
    return "image";
  if (name.startsWith("gpt-realtime-translate")) return "translation";
  if (name.startsWith("gpt-realtime-") || name === "gpt-realtime")
    return "realtime";
  if (name === "gpt-audio" || name.startsWith("gpt-audio-")) return "audio";
  if (name.includes("realtime-preview")) return "realtime";
  if (name.includes("audio-preview")) return "audio";
  if (/^(?:tts(?:-|$)|whisper(?:-|$)|gpt-.*(?:tts|transcribe))/.test(name))
    return "audio";
  return "text";
}

/**
 * Whether a deployment's backing model is Claude. Pass only what the resource
 * reports about the deployment (its backing model name, or the management
 * plane's model format), never the deployment name: aliases are free-form.
 *
 * Microsoft Foundry serves Claude over the Anthropic Messages API and the
 * OpenAI Responses API, but answers OpenAI Chat Completions with
 * `404 api_not_supported`.
 */
export function isAzureAnthropicBackingModel(params: {
  underlyingModelName?: string | null;
  modelFormat?: string | null;
}): boolean {
  return (
    params.modelFormat?.trim().toLowerCase() === "anthropic" ||
    /^claude-/i.test(params.underlyingModelName?.trim() ?? "")
  );
}

/** Missing backing identity never falls back to a deployment alias. */
export function azureModelEvidence(params: {
  underlyingModelName?: string | null;
  /** The management plane's `properties.model.format`, e.g. `OpenAI`, `Anthropic`. */
  modelFormat?: string | null;
  source: AzureModelEvidence["source"];
  capabilities?: Record<string, unknown>;
}): AzureModelEvidence | null {
  const name = params.underlyingModelName?.trim();
  const flags = params.capabilities;
  const enabled = (key: string) =>
    flags?.[key] === true || flags?.[key] === "true";
  if (isAzureAnthropicBackingModel(params)) {
    // Claude reports `chat_completion: true`, yet Foundry rejects it on Chat
    // Completions. Responses is the only OpenAI-wire surface it serves.
    return {
      kind: "text",
      underlyingModelName: name || null,
      operations:
        flags?.responses === false || flags?.responses === "false"
          ? []
          : ["responses"],
      source: params.source,
    };
  }
  const kind = enabled("image_generation")
    ? "image"
    : enabled("embeddings")
      ? "embedding"
      : name
        ? getAzureModelKind(name)
        : enabled("chat_completion")
          ? "text"
          : null;
  if (!kind) return null;
  // Vendor families Foundry serves on Chat Completions and Responses. Meta's
  // Muse models (muse-ember, muse-spark, muse-wonder) are "chat-completion,
  // responses":
  // https://learn.microsoft.com/azure/foundry/foundry-models/concepts/models-from-partners#meta
  if (
    kind === "text" &&
    !enabled("chat_completion") &&
    !/^(?:gpt-|o[134](?:-|$)|deepseek|phi-|llama|meta-|muse-|mistral|ministral|codestral|grok-|kimi-|qwen|mai-|model-router$|cohere-command)/i.test(
      name ?? "",
    )
  )
    return null;
  let operations: AzureModelOperation[];
  switch (kind) {
    case "image":
      operations =
        name?.toLowerCase().startsWith("gpt-image-") ||
        name?.toLowerCase() === "dall-e-2" ||
        enabled("image_edit")
          ? ["image-generation", "image-edit"]
          : ["image-generation"];
      break;
    case "audio":
      operations = /^whisper(?:-|$)/i.test(name ?? "")
        ? ["audio-transcription", "audio-translation"]
        : /(?:^tts-|tts)/i.test(name ?? "")
          ? ["audio-speech"]
          : /transcribe/i.test(name ?? "")
            ? ["audio-transcription"]
            : ["chat"];
      break;
    case "realtime":
    case "translation":
      operations = ["realtime-turn"];
      break;
    case "embedding":
      operations = ["embedding"];
      break;
    default:
      operations = ["chat", "responses"];
  }
  const operationFlags: Partial<Record<AzureModelOperation, string>> = {
    chat: "chat_completion",
    responses: "responses",
    "image-generation": "image_generation",
    "image-edit": "image_edit",
    embedding: "embeddings",
  };
  operations = operations.filter((operation) => {
    const flag = operationFlags[operation];
    return !flag || (flags?.[flag] !== false && flags?.[flag] !== "false");
  });
  return {
    kind,
    underlyingModelName: name ?? null,
    operations,
    source: params.source,
  };
}

import type { ModelInputModality, ModelOutputModality } from "./chat";
