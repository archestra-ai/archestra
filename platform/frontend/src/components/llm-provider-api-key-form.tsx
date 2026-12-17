"use client";

import {
  type archestraApiTypes,
  BEDROCK_REGIONS,
  bedrockRegionFromBaseUrl,
  bedrockRuntimeBaseUrl,
  DEFAULT_BEDROCK_REGION,
  DEFAULT_PROVIDER_BASE_URLS,
  E2eTestId,
  isCredentialLevelSubscriptionProvider,
  isProviderApiKeyOptional,
  isSelfHostedProvider,
  providerRequiresPerUserCredential,
  SUBSCRIPTION_CREDENTIALS,
  subscriptionKindForProvider,
} from "@archestra/shared";
import { CheckCircle2, Trash2 } from "lucide-react";
import { type ReactNode, type Ref, useEffect, useMemo, useRef } from "react";
import { type UseFormReturn, useFieldArray } from "react-hook-form";
import { AdvancedSection } from "@/components/advanced-section";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import type { InitialPermissionGrant } from "@/components/initial-resource-permissions";
import Link from "@/components/link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { SubscriptionSignIn } from "@/components/subscription-sign-in";
import { FieldDescription } from "@/components/ui/field-description";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { useSession } from "@/lib/auth/auth.query";
import { useFeature, useProviderBaseUrls } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useModelProviderCatalog } from "@/lib/integration-overrides";
import { providerSearchHaystack } from "@/lib/provider-search";
import { cn } from "@/lib/utils/tailwind";
import { LlmProviderOptionLabel } from "./llm-provider-select-items";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { Label } from "./ui/label";
import { SearchableSelect } from "./ui/searchable-select";
import { SecretInput } from "./ui/secret-input";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "./ui/select";
import { Switch } from "./ui/switch";
import { Tabs, TabsList, TabsTrigger } from "./ui/tabs";

type CreateLlmProviderApiKeyBody =
  archestraApiTypes.CreateLlmProviderApiKeyData["body"];

export type LlmProviderApiKeyFormValues = {
  name: string;
  initialGrants?: InitialPermissionGrant[];
  provider: CreateLlmProviderApiKeyBody["provider"];
  apiKey: string | null;
  baseUrl: string | null;
  inferenceBaseUrl: string | null;
  /** Edited as an array of rows; serialized to Record<string, string> on submit. */
  extraHeaders: Array<{ name: string; value: string }>;
  /**
   * Azure AI Foundry only: the Microsoft Entra identity a connection without
   * an API key signs in as. Empty strings mean "use the deployment's own".
   */
  azureIdentity?: {
    tenantId: string;
    clientId: string;
    subscriptionId: string;
  };
  /**
   * Gemini on Vertex AI only: the project, location and Google Cloud identity
   * a connection uses. Empty strings mean "use the deployment's own".
   */
  vertexAiSettings?: {
    project: string;
    location: string;
    workloadIdentityProvider: string;
    serviceAccount: string;
  };
  /**
   * API ownership metadata: ordinary new keys have no owner and use grants.
   * Existing personal keys and subscription credentials retain their owner.
   */
  shared: boolean;

  isPrimary: boolean;
  /**
   * Bedrock auth method selector:
   * - "api-key": Bearer API key (bedrock-api-key-... / ABSK...)
   * - "sigv4": static AWS access keys (Access Key ID + Secret + optional Session Token)
   * - "iam": IAM role via service account / instance profile (server-configured via ARCHESTRA_BEDROCK_IAM_AUTH_ENABLED)
   */
  bedrockAuthMethod: "api-key" | "sigv4" | "iam";
  awsAccessKeyId: string | null;
  awsSecretAccessKey: string | null;
  awsSessionToken: string | null;
  /**
   * Auth mode selector for providers that accept either credential type:
   * - "api-key": a standard provider API key.
   * - "subscription": reuse the vendor subscription via its device flow
   *   (stores an OAuth credential instead of a key). Ignored for providers with
   *   no credential-level subscription.
   */
  authMethod: "api-key" | "subscription";
};

/** Convert the form's array shape to the API's Record shape, dropping empty-name rows. */
export function serializeExtraHeaders(
  rows: LlmProviderApiKeyFormValues["extraHeaders"],
): Record<string, string> | null {
  const trimmed = rows
    .map((row) => ({ name: row.name.trim(), value: row.value }))
    .filter((row) => row.name.length > 0);
  if (trimmed.length === 0) return null;
  const result: Record<string, string> = {};
  for (const row of trimmed) {
    result[row.name] = row.value;
  }
  return result;
}

type AzureIdentityBody = NonNullable<
  CreateLlmProviderApiKeyBody["azureIdentity"]
>;

/**
 * The identity to send for a connection, or null when it names none or cannot
 * use one: only an Azure AI Foundry connection without an API key signs in
 * with Microsoft Entra ID.
 */
export function serializeAzureIdentity(
  values: Pick<
    LlmProviderApiKeyFormValues,
    "provider" | "apiKey" | "azureIdentity"
  >,
): AzureIdentityBody | null {
  if (values.provider !== "azure" || values.apiKey) return null;
  const tenantId = values.azureIdentity?.tenantId?.trim();
  const clientId = values.azureIdentity?.clientId?.trim();
  const subscriptionId = values.azureIdentity?.subscriptionId?.trim();
  if (!tenantId && !clientId && !subscriptionId) return null;
  return {
    ...(tenantId ? { tenantId } : {}),
    ...(clientId ? { clientId } : {}),
    ...(subscriptionId ? { subscriptionId } : {}),
  };
}

/** The form's shape for a stored identity, used when editing an existing key. */
export function deserializeAzureIdentity(
  identity: AzureIdentityBody | null | undefined,
): NonNullable<LlmProviderApiKeyFormValues["azureIdentity"]> {
  return {
    tenantId: identity?.tenantId ?? "",
    clientId: identity?.clientId ?? "",
    subscriptionId: identity?.subscriptionId ?? "",
  };
}

type VertexAiSettingsBody = NonNullable<
  CreateLlmProviderApiKeyBody["vertexAiSettings"]
>;

/**
 * The Vertex AI settings to send for a connection, or null when it names none
 * or cannot use them: only a Gemini connection without an API key on a
 * deployment that runs Gemini on Vertex AI.
 */
export function serializeVertexAiSettings(
  values: Pick<
    LlmProviderApiKeyFormValues,
    "provider" | "apiKey" | "vertexAiSettings"
  >,
): VertexAiSettingsBody | null {
  if (values.provider !== "gemini" || values.apiKey) return null;
  const settings: VertexAiSettingsBody = {};
  for (const field of VERTEX_AI_SETTINGS_FIELDS) {
    const value = values.vertexAiSettings?.[field.name]?.trim();
    if (value) settings[field.name] = value;
  }
  return Object.keys(settings).length > 0 ? settings : null;
}

/** The form's shape for stored Vertex AI settings, used when editing a key. */
export function deserializeVertexAiSettings(
  settings: VertexAiSettingsBody | null | undefined,
): NonNullable<LlmProviderApiKeyFormValues["vertexAiSettings"]> {
  return {
    project: settings?.project ?? "",
    location: settings?.location ?? "",
    workloadIdentityProvider: settings?.workloadIdentityProvider ?? "",
    serviceAccount: settings?.serviceAccount ?? "",
  };
}

/** Shown in place of the API key field for Gemini on Vertex AI. */
const GEMINI_VERTEX_AI_KEYLESS_DESCRIPTION =
  "Signs in to Vertex AI with Google Cloud credentials, so there is no API key. Under Advanced, optionally set this connection's own project, location and Workload Identity Federation.";

const VERTEX_AI_SETTINGS_FIELDS = [
  {
    name: "project",
    label: "Project ID",
    description:
      "Google Cloud project this connection's requests run in and bill to, when it is not the deployment's own.",
    placeholder: "my-project-123",
    pattern: /^(?:[a-z][a-z0-9.-]*:)?[a-z][a-z0-9-]{4,28}[a-z0-9]$/,
    message: "Enter a Google Cloud project ID, such as my-project-123",
  },
  {
    name: "location",
    label: "Location",
    description:
      "Vertex AI location, such as us-central1, europe-west4, us, eu or global.",
    placeholder: "us-central1",
    pattern: /^[a-z][a-z0-9-]{0,38}[a-z0-9]$/,
    message: "Enter a Vertex AI location, such as us-central1 or global",
  },
  {
    name: "workloadIdentityProvider",
    label: "Workload identity provider",
    description:
      "Signs in through Workload Identity Federation with the deployment's workload identity token, such as a Kubernetes service account token. Leave empty to use the deployment's own Google Cloud credentials.",
    placeholder:
      "//iam.googleapis.com/projects/123456789/locations/global/workloadIdentityPools/my-pool/providers/my-provider",
    pattern:
      /^(?:\/\/iam\.googleapis\.com\/)?projects\/[0-9]{1,20}\/locations\/global\/workloadIdentityPools\/[a-z0-9-]{4,32}\/providers\/[a-z0-9-]{4,32}$/,
    message:
      "Enter the provider's full name: //iam.googleapis.com/projects/<project number>/locations/global/workloadIdentityPools/<pool>/providers/<provider>",
  },
  {
    name: "serviceAccount",
    label: "Service account",
    description:
      "Service account the federated identity impersonates. Leave empty when the identity is granted access directly.",
    placeholder: "vertex@my-project.iam.gserviceaccount.com",
    pattern:
      /^[a-z0-9][a-z0-9-]{0,62}@[a-z0-9][a-z0-9.-]*\.gserviceaccount\.com$/,
    message:
      "Enter a service account email, such as vertex@my-project.iam.gserviceaccount.com",
  },
] as const;

const AZURE_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function validateAzureId(value: string | undefined): true | string {
  return !value?.trim() || AZURE_ID_PATTERN.test(value.trim())
    ? true
    : "Enter an ID like 00000000-0000-0000-0000-000000000000";
}

/** Shown under the API key field where a connection may sign in without one. */
const AZURE_KEYLESS_API_KEY_DESCRIPTION =
  "Leave empty to sign in with Microsoft Entra ID. Under Advanced, set your Azure OpenAI or Foundry URL as the Base URL, and optionally the tenant and managed identity to sign in as.";

const AZURE_IDENTITY_FIELDS = [
  {
    name: "tenantId",
    label: "Tenant ID",
    description:
      "Microsoft Entra tenant of this Foundry resource, when it is not the deployment's own tenant.",
  },
  {
    name: "clientId",
    label: "Managed identity client ID",
    description:
      "Identity this connection signs in as. It must trust the deployment's service account.",
  },
  {
    name: "subscriptionId",
    label: "Subscription ID",
    description: "Limits deployment discovery to this subscription.",
  },
] as const;

/** Convert a Record back into the form's array shape, used when editing an existing key. */
export function deserializeExtraHeaders(
  record: Record<string, string> | null | undefined,
): LlmProviderApiKeyFormValues["extraHeaders"] {
  if (!record) return [];
  return Object.entries(record).map(([name, value]) => ({ name, value }));
}

export type LlmProviderApiKeyResponse =
  archestraApiTypes.GetLlmProviderApiKeysResponses["200"][number];

/**
 * Keys compete for "primary" within one partition: the caller's own keys, or
 * the organization's shared keys (no owner).
 */
function isInPrimaryPartition(params: {
  key: LlmProviderApiKeyResponse;
  shared: boolean;
  currentUserId: string | undefined;
}): boolean {
  const { key, shared, currentUserId } = params;
  return shared ? key.userId === null : key.userId === currentUserId;
}

function isOllamaProvider(provider: string): boolean {
  return provider === "ollama" || provider === "ollama-native";
}

/**
 * Ollama ships as two providers because the transports differ on the wire, but
 * they are one product behind one base URL. The picker shows a single "Ollama"
 * entry plus a separate transport control, so one of the pair stands in for both
 * in the provider list.
 *
 * `ollama-native` is the better general default — it carries the per-model
 * parameters `/v1` silently discards — but it cannot do embeddings, so for an
 * embedding key the OpenAI-compatible transport is the only valid one and must
 * be the entry shown. Collapsing to native unconditionally made Ollama
 * unselectable in the embedding dialog.
 */
function ollamaTransportForContext(
  forEmbedding: boolean,
): CreateLlmProviderApiKeyBody["provider"] {
  return forEmbedding ? "ollama" : "ollama-native";
}

/** Both Ollama transports, in the order the transport control lists them. */
const OLLAMA_TRANSPORTS = [
  "ollama-native",
  "ollama",
] as const satisfies readonly CreateLlmProviderApiKeyBody["provider"][];

const OLLAMA_TRANSPORT_OPTIONS = [
  { value: "ollama-native", label: "Native" },
  { value: "ollama", label: "OpenAI-compatible" },
] as const satisfies readonly {
  value: CreateLlmProviderApiKeyBody["provider"];
  label: string;
}[];

const PROVIDER_CONFIG: Record<
  CreateLlmProviderApiKeyBody["provider"],
  {
    name: string;
    icon: string;
    placeholder: string;
    enabled: boolean;
    consoleUrl: string;
    consoleName: string;
    /**
     * A function when the blurb names the provider itself, so it can render
     * the organization's own label for it; a plain string otherwise.
     */
    description?: string | ((providerLabel: string) => string);
    /**
     * A second line under the entry's name in the provider picker, for an
     * entry whose name does not say what it covers.
     */
    optionSubtext?: string;
    baseUrlRequired?: boolean;
    /** Whether this provider can be used for embeddings (defaults to true). */
    supportsEmbeddings?: boolean;
  }
> = {
  anthropic: {
    name: "Anthropic",
    icon: "/icons/anthropic.png",
    placeholder: "sk-ant-...",
    enabled: true,
    consoleUrl: "https://console.anthropic.com/settings/keys",
    consoleName: "Anthropic Console",
  },
  openai: {
    name: "OpenAI",
    icon: "/icons/openai.png",
    placeholder: "sk-...",
    enabled: true,
    consoleUrl: "https://platform.openai.com/api-keys",
    consoleName: "OpenAI Platform",
  },
  gemini: {
    name: "Gemini",
    icon: "/icons/gemini.png",
    placeholder: "AIza...",
    enabled: true,
    consoleUrl: "https://aistudio.google.com/app/apikey",
    consoleName: "Google AI Studio",
  },
  cerebras: {
    name: "Cerebras",
    icon: "/icons/cerebras.png",
    placeholder: "csk-...",
    enabled: true,
    consoleUrl: "https://cloud.cerebras.ai/platform",
    consoleName: "Cerebras Cloud",
  },
  voyage: {
    name: "Voyage AI",
    icon: "/icons/voyage.png",
    placeholder: "pa-...",
    enabled: true,
    consoleUrl: "https://dashboard.voyageai.com/organization/api-keys",
    consoleName: "Voyage AI Dashboard",
    description:
      "Embeddings only. Voyage serves no chat models, so this key is used to embed knowledge-base documents rather than to answer prompts.",
  },
  jev: {
    name: "Jev",
    icon: "/model-logos/jev.svg",
    placeholder: "...",
    enabled: true,
    consoleUrl: "https://console.typesafe.ai/",
    consoleName: "TypeSafe Console",
    description:
      "Decisions only. Jev classifies content and serves no chat models. To reach Jev through another service, set the base URL to its full decisions endpoint, such as https://openrouter.ai/api/alpha/decisions.",
    supportsEmbeddings: false,
  },
  cohere: {
    name: "Cohere",
    icon: "/icons/cohere.png",
    placeholder: "...",
    enabled: true,
    consoleUrl: "https://dashboard.cohere.com/api-keys",
    consoleName: "Cohere Dashboard",
  },
  mistral: {
    name: "Mistral AI",
    icon: "/icons/mistral.png",
    placeholder: "...",
    enabled: true,
    consoleUrl: "https://console.mistral.ai/api-keys",
    consoleName: "Mistral AI Console",
  },
  perplexity: {
    name: "Perplexity AI",
    icon: "/icons/perplexity.png",
    placeholder: "pplx-...",
    enabled: true,
    consoleUrl: "https://www.perplexity.ai/settings/api",
    consoleName: "Perplexity Settings",
  },
  groq: {
    name: "Groq",
    icon: "/icons/groq.png",
    placeholder: "gsk_...",
    enabled: true,
    consoleUrl: "https://console.groq.com/keys",
    consoleName: "Groq Console",
  },
  xai: {
    name: "xAI",
    icon: "/icons/xai.png",
    placeholder: "xai-...",
    enabled: true,
    consoleUrl: "https://x.ai/api",
    consoleName: "xAI",
  },
  openrouter: {
    name: "OpenRouter",
    icon: "/icons/openrouter.png",
    placeholder: "sk-or-v1-...",
    enabled: true,
    consoleUrl: "https://openrouter.ai/keys",
    consoleName: "OpenRouter",
  },
  vllm: {
    // This entry is the generic OpenAI-compatible path, not the vLLM project's
    // own integration: the adapter only speaks `/v1/chat/completions`, so every
    // server implementing that shape runs through it. The provider id stays
    // `vllm` — it is what every stored key, env var and proxy route already
    // says — while the label names what the entry actually covers.
    name: "OpenAI-compatible",
    icon: "/icons/vllm.png",
    placeholder: "optional-api-key",
    enabled: true,
    consoleUrl: "https://docs.vllm.ai/",
    consoleName: "vLLM Docs",
    optionSubtext: "vLLM, llama.cpp, LM Studio, SGLang, TGI, LocalAI",
    description:
      "For any server that exposes an OpenAI-compatible /v1 API — vLLM, llama.cpp, LM Studio, SGLang, TGI, LocalAI, and others. Point the Base URL at your server; most self-hosted deployments need no API key.",
    // A key here is a server, not an account, so the endpoint is the whole
    // point of the form and belongs above "advanced settings" rather than
    // hidden inside it. It is also unusable when blank — there is no default
    // endpoint, so an unset base URL routes to api.openai.com.
    baseUrlRequired: true,
  },
  ollama: {
    name: "Ollama (OpenAI-compatible)",
    icon: "/icons/ollama.png",
    placeholder: "optional-api-key",
    enabled: true,
    consoleUrl: "https://ollama.ai/",
    consoleName: "Ollama",
    description: (name) =>
      `For self-hosted ${name}, an API key is not required.`,
  },
  "ollama-native": {
    name: "Ollama (Native)",
    icon: "/icons/ollama.png",
    placeholder: "optional-api-key",
    enabled: true,
    consoleUrl: "https://ollama.ai/",
    consoleName: "Ollama",
    description: (name) =>
      `Native /api/chat transport — lets you set num_ctx, num_predict, top_k, thinking effort, and other ${name} parameters. An API key is not required for self-hosted ${name}.`,
    supportsEmbeddings: false,
  },
  zhipuai: {
    name: "Zhipu AI",
    icon: "/icons/zhipuai.png",
    placeholder: "...",
    enabled: true,
    consoleUrl: "https://z.ai/model-api",
    consoleName: "Zhipu AI Platform",
  },
  deepseek: {
    name: "DeepSeek",
    icon: "/icons/deepseek.png",
    placeholder: "sk-...",
    enabled: true,
    consoleUrl: "https://platform.deepseek.com/api_keys",
    consoleName: "DeepSeek Platform",
  },
  archestra: {
    // white-label-ok: names the `archestra` upstream LLM provider a deployment connects to, not this deployment's own brand
    name: "Archestra",
    icon: "/icons/archestra.png",
    placeholder: "arch_...",
    enabled: true,
    consoleUrl: "https://archestra.ai/",
    // white-label-ok: names the `archestra` upstream LLM provider a deployment connects to, not this deployment's own brand
    consoleName: "Archestra",
    baseUrlRequired: true,
    description: (name) =>
      // The upstream instance is named by whatever this deployment calls the
      // provider, so a renamed one reads consistently here too.
      `Route through another ${name} instance. On that instance, create a virtual API key for its LLM Proxy. Set the Base URL to that instance's unified model API (e.g. https://your-archestra/v1/unified-model) and paste the virtual API key below.`,
  },
  kimi: {
    name: "Moonshot (Kimi)",
    icon: "/icons/kimi.png",
    placeholder: "sk-...",
    enabled: true,
    consoleUrl: "https://platform.kimi.ai/console/api-keys",
    consoleName: "Kimi API Platform",
    // A Kimi Code membership key is not a platform key: it only answers on the
    // Kimi Code endpoint, which is its own provider.
    description:
      "A pay-as-you-go Kimi API Platform key. For a Kimi Code membership key (sk-kimi-...), choose Kimi Code instead.",
  },
  "kimi-code": {
    name: "Kimi Code",
    icon: "/model-logos/kimi-code.svg",
    placeholder: "sk-kimi-...",
    enabled: true,
    consoleUrl: "https://www.kimi.ai/code/console",
    consoleName: "Kimi Code Console",
    description:
      "A Kimi Code membership key. Requests use your plan's quota, not per-token billing. For the China endpoint, set the Base URL under advanced settings to https://api.kimi.com/coding/v1.",
  },
  bedrock: {
    name: "AWS Bedrock",
    icon: "/icons/bedrock.png",
    // The field is already labelled "API Key" and the prefixes below are the
    // literal shapes AWS issues, so the provider's name adds nothing here —
    // and would be the org's own name for it, which AWS keys do not carry.
    placeholder: "API key (bedrock-api-key-... / ABSK...)",
    enabled: true,
    consoleUrl: "https://console.aws.amazon.com/bedrock",
    consoleName: "AWS Console",
    // No baseUrlRequired: Bedrock asks for a region instead. AWS publishes no
    // "base URL" for Bedrock — the SDK builds the endpoint from the region — so
    // demanding one was a dead end. The region picker writes the runtime
    // endpoint, and the custom-endpoint field stays available underneath it.
  },
  minimax: {
    name: "MiniMax",
    icon: "/icons/minimax.png",
    placeholder: "sk-...",
    enabled: true,
    consoleUrl: "https://www.minimax.io/",
    consoleName: "MiniMax Platform",
  },
  azure: {
    name: "Azure AI Foundry",
    icon: "/icons/azure.png",
    placeholder: "your-azure-openai-api-key",
    enabled: true,
    consoleUrl:
      "https://portal.azure.com/#view/Microsoft_Azure_ProjectOxford/CognitiveServicesHub/~/OpenAI",
    consoleName: "Azure Portal",
    description:
      "Use your Azure OpenAI or Foundry URL for deployment discovery. If runtime traffic uses a different Azure OpenAI endpoint, set the optional inference URL below.",
  },
  "github-copilot": {
    name: "GitHub Copilot",
    icon: "/icons/github-copilot.png",
    placeholder: "Auto-filled after sign in (or paste a gho_… token)",
    enabled: true,
    consoleUrl: "https://github.com/settings/copilot",
    consoleName: "GitHub Copilot Settings",
    // "Sign in with GitHub" names the identity provider, not this one, so it
    // stays literal.
    description: (name) =>
      `No API key to find — just use Sign in with GitHub below to connect your ${name} subscription. Keys are per-user: everyone using a ${name} model signs in with their own GitHub account.`,
    // Copilot only exposes chat-completion models through Archestra.
    supportsEmbeddings: false,
  },
  "microsoft-365-copilot": {
    name: "Microsoft 365 Copilot",
    icon: "/icons/microsoft-365-copilot.png",
    placeholder: "Auto-filled after sign in",
    enabled: true,
    consoleUrl: "https://m365.cloud.microsoft/chat",
    consoleName: "Microsoft 365 Copilot",
    // The licence is a Microsoft SKU and keeps its real name; the second
    // mention is this provider, so it follows the organization's label.
    description: (name) =>
      `No API key to find — just use Sign in with Microsoft below to connect your work account. Requires a Microsoft 365 Copilot license; keys are per-user, so everyone using ${name} signs in with their own account.`,
    // The Graph Chat API is text-only chat; no embeddings.
    supportsEmbeddings: false,
  },
} as const;

export { PROVIDER_CONFIG };

export const LLM_PROVIDER_API_KEY_PLACEHOLDER = "••••••••••••••••";

interface LlmProviderApiKeyFormProps {
  /** Layout mode for the form container. */
  mode?: "full" | "compact";
  /** Whether to show the provider console/help link below the credential input. */
  showConsoleLink?: boolean;
  /** Existing key being edited; omitted for create flows. */
  existingKey?: LlmProviderApiKeyResponse;
  /** Visible sibling keys used for primary-key defaults and conflicts. */
  existingKeys?: LlmProviderApiKeyResponse[];
  /** Parent-owned React Hook Form instance. */
  form: UseFormReturn<LlmProviderApiKeyFormValues>;
  /** Disables interactive controls while a mutation is pending. */
  isPending?: boolean;
  /** Whether Gemini direct API keys are disabled in favor of Vertex AI. */
  geminiVertexAiEnabled?: boolean;
  /** Whether Bedrock IAM auth is enabled, making direct API key entry optional. */
  bedrockIamAuthEnabled?: boolean;
  /** Prevent changing the selected provider. */
  disableProvider?: boolean;
  /** Optional allowlist for provider selection. */
  allowedProviders?: CreateLlmProviderApiKeyBody["provider"][];
  /** Omit providers outside the allowlist instead of rendering them disabled. */
  hideUnavailableProviders?: boolean;
  /** Hide the ownership and primary-key controls when the parent fixes them. */
  hideScopeAndPrimary?: boolean;
  /** Defer permissions until editing, or let the host render its own tab. */
  hidePermissions?: boolean;
  /** When true, providers without embedding support are disabled in the picker. */
  forEmbedding?: boolean;
  /** Whether personal subscription credential modes can be configured. */
  allowPersonalSubscriptions?: boolean;
  /** Dedicated credential flow shown by the create dialog. */
  credentialMode?: "api-key" | "subscription";
  /** Hide optional API-key fields behind an Advanced disclosure. */
  progressive?: boolean;
  /** Host content placed after the primary fields, above Advanced. */
  beforeAdvanced?: ReactNode;
  /** Called when a subscription sign-in returns a credential. */
  onSubscriptionCredential?: (credential: string) => void | Promise<void>;
  labels?: ProfileLabel[];
  onLabelsChange?: (labels: ProfileLabel[]) => void;
  labelsRef?: Ref<ProfileLabelsRef>;
}

export function LlmProviderApiKeyForm({
  mode = "full",
  showConsoleLink = true,
  existingKey,
  existingKeys,
  form,
  isPending = false,
  geminiVertexAiEnabled = false,
  bedrockIamAuthEnabled = false,
  disableProvider = false,
  allowedProviders,
  hideUnavailableProviders = false,
  hideScopeAndPrimary = false,
  hidePermissions = false,
  forEmbedding = false,
  allowPersonalSubscriptions = true,
  credentialMode,
  progressive = false,
  beforeAdvanced,
  onSubscriptionCredential,
  labels,
  onLabelsChange,
  labelsRef,
}: LlmProviderApiKeyFormProps) {
  const appName = useAppName();

  const azureOpenAiEntraIdEnabled = useFeature("azureOpenAiEntraIdEnabled");
  const anthropicKeylessAuthEnabled = useFeature("anthropicKeylessAuthEnabled");
  const { data: providerBaseUrls } = useProviderBaseUrls();
  const isEditMode = Boolean(existingKey);
  const isSubscriptionFlow = credentialMode === "subscription";
  const hasLabelsEditor = labels !== undefined && onLabelsChange !== undefined;

  const provider = form.watch("provider");
  const apiKey = form.watch("apiKey");
  const shared = form.watch("shared");
  const currentUserId = useSession()?.data?.user?.id;
  const bedrockAuthMethod = form.watch("bedrockAuthMethod");
  const isBedrockSigV4 =
    provider === "bedrock" && bedrockAuthMethod === "sigv4";
  const baseUrl = form.watch("baseUrl");
  const isBedrock = provider === "bedrock";
  const isVllm = provider === "vllm";
  const authMethod = form.watch("authMethod");
  const providerSubscriptionKind = subscriptionKindForProvider(provider);
  // Credential-level subscription mode (e.g. ChatGPT on `openai`): the provider
  // also takes plain API keys, so the auth-method tabs decide which credential
  // this key holds. It then behaves like the per-user Copilot providers —
  // just for the signed-in user, "Sign in" instead of a key field.
  const isCredentialSubscriptionMode =
    isCredentialLevelSubscriptionProvider(provider) &&
    authMethod === "subscription";

  const extraHeadersFieldArray = useFieldArray({
    control: form.control,
    name: "extraHeaders",
  });

  const hasApiKeyChanged =
    apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER && apiKey !== "";
  // GitHub Copilot hides the raw token field — a credential exists only when an
  // existing key is being edited or the user just signed in (a real token is
  // captured). Note: `apiKey` defaults to `null` on create, which `hasApiKeyChanged`
  // treats as "changed" — so check for an actual token here, not that flag, or
  // the "connected" card would show before sign-in.
  const hasCopilotCredential =
    isEditMode || (!!apiKey && apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER);
  const providerConfig = PROVIDER_CONFIG[provider];
  const providerCatalog = useModelProviderCatalog();
  /**
   * What to call this provider in copy. Every sentence naming the provider
   * itself uses it, so an organization that renamed one does not read about a
   * provider it does not have. Vendor products and identifiers stay literal —
   * "AWS", "Azure OpenAI", `bedrock:InvokeModel` — because renaming those would
   * point at things that do not exist.
   */
  const providerLabel = providerCatalog.label(provider);
  const providerBlurb =
    provider === "azure" && azureOpenAiEntraIdEnabled === true
      ? AZURE_KEYLESS_API_KEY_DESCRIPTION
      : typeof providerConfig.description === "function"
        ? providerConfig.description(providerLabel)
        : providerConfig.description;
  // The auto-filled key name follows the selected credential type, so choosing
  // ChatGPT Subscription renames the key from "OpenAI" to "ChatGPT Subscription".
  const defaultKeyName =
    isCredentialSubscriptionMode && providerSubscriptionKind
      ? SUBSCRIPTION_CREDENTIALS[providerSubscriptionKind].label
      : providerLabel;
  const isBaseUrlRequired =
    providerConfig.baseUrlRequired && !providerBaseUrls?.[provider];
  /**
   * Where the Base URL field belongs. For a self-hosted provider the endpoint
   * *is* the credential — nothing about the key identifies which server it
   * reaches — so it is a primary field and sits above "Advanced" with
   * the rest of them, whether or not it is strictly required. Everywhere else
   * the base URL only overrides a working default, which is what advanced
   * means. Bedrock is deliberately excluded: its primary field is the region,
   * and the endpoint that region writes stays advanced.
   */
  const showBaseUrlUpFront =
    !isBedrock && (isBaseUrlRequired || isSelfHostedProvider(provider));
  // Gemini on Vertex AI takes no API key and no Base URL: a connection names
  // its project, location and identity instead.
  const isGeminiOnVertexAi = provider === "gemini" && geminiVertexAiEnabled;

  // Bedrock's effective region, in the same precedence order the backend's
  // getBedrockRegion applies: this key's own endpoint, then the server-wide
  // Bedrock endpoint, then the SDK default. Showing the resolved value means the
  // picker always reflects the region the key will really run against, so
  // leaving it untouched can't silently mean something else.
  const bedrockRegion =
    bedrockRegionFromBaseUrl(baseUrl) ??
    bedrockRegionFromBaseUrl(providerBaseUrls?.bedrock) ??
    DEFAULT_BEDROCK_REGION;
  // A custom endpoint carrying no recognizable region: the backend falls back to
  // the default region, which is the trap worth naming out loud in the UI.
  const hasUnresolvedBedrockRegion =
    isBedrock && Boolean(baseUrl) && bedrockRegionFromBaseUrl(baseUrl) === null;

  const allowedProviderSet = useMemo(
    () =>
      new Set<CreateLlmProviderApiKeyBody["provider"]>(
        (
          allowedProviders ??
          (Object.keys(
            PROVIDER_CONFIG,
          ) as CreateLlmProviderApiKeyBody["provider"][])
        ).filter(
          (candidate) =>
            allowPersonalSubscriptions ||
            !providerRequiresPerUserCredential(candidate),
        ),
      ),
    [allowedProviders, allowPersonalSubscriptions],
  );
  // The endpoint to suggest when the app runs in Docker. Derived from the
  // provider's own default so it matches the transport in play — vLLM has no
  // default endpoint at all, so it gets the advice without a concrete example.
  const dockerBaseUrlExample = DEFAULT_PROVIDER_BASE_URLS[provider]?.replace(
    "localhost",
    "host.docker.internal",
  );
  // The transports a caller-supplied `allowedProviders` leaves open. The pair is
  // one product with one credential, so a caller naming either one gets the
  // single collapsed "Ollama" entry — but it must resolve to a transport that
  // caller actually allows, or the entry renders permanently disabled.
  const allowedOllamaTransports = useMemo(
    (): CreateLlmProviderApiKeyBody["provider"][] =>
      OLLAMA_TRANSPORTS.filter((key) => allowedProviderSet.has(key)),
    [allowedProviderSet],
  );
  // Which of the two Ollama transports represents "Ollama" in the provider list:
  // the context's preferred transport when it is open, otherwise whichever one
  // the caller left.
  const ollamaListedTransport = useMemo(() => {
    const preferred = ollamaTransportForContext(forEmbedding);
    return allowedOllamaTransports.includes(preferred)
      ? preferred
      : (allowedOllamaTransports[0] ?? preferred);
  }, [allowedOllamaTransports, forEmbedding]);
  // Embeddings only work on the `/v1` transport, and a caller that allows just
  // one transport has already made the choice — in both cases there is nothing
  // to pick, and offering the control would let the form produce a key the
  // caller's own setup instructions do not describe.
  // The two Ollama transports collapse to one entry, so it drops the built-in
  // "(Native)" / "(OpenAI-compatible)" suffix — unless an admin renamed the
  // listed transport, in which case their name is what belongs there.
  const collapsedOllamaLabel =
    providerCatalog.label(ollamaListedTransport) ===
    PROVIDER_CONFIG[ollamaListedTransport].name
      ? "Ollama"
      : providerCatalog.label(ollamaListedTransport);

  const showOllamaTransport =
    isOllamaProvider(provider) &&
    !forEmbedding &&
    allowedOllamaTransports.length > 1;
  const showProviderField = !(progressive && allowedProviderSet.size === 1);
  /**
   * The provider picker's items, sorted by the label the organization actually
   * sees. `searchText` carries the entry's aliases on top of its label so a
   * generic entry is reachable by the product the operator runs — searching
   * "LM Studio" finds the OpenAI-compatible entry that serves it.
   */
  const providerOptions = useMemo(
    () =>
      Object.entries(PROVIDER_CONFIG)
        // Personal subscription-only providers do not belong in the API-key
        // flow. The two Ollama transports are one product and collapse to a
        // single provider entry.
        .filter(
          ([key]) =>
            (allowPersonalSubscriptions ||
              !providerRequiresPerUserCredential(
                key as CreateLlmProviderApiKeyBody["provider"],
              )) &&
            (!isOllamaProvider(key) || key === ollamaListedTransport),
        )
        // Focused creation flows only offer providers their runtime can use.
        // Other callers retain disabled entries, which explain their own limits.
        .filter(
          ([key]) =>
            !hideUnavailableProviders ||
            allowedProviderSet.has(
              key as CreateLlmProviderApiKeyBody["provider"],
            ),
        )
        // Providers the admins turned off are not offered, and neither is a
        // provider whose credential kind this form adds is off: its API keys,
        // or its personal subscription. The one already selected stays in the
        // list even when hidden, so an existing key's disabled trigger still
        // renders its own provider.
        .filter(([key]) => {
          const candidate = key as CreateLlmProviderApiKeyBody["provider"];
          if (candidate === provider) return true;
          if (isSubscriptionFlow) {
            return providerCatalog.canAddPersonalSubscription(candidate);
          }
          return allowPersonalSubscriptions
            ? providerCatalog.canAddKey(candidate)
            : providerCatalog.canAddApiKey(candidate);
        })
        .map(([key, config]) => {
          const providerKey = key as CreateLlmProviderApiKeyBody["provider"];
          return {
            providerKey,
            config,
            name:
              key === ollamaListedTransport
                ? collapsedOllamaLabel
                : providerCatalog.label(providerKey),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name))
        .map(({ providerKey, config, name }) => {
          // Gemini on Vertex AI is offered as a keyless connection: the
          // subtext and badge say why it needs no API key.
          const isOptionGeminiOnVertexAi =
            providerKey === "gemini" && geminiVertexAiEnabled;
          const isBedrockDisabledByIamAuth =
            providerKey === "bedrock" && bedrockIamAuthEnabled;
          const isEmbeddingUnsupported =
            forEmbedding && config.supportsEmbeddings === false;
          // Explain unavailable providers inline, without requiring hover.
          // The embedding restriction takes precedence when both apply.
          const subtext = isEmbeddingUnsupported
            ? "Not supported for embeddings"
            : isOptionGeminiOnVertexAi
              ? "Uses Vertex AI. No API key needed."
              : isBedrockDisabledByIamAuth
                ? "Uses AWS IAM. No API key needed."
                : config.optionSubtext;

          return {
            value: providerKey,
            label: name,
            searchText: providerSearchHaystack({
              provider: providerKey,
              labels: [name, subtext],
            }),
            disabled:
              !allowedProviderSet.has(providerKey) ||
              !config.enabled ||
              isBedrockDisabledByIamAuth ||
              isEmbeddingUnsupported,
            content: (
              <LlmProviderOptionLabel
                icon={config.icon}
                name={name}
                subtext={subtext}
                showComingSoon={!config.enabled}
                showGeminiVertexAiBadge={isOptionGeminiOnVertexAi}
                showBedrockIamBadge={isBedrockDisabledByIamAuth}
              />
            ),
            // The trigger is one line tall, so the selected entry drops the
            // subtext and the badges that only explain a disabled option.
            selectedContent: (
              <LlmProviderOptionLabel icon={config.icon} name={name} />
            ),
          };
        }),
    [
      allowPersonalSubscriptions,
      allowedProviderSet,
      bedrockIamAuthEnabled,
      collapsedOllamaLabel,
      forEmbedding,
      geminiVertexAiEnabled,
      hideUnavailableProviders,
      isSubscriptionFlow,
      ollamaListedTransport,
      provider,
      providerCatalog,
    ],
  );
  const showConfiguredStyling = isEditMode && !hasApiKeyChanged;

  // Which auth-mode tabs a credential-level subscription provider (OpenAI,
  // xAI) offers: each needs its own switch on. An existing key keeps the tab
  // of the credential it already holds.
  const apiKeyModeOffered =
    providerCatalog.canAddApiKey(provider) ||
    (isEditMode && !existingKey?.subscriptionKind);
  const subscriptionModeOffered =
    providerCatalog.canAddPersonalSubscription(provider) ||
    (isEditMode && !!existingKey?.subscriptionKind);
  const showAuthMethodTabs =
    isCredentialLevelSubscriptionProvider(provider) &&
    !!providerSubscriptionKind &&
    allowPersonalSubscriptions &&
    credentialMode === undefined &&
    apiKeyModeOffered &&
    subscriptionModeOffered;

  const existingPrimaryKey = useMemo(() => {
    if (!existingKeys) {
      return null;
    }

    const otherKeys = existingKey
      ? existingKeys.filter((key) => key.id !== existingKey.id)
      : existingKeys;

    return (
      otherKeys.find(
        (key) =>
          key.provider === provider &&
          isInPrimaryPartition({ key, shared, currentUserId }) &&
          key.isPrimary,
      ) ?? null
    );
  }, [existingKey, existingKeys, provider, shared, currentUserId]);

  const hasAnyKeyForProvider = useMemo(() => {
    if (!existingKeys) {
      return false;
    }

    return existingKeys.some(
      (key) =>
        key.provider === provider &&
        isInPrimaryPartition({ key, shared, currentUserId }) &&
        !key.isSystem,
    );
  }, [existingKeys, provider, shared, currentUserId]);

  // Per-user-credential providers (GitHub Copilot) hold an individual's token,
  // so a key is never shared — each user connects their own account. The
  // OpenAI "ChatGPT subscription" auth mode is the same shape.
  const isPerUserProvider = providerRequiresPerUserCredential(provider);
  const isPerUserCredential = isPerUserProvider || isCredentialSubscriptionMode;
  const hasAdvancedSettings = !isSubscriptionFlow && !isPerUserCredential;
  // The subscription this form is currently connecting, if any: implied by the
  // provider when it is per-user outright, chosen by the auth-method tabs when
  // the provider also accepts API keys. Drives every piece of vendor copy below.
  const activeSubscriptionKind = isPerUserCredential
    ? providerSubscriptionKind
    : null;
  const connectCopy = activeSubscriptionKind
    ? SUBSCRIPTION_CREDENTIALS[activeSubscriptionKind].connect
    : null;
  // The connected card: for provider-level subscriptions (Copilot) editing
  // implies an existing credential. For a credential-level one, editing a key
  // whose stored credential is already that subscription (known from the key
  // metadata) counts as connected too; otherwise a fresh sign-in must have set
  // it.
  const perUserCredentialConnected = isCredentialSubscriptionMode
    ? (isEditMode &&
        existingKey?.subscriptionKind === activeSubscriptionKind) ||
      (!!apiKey && apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER)
    : hasCopilotCredential;

  useEffect(() => {
    if (isEditMode) {
      return;
    }

    form.setValue("isPrimary", !hasAnyKeyForProvider);
  }, [form, hasAnyKeyForProvider, isEditMode]);

  // Default the Name field to the provider's display name so it's one less
  // field to fill, suffixed with a counter when that name is already taken by
  // a visible key of the same provider — sign-in providers (GitHub/Microsoft
  // Copilot) otherwise mint identically-named keys on every reconnect. Only
  // fill while the name is empty or still the previously auto-filled name —
  // never clobber a name the user typed.
  const autoFilledNameRef = useRef<string | null>(null);
  useEffect(() => {
    if (isEditMode) {
      return;
    }

    const currentName = form.getValues("name");
    if (currentName === "" || currentName === autoFilledNameRef.current) {
      const takenNames = new Set(
        (existingKeys ?? [])
          .filter((key) => key.provider === provider)
          .map((key) => key.name),
      );
      let defaultName = defaultKeyName;
      for (let suffix = 2; takenNames.has(defaultName); suffix++) {
        defaultName = `${defaultKeyName} (${suffix})`;
      }
      form.setValue("name", defaultName);
      autoFilledNameRef.current = defaultName;
    }
  }, [form, isEditMode, defaultKeyName, existingKeys, provider]);

  // A per-user credential (Copilot providers or the OpenAI
  // ChatGPT-subscription auth mode) is never shared. For a credential-level
  // subscription the coercion waits for a credential to actually exist —
  // merely opening the subscription tab while editing a shared key must not
  // silently privatize the row (submitting in that state is blocked too; see
  // subscriptionSignInRequired).
  const perUserOnlyEffective =
    isPerUserProvider ||
    (isCredentialSubscriptionMode && perUserCredentialConnected);
  useEffect(() => {
    if (perUserOnlyEffective && shared) {
      form.setValue("shared", false);
    }
  }, [form, perUserOnlyEffective, shared]);

  useEffect(() => {
    if (allowedProviderSet.has(provider)) {
      return;
    }

    const firstAllowedProvider = Array.from(allowedProviderSet)[0];
    if (firstAllowedProvider) {
      form.setValue("provider", firstAllowedProvider);
    }
  }, [allowedProviderSet, form, provider]);

  // Clear provider-specific credentials when the provider changes, so a key (or
  // base URL / AWS credential) typed for one provider can't be submitted against
  // another. Create only — the provider picker is disabled while editing. Skips
  // the initial render via the ref so it never wipes prefilled defaults.
  const prevProviderRef = useRef(provider);
  useEffect(() => {
    if (isEditMode || prevProviderRef.current === provider) return;
    const previousProvider = prevProviderRef.current;
    prevProviderRef.current = provider;
    // Switching between the two Ollama transports is not a change of provider
    // in any way that invalidates a credential: it is the same server reached
    // over a different endpoint, so the key and headers still apply. Only the
    // base URL is transport-specific (`/v1` or not), and clearing it falls back
    // to a placeholder showing the right default for the chosen transport.
    if (isOllamaProvider(previousProvider) && isOllamaProvider(provider)) {
      form.setValue("baseUrl", null);
      return;
    }
    form.setValue("apiKey", null);
    form.setValue("baseUrl", null);
    form.setValue("inferenceBaseUrl", null);
    form.setValue("extraHeaders", []);
    form.setValue("azureIdentity", deserializeAzureIdentity(null));
    form.setValue("vertexAiSettings", deserializeVertexAiSettings(null));
    form.setValue("awsAccessKeyId", null);
    form.setValue("awsSecretAccessKey", null);
    form.setValue("awsSessionToken", null);
    // Reset the Bedrock auth method too: a stale "iam" would otherwise keep the
    // API key input hidden after switching to a non-Bedrock provider.
    form.setValue("bedrockAuthMethod", "api-key");
    // Same for the subscription auth method, so a stale "subscription" can't
    // hide the API key field after switching providers.
    form.setValue("authMethod", "api-key");
  }, [form, isEditMode, provider]);

  // With only one auth mode on for a credential-level subscription provider,
  // the form opens on that mode: a provider with API keys off and its personal
  // subscription on signs in, and the reverse takes an API key.
  useEffect(() => {
    if (
      isEditMode ||
      credentialMode !== undefined ||
      !allowPersonalSubscriptions ||
      !isCredentialLevelSubscriptionProvider(provider)
    )
      return;
    if (
      authMethod === "api-key" &&
      !apiKeyModeOffered &&
      subscriptionModeOffered
    )
      form.setValue("authMethod", "subscription");
    else if (
      authMethod === "subscription" &&
      !subscriptionModeOffered &&
      apiKeyModeOffered
    )
      form.setValue("authMethod", "api-key");
  }, [
    allowPersonalSubscriptions,
    apiKeyModeOffered,
    authMethod,
    credentialMode,
    form,
    isEditMode,
    provider,
    subscriptionModeOffered,
  ]);

  // Rendered either above "Advanced" or inside it, depending on
  // `showBaseUrlUpFront`, so the field itself is defined once.
  const baseUrlField = (
    <div className="space-y-2">
      <Label htmlFor="llm-provider-api-key-base-url">
        {isBedrock ? "Custom endpoint" : "Base URL"}{" "}
        {!isBaseUrlRequired && (
          <span className="font-normal text-muted-foreground">(optional)</span>
        )}
      </Label>
      <FieldDescription>
        {isBedrock
          ? `Filled in from the region above. Change it only for a VPC/PrivateLink endpoint or a ${providerLabel}-compatible gateway.`
          : isVllm
            ? "The server's OpenAI-compatible API. Every model it lists is added."
            : "Override the default API endpoint. Useful for self-hosted or proxy setups."}
      </FieldDescription>
      {isVllm && (
        <FieldDescription>
          One URL per server. If you run more than one, add each as its own key
          — every model is routed to the server that hosts it.
        </FieldDescription>
      )}
      {isSelfHostedProvider(provider) && (
        <FieldDescription>
          If this app runs in Docker, <code>localhost</code> points at the
          container, not your host machine. Use{" "}
          <code>host.docker.internal</code> instead
          {dockerBaseUrlExample && (
            <>
              {" "}
              (e.g. <code>{dockerBaseUrlExample}</code>)
            </>
          )}
          .
        </FieldDescription>
      )}
      <Input
        id="llm-provider-api-key-base-url"
        type="url"
        placeholder={
          (isBedrock ? bedrockRuntimeBaseUrl(bedrockRegion) : "") ||
          providerBaseUrls?.[provider] ||
          DEFAULT_PROVIDER_BASE_URLS[provider] ||
          "https://..."
        }
        disabled={isPending}
        {...form.register("baseUrl", {
          validate: (value) => {
            if (!value) {
              if (isBaseUrlRequired) {
                return "Base URL is required for this provider";
              }
              return true;
            }

            try {
              const url = new URL(value);
              if (!["http:", "https:"].includes(url.protocol)) {
                return "URL must use http or https protocol";
              }
              return true;
            } catch {
              return "Please enter a valid URL (e.g. https://api.example.com)";
            }
          },
        })}
      />
      {form.formState.errors.baseUrl && (
        <p className="text-xs text-destructive">
          {form.formState.errors.baseUrl.message}
        </p>
      )}
    </div>
  );

  const advancedFields = (
    <div className="space-y-4">
      {hasAdvancedSettings && !isSubscriptionFlow && !hideScopeAndPrimary && (
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-0.5">
            <Label htmlFor="llm-provider-api-key-is-primary">Primary key</Label>
            <FieldDescription>
              <span>
                {existingPrimaryKey
                  ? `"${existingPrimaryKey.name}" is already ${shared ? "the primary shared key" : "your primary key"} for this provider.`
                  : shared
                    ? "When there are several shared keys for one provider, the primary key is preferred."
                    : "When you have several keys for one provider, your primary key is preferred."}
              </span>{" "}
              {/* The mechanism, which the sentence above only implies: key
                      resolution takes the conversation's pinned key, then the
                      agent's configured one, and only then falls through a
                      owner's or the shared keys — primary first, oldest
                      after. */}
              <span>
                Chats and agents without a key of their own fall back to it;
                with no primary set, the oldest key is used.
              </span>
            </FieldDescription>
          </div>
          <Switch
            id="llm-provider-api-key-is-primary"
            checked={form.watch("isPrimary")}
            onCheckedChange={(checked) =>
              form.setValue("isPrimary", checked, { shouldDirty: true })
            }
            disabled={isPending || Boolean(existingPrimaryKey)}
          />
        </div>
      )}

      {!isSubscriptionFlow &&
        !showBaseUrlUpFront &&
        hasAdvancedSettings &&
        !isGeminiOnVertexAi &&
        baseUrlField}

      {!isSubscriptionFlow &&
        hasAdvancedSettings &&
        isGeminiOnVertexAi &&
        VERTEX_AI_SETTINGS_FIELDS.map((field) => {
          const id = `llm-provider-api-key-vertex-${field.name}`;
          const error = form.formState.errors.vertexAiSettings?.[field.name];
          return (
            <div className="space-y-2" key={field.name}>
              <Label htmlFor={id}>
                {field.label}{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </Label>
              <FieldDescription>{field.description}</FieldDescription>
              <Input
                id={id}
                placeholder={field.placeholder}
                autoComplete="off"
                disabled={isPending}
                {...form.register(`vertexAiSettings.${field.name}` as const, {
                  validate: (value, values) => {
                    const trimmed = value?.trim();
                    if (
                      field.name === "serviceAccount" &&
                      trimmed &&
                      !values.vertexAiSettings?.workloadIdentityProvider?.trim()
                    ) {
                      return "A service account to impersonate needs a workload identity provider";
                    }
                    return !trimmed || field.pattern.test(trimmed)
                      ? true
                      : field.message;
                  },
                })}
              />
              {error && (
                <p className="text-xs text-destructive">{error.message}</p>
              )}
            </div>
          );
        })}

      {!isSubscriptionFlow && hasAdvancedSettings && provider === "azure" && (
        <div className="space-y-2">
          <Label htmlFor="llm-provider-api-key-inference-base-url">
            Inference URL{" "}
            <span className="font-normal text-muted-foreground">
              (optional)
            </span>
          </Label>
          <FieldDescription>
            Runtime endpoint for chat and embeddings when it differs from the
            Base URL used for Azure deployment discovery.
          </FieldDescription>
          <Input
            id="llm-provider-api-key-inference-base-url"
            type="url"
            placeholder="https://<resource>.openai.azure.com/openai"
            disabled={isPending}
            {...form.register("inferenceBaseUrl", {
              validate: (value) => {
                if (!value) return true;

                try {
                  const url = new URL(value);
                  if (!["http:", "https:"].includes(url.protocol)) {
                    return "URL must use http or https protocol";
                  }
                  return true;
                } catch {
                  return "Please enter a valid URL (e.g. https://api.example.com)";
                }
              },
            })}
          />
          {form.formState.errors.inferenceBaseUrl && (
            <p className="text-xs text-destructive">
              {form.formState.errors.inferenceBaseUrl.message}
            </p>
          )}
        </div>
      )}

      {!isSubscriptionFlow &&
        hasAdvancedSettings &&
        provider === "azure" &&
        azureOpenAiEntraIdEnabled === true &&
        !apiKey &&
        AZURE_IDENTITY_FIELDS.map((field) => {
          const id = `llm-provider-api-key-azure-${field.name}`;
          const error = form.formState.errors.azureIdentity?.[field.name];
          return (
            <div className="space-y-2" key={field.name}>
              <Label htmlFor={id}>
                {field.label}{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </Label>
              <FieldDescription>{field.description}</FieldDescription>
              <Input
                id={id}
                placeholder="00000000-0000-0000-0000-000000000000"
                autoComplete="off"
                disabled={isPending}
                {...form.register(`azureIdentity.${field.name}` as const, {
                  validate: validateAzureId,
                })}
              />
              {error && (
                <p className="text-xs text-destructive">{error.message}</p>
              )}
            </div>
          );
        })}

      {!isSubscriptionFlow && hasAdvancedSettings && (
        <div className="space-y-2">
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-2">
              <Label>
                Extra HTTP headers{" "}
                <span className="font-normal text-muted-foreground">
                  (optional)
                </span>
              </Label>
              <FieldDescription>
                Sent on every request to the provider. Useful for gateways that
                require custom RBAC headers (e.g. <code>kubeflow-userid</code>).
              </FieldDescription>
            </div>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className="shrink-0"
              disabled={isPending}
              onClick={() =>
                extraHeadersFieldArray.append({ name: "", value: "" })
              }
            >
              <span>Add header</span>
            </Button>
          </div>
          {extraHeadersFieldArray.fields.length > 0 && (
            <div className="space-y-2">
              {extraHeadersFieldArray.fields.map((field, index) => (
                <div key={field.id} className="flex items-start gap-2">
                  <Input
                    aria-label="Header name"
                    placeholder="Header name"
                    disabled={isPending}
                    className="flex-1"
                    {...form.register(`extraHeaders.${index}.name` as const)}
                  />
                  <Input
                    aria-label="Header value"
                    placeholder="Header value"
                    disabled={isPending}
                    className="flex-1"
                    {...form.register(`extraHeaders.${index}.value` as const)}
                  />
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    disabled={isPending}
                    onClick={() => extraHeadersFieldArray.remove(index)}
                    aria-label={`Remove header ${index + 1}`}
                  >
                    <Trash2 className="h-4 w-4" />
                  </Button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Connecting a subscription sets no labels; managing one keeps them
          editable. */}
      {(!isSubscriptionFlow || isEditMode) && hasLabelsEditor && (
        <ProfileLabels
          ref={labelsRef}
          labels={labels}
          onLabelsChange={onLabelsChange}
        />
      )}
    </div>
  );

  return (
    <div data-testid={E2eTestId.ChatApiKeyForm}>
      <div className="space-y-4">
        <div className="space-y-4">
          {/* Connecting a subscription names it after the subscription;
              managing one keeps its name editable. */}
          {(!isSubscriptionFlow || isEditMode) && (
            <div
              className={
                mode === "full" && showProviderField
                  ? "grid gap-4 sm:grid-cols-2"
                  : ""
              }
            >
              {showProviderField && (
                <div className="space-y-2">
                  <Label htmlFor="llm-provider-api-key-provider">
                    Provider
                  </Label>
                  <SearchableSelect
                    id="llm-provider-api-key-provider"
                    ariaLabel="Provider"
                    className="w-full"
                    searchPlaceholder="Search providers..."
                    emptyMessage="No matching providers found."
                    value={
                      isOllamaProvider(provider)
                        ? ollamaListedTransport
                        : provider
                    }
                    onValueChange={(value) =>
                      form.setValue(
                        "provider",
                        value as CreateLlmProviderApiKeyBody["provider"],
                      )
                    }
                    disabled={isEditMode || isPending || disableProvider}
                    items={providerOptions}
                  />
                </div>
              )}

              {mode === "full" && (
                <div className="space-y-2">
                  <Label htmlFor="llm-provider-api-key-name">
                    Name{" "}
                    <span className="text-muted-foreground font-normal">
                      (optional)
                    </span>
                  </Label>
                  <Input
                    id="llm-provider-api-key-name"
                    placeholder={defaultKeyName}
                    disabled={isPending}
                    autoComplete="off"
                    data-1p-ignore
                    data-lpignore="true"
                    {...form.register("name")}
                  />
                </div>
              )}
            </div>
          )}

          {showOllamaTransport && (
            <div className="space-y-2">
              {/*
              A radiogroup rather than Tabs: this picks a value, it does not
              switch between panels. Radix Tabs sets `aria-controls` on every
              trigger unconditionally, so with no TabsContent both triggers
              pointed at an element id that is never rendered.
            */}
              <span
                id="llm-provider-api-key-ollama-transport"
                className="text-sm font-medium leading-none"
              >
                Transport
              </span>
              <fieldset
                className="grid w-full grid-cols-2 gap-1 rounded-lg bg-muted p-1"
                aria-labelledby="llm-provider-api-key-ollama-transport"
                disabled={isEditMode || isPending || disableProvider}
              >
                {/*
                The transport is baked into the stored provider, so an
                existing key cannot switch without being recreated.
              */}
                {OLLAMA_TRANSPORT_OPTIONS.map((option) => {
                  const selected = provider === option.value;
                  return (
                    <label
                      key={option.value}
                      className={cn(
                        "cursor-pointer rounded-md px-3 py-1.5 text-center text-sm font-medium transition-colors",
                        "has-disabled:cursor-not-allowed has-disabled:opacity-50",
                        selected
                          ? "bg-background text-foreground shadow-sm"
                          : "text-muted-foreground hover:text-foreground",
                      )}
                    >
                      <input
                        type="radio"
                        name="llm-provider-api-key-ollama-transport-option"
                        value={option.value}
                        checked={selected}
                        onChange={() => form.setValue("provider", option.value)}
                        className="sr-only"
                      />
                      {option.label}
                    </label>
                  );
                })}
              </fieldset>
              <p className="text-xs text-muted-foreground">
                {provider === "ollama-native"
                  ? `${providerLabel}'s own /api/chat. Supports per-model parameters such as num_ctx and thinking.`
                  : `${providerLabel}'s OpenAI-compatible /v1 endpoint. Supports embeddings; per-model parameters are ignored.`}
              </p>
            </div>
          )}

          {
            <div className="space-y-2">
              {provider === "bedrock" && (
                <Tabs
                  value={bedrockAuthMethod}
                  onValueChange={(value) =>
                    form.setValue(
                      "bedrockAuthMethod",
                      value as "api-key" | "sigv4" | "iam",
                      { shouldDirty: true },
                    )
                  }
                >
                  <TabsList className="grid w-full grid-cols-3">
                    <TabsTrigger value="api-key" disabled={isPending}>
                      API Key
                    </TabsTrigger>
                    <TabsTrigger value="sigv4" disabled={isPending}>
                      AWS SigV4
                    </TabsTrigger>
                    <TabsTrigger value="iam" disabled={isPending}>
                      Service Account
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              {provider === "bedrock" && bedrockAuthMethod === "iam" && (
                <div className="space-y-3 text-sm">
                  <p className="text-muted-foreground">
                    Authenticate {providerLabel} requests using IAM credentials
                    picked up from the server's environment. Uses the AWS SDK
                    credential chain — IRSA (IAM Roles for Service Accounts),
                    EC2/ECS instance profiles, or environment variables — so no
                    static keys are stored in {appName}.
                  </p>
                  {bedrockIamAuthEnabled ? (
                    <div className="rounded-md border border-green-500/40 bg-green-500/10 p-3 text-sm">
                      <p className="font-medium text-green-600 dark:text-green-400">
                        Enabled on this server
                      </p>
                      <p className="mt-1 text-xs text-muted-foreground">
                        {providerLabel} requests will be signed automatically;
                        you don't need to create an API key.
                      </p>
                    </div>
                  ) : (
                    <InlineNotice className="flex-col items-start gap-y-2">
                      <span className="font-medium">
                        Not enabled on this server
                      </span>
                      <InlineNoticeText>
                        An admin must enable IAM auth on the backend before this
                        option can be used:
                      </InlineNoticeText>
                      <ol className="list-decimal space-y-1 pl-5">
                        <li>
                          Set the env var{" "}
                          <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
                            ARCHESTRA_BEDROCK_IAM_AUTH_ENABLED=true
                          </code>{" "}
                          on the {appName} backend.
                        </li>
                        <li>
                          Grant the pod's service account (IRSA) or instance
                          profile permission to call {providerLabel} (e.g.{" "}
                          <code className="rounded bg-muted px-1 py-0.5 font-mono text-xs">
                            bedrock:InvokeModel
                          </code>
                          ).
                        </li>
                        <li>Restart the backend to pick up the change.</li>
                      </ol>
                    </InlineNotice>
                  )}
                </div>
              )}

              {showAuthMethodTabs && providerSubscriptionKind && (
                <Tabs
                  value={authMethod}
                  onValueChange={(value) => {
                    form.setValue(
                      "authMethod",
                      value as "api-key" | "subscription",
                      { shouldDirty: true },
                    );
                    // Clear any credential carried over from the other auth mode:
                    // a typed API key must not leak into subscription mode
                    // (false "connected" card / submit-before-sign-in), and an
                    // OAuth credential must not surface in the visible API Key
                    // field when switching back. Fires only on user interaction,
                    // so it never wipes prefilled defaults.
                    form.setValue("apiKey", null, { shouldDirty: true });
                  }}
                >
                  <TabsList className="grid w-full grid-cols-2">
                    <TabsTrigger value="api-key" disabled={isPending}>
                      API Key
                    </TabsTrigger>
                    <TabsTrigger value="subscription" disabled={isPending}>
                      {providerCatalog.personalSubscriptionLabel(provider)}
                    </TabsTrigger>
                  </TabsList>
                </Tabs>
              )}

              {isGeminiOnVertexAi && (
                <FieldDescription>
                  {GEMINI_VERTEX_AI_KEYLESS_DESCRIPTION}
                </FieldDescription>
              )}

              {!isBedrockSigV4 &&
                bedrockAuthMethod !== "iam" &&
                !isGeminiOnVertexAi &&
                (activeSubscriptionKind && connectCopy ? (
                  <>
                    {!isSubscriptionFlow && (
                      <>
                        <Label>{connectCopy.accountLabel}</Label>
                        {connectCopy.signInHint ? (
                          <p className="text-xs text-muted-foreground">
                            {connectCopy.signInHint}
                          </p>
                        ) : (
                          providerBlurb && (
                            <p className="text-xs text-muted-foreground">
                              {providerBlurb}
                            </p>
                          )
                        )}
                      </>
                    )}
                    {
                      <>
                        {perUserCredentialConnected && (
                          <div className="flex items-start gap-2 rounded-md border border-green-500/40 bg-green-500/10 p-3 text-sm">
                            <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-green-500" />
                            <div>
                              <p className="font-medium text-green-600 dark:text-green-400">
                                {connectCopy.connectedTitle}
                              </p>
                              <p className="mt-0.5 text-xs text-muted-foreground">
                                {connectCopy.connectedDescription}
                                {isEditMode && !isCredentialSubscriptionMode ? (
                                  <span>
                                    {
                                      " Sign in again below to refresh the token."
                                    }
                                  </span>
                                ) : null}
                              </p>
                            </div>
                          </div>
                        )}
                        <SubscriptionSignIn
                          kind={activeSubscriptionKind}
                          disabled={isPending}
                          onSecret={async (secret) => {
                            if (onSubscriptionCredential) {
                              await onSubscriptionCredential(secret);
                              return;
                            }
                            form.setValue("apiKey", secret, {
                              shouldDirty: true,
                            });
                          }}
                        />
                      </>
                    }
                  </>
                ) : (
                  <>
                    <Label htmlFor="llm-provider-api-key-value">
                      API Key{" "}
                      {isProviderApiKeyOptional({
                        provider,
                        azureEntraIdEnabled: azureOpenAiEntraIdEnabled === true,
                        anthropicKeylessAuthEnabled:
                          anthropicKeylessAuthEnabled === true,
                      }) ? (
                        <span className="font-normal text-muted-foreground">
                          (optional)
                        </span>
                      ) : (
                        isEditMode && (
                          <span className="font-normal text-muted-foreground">
                            (leave blank to keep current)
                          </span>
                        )
                      )}
                    </Label>
                    {providerBlurb && (
                      <FieldDescription>{providerBlurb}</FieldDescription>
                    )}
                    <div className="relative">
                      <SecretInput
                        id="llm-provider-api-key-value"
                        placeholder={providerConfig.placeholder}
                        disabled={isPending}
                        // Offer the reveal toggle when adding a key so the user
                        // can verify what they typed or pasted. Editing keeps the
                        // "configured" check in that same corner instead, and
                        // gating on the (constant) edit mode avoids remounting the
                        // input mid-edit when the check would otherwise toggle.
                        revealable={!isEditMode}
                        className={
                          showConfiguredStyling ? "border-green-500 pr-10" : ""
                        }
                        {...form.register("apiKey")}
                      />
                      {showConfiguredStyling && (
                        <CheckCircle2 className="absolute right-3 top-1/2 h-5 w-5 -translate-y-1/2 text-green-500" />
                      )}
                    </div>
                    {showConsoleLink && (
                      <FieldDescription>
                        Get your API key from{" "}
                        <Link
                          href={providerConfig.consoleUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="underline hover:text-foreground"
                        >
                          {providerConfig.consoleName}
                        </Link>
                      </FieldDescription>
                    )}
                  </>
                ))}

              {isBedrockSigV4 && (
                <div className="space-y-3">
                  <div className="space-y-2">
                    <Label htmlFor="llm-provider-aws-access-key-id">
                      Access Key ID
                    </Label>
                    <SecretInput
                      id="llm-provider-aws-access-key-id"
                      placeholder="AKIA..."
                      disabled={isPending}
                      {...form.register("awsAccessKeyId")}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="llm-provider-aws-secret-access-key">
                      Secret Access Key
                    </Label>
                    <SecretInput
                      id="llm-provider-aws-secret-access-key"
                      placeholder="••••••••"
                      disabled={isPending}
                      {...form.register("awsSecretAccessKey")}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="llm-provider-aws-session-token">
                      Session Token{" "}
                      <span className="font-normal text-muted-foreground">
                        (optional)
                      </span>
                    </Label>
                    <SecretInput
                      id="llm-provider-aws-session-token"
                      placeholder="Required for temporary credentials (STS / AssumeRole)"
                      disabled={isPending}
                      {...form.register("awsSessionToken")}
                    />
                  </div>
                  {showConsoleLink && (
                    <p className="text-xs text-muted-foreground">
                      Manage IAM credentials in the{" "}
                      <Link
                        href="https://console.aws.amazon.com/iam/home#/users"
                        target="_blank"
                        rel="noopener noreferrer"
                        className="underline hover:text-foreground"
                      >
                        AWS IAM Console
                      </Link>
                      .
                    </p>
                  )}
                </div>
              )}
            </div>
          }

          {/* A saved key answers "who can reach this" from its own grant
            policy, so editing one shows the policy. */}
          {!hideScopeAndPrimary &&
            !hidePermissions &&
            !isSubscriptionFlow &&
            existingKey?.id && (
              <ResourceAccessSection
                resource="llmProviderApiKey"
                id={existingKey.id}
                labels={existingKey.labels}
              />
            )}

          {/* SPDX-SnippetBegin
            SPDX-SnippetCopyrightText: 2026 Archestra Inc.
            SPDX-License-Identifier: LicenseRef-Archestra-Enterprise */}
          {!hideScopeAndPrimary &&
            !hidePermissions &&
            !isPerUserCredential &&
            !existingKey?.id &&
            shared && (
              <ResourceAccessSection
                resource="llmProviderApiKey"
                grants={form.watch("initialGrants") ?? []}
                onGrantsChange={(grants) =>
                  form.setValue("initialGrants", grants, {
                    shouldDirty: true,
                  })
                }
              />
            )}
          {/* SPDX-SnippetEnd */}

          {/* Region is a primary Bedrock field, not an advanced one: AWS enables
            models per region, so a key is unusable until it points at the right
            one. The endpoint it writes lives under Advanced below. */}
          {!isSubscriptionFlow && isBedrock && (
            <div className="space-y-2">
              <Label htmlFor="llm-provider-api-key-bedrock-region">
                Region
              </Label>
              <FieldDescription>
                The AWS region to send {providerLabel} requests to. Models are
                enabled per region, so pick the one where your models are
                available.
              </FieldDescription>
              <Select
                value={bedrockRegion}
                onValueChange={(region) =>
                  form.setValue("baseUrl", bedrockRuntimeBaseUrl(region), {
                    shouldDirty: true,
                  })
                }
                disabled={isPending}
              >
                <SelectTrigger id="llm-provider-api-key-bedrock-region">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {BEDROCK_REGIONS.map(({ id, label }) => (
                    <SelectItem key={id} value={id}>
                      {label} — {id}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {hasUnresolvedBedrockRegion && (
                <p className="text-xs text-amber-600 dark:text-amber-500">
                  The custom endpoint in Advanced carries no recognizable
                  region, so requests will run against{" "}
                  <code>{DEFAULT_BEDROCK_REGION}</code>. Use a{" "}
                  <code>bedrock-runtime.&lt;region&gt;.amazonaws.com</code>{" "}
                  endpoint to pin a different one.
                </p>
              )}
            </div>
          )}

          {!isSubscriptionFlow && showBaseUrlUpFront && baseUrlField}
        </div>
        {beforeAdvanced}
        {progressive
          ? (hasAdvancedSettings || (existingKey && hasLabelsEditor)) && (
              <AdvancedSection>{advancedFields}</AdvancedSection>
            )
          : advancedFields}
      </div>
    </div>
  );
}
