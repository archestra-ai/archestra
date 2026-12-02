// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

"use client";

import {
  type archestraApiTypes,
  BM25_B_DEFAULT,
  BM25_B_MAX,
  BM25_B_MIN,
  BM25_K1_DEFAULT,
  BM25_K1_MAX,
  BM25_K1_MIN,
  CONNECTOR_TYPE_LABELS,
  type ConnectorType,
  type ContextualRetrievalMode,
  DocsPage,
  getDocsUrl,
  isProviderApiKeyOptional,
  nativeEmbeddingDimensions,
  OCR_PDF_INPUT_PROVIDERS,
} from "@archestra/shared";
import { formatDistanceToNow } from "date-fns/formatDistanceToNow";
import {
  AlertCircle,
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Info,
  Loader2,
  Lock,
  Plus,
  Trash2,
  Zap,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import {
  EmbeddingModelImageSupportNotice,
  embeddingModelSupportsImages,
} from "@/app/knowledge/_parts/embedding-model-image-support-notice";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import { DeleteConfirmDialog } from "@/components/delete-confirm-dialog";
import { ExternalDocsLink } from "@/components/external-docs-link";
import { FormDialog } from "@/components/form-dialog";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import {
  LLM_PROVIDER_API_KEY_PLACEHOLDER,
  LlmProviderApiKeyForm,
  type LlmProviderApiKeyFormValues,
  PROVIDER_CONFIG,
} from "@/components/llm-provider-api-key-form";
import { LoadingWrapper } from "@/components/loading";
import { QueryLoadError } from "@/components/query-load-error";
import { WithPermissions } from "@/components/roles/with-permissions";
import { IntegrationAvailabilitySection } from "@/components/settings/integration-availability-section";
import {
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
} from "@/components/settings/settings-block";
import { SmallTeamTierBanner } from "@/components/small-team-tier-banner";
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from "@/components/ui/accordion";
import { Button } from "@/components/ui/button";
import {
  DialogBody,
  DialogForm,
  DialogStickyFooter,
} from "@/components/ui/dialog";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { LinkifiedText } from "@/components/ui/linkified-text";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Separator } from "@/components/ui/separator";
import { useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import {
  useEmbeddingModels,
  useLlmModels,
  useModelsWithApiKeys,
} from "@/lib/llm-models.query";
import {
  useAvailableLlmProviderApiKeys,
  useCreateLlmProviderApiKey,
} from "@/lib/llm-provider-api-keys.query";
import {
  useDropEmbeddingConfig,
  useKeywordRankingStatus,
  useOrganization,
  useTestEmbeddingConnection,
  useTestOcrConnection,
  useTestRerankerConnection,
  useUpdateKnowledgeSettings,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import {
  embeddingDimensionsLabel,
  embeddingOptionCapabilities,
} from "./embedding-model-option";
import {
  type ConnectionStatus,
  type SectionStatus,
  saveResultStatuses,
} from "./knowledge-validation";

const DEFAULT_FORM_VALUES: LlmProviderApiKeyFormValues = {
  name: "",
  provider: "openai",
  apiKey: null,
  baseUrl: null,
  inferenceBaseUrl: null,
  extraHeaders: [],
  // An organization embedding/reranking key belongs to no one.
  shared: true,

  isPrimary: true,
  bedrockAuthMethod: "api-key",
  awsAccessKeyId: null,
  awsSecretAccessKey: null,
  awsSessionToken: null,
  authMethod: "api-key",
};

const EMBEDDING_DEFAULT_FORM_VALUES: LlmProviderApiKeyFormValues = {
  ...DEFAULT_FORM_VALUES,
};
const KNOWLEDGE_MODEL_POPOVER_CLASS =
  "w-max min-w-[var(--radix-popover-trigger-width)] max-w-[min(32rem,calc(100vw-2rem))]";
const KNOWLEDGE_MODEL_POPOVER_LIST_CLASS =
  "max-h-[min(220px,calc(var(--radix-popover-content-available-height)-3rem))]";

/** A BM25 factor input's text as a number; empty is "no value" (the default). */
function parseFactor(text: string): number | null {
  return text.trim() === "" ? null : Number(text);
}

// Static highlight for the next incomplete setup step. A still ring guides the
// eye without the constant blinking of `animate-pulse`.
const SETUP_HIGHLIGHT_CLASS = "ring-2 ring-primary/50";

function CardRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="grid gap-2 sm:grid-cols-[9rem_minmax(0,1fr)] sm:items-center sm:gap-4">
      <Label className="text-sm text-muted-foreground">{label}</Label>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function AddApiKeyDialog({
  open,
  onOpenChange,
  forEmbedding = false,
  onCreated,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  forEmbedding?: boolean;
  /** Called with the id of the key this dialog created. */
  onCreated?: (keyId: string) => void;
}) {
  const createMutation = useCreateLlmProviderApiKey();

  const azureOpenAiEntraIdEnabled = useFeature("azureOpenAiEntraIdEnabled");
  const anthropicKeylessAuthEnabled = useFeature("anthropicKeylessAuthEnabled");
  const bedrockIamAuthEnabled = useFeature("bedrockIamAuthEnabled");
  const geminiVertexAiEnabled = useFeature("geminiVertexAiEnabled");

  const defaults = forEmbedding
    ? EMBEDDING_DEFAULT_FORM_VALUES
    : DEFAULT_FORM_VALUES;

  const form = useForm<LlmProviderApiKeyFormValues>({
    defaultValues: defaults,
  });

  useEffect(() => {
    if (open) {
      form.reset(defaults);
    }
  }, [open, form, defaults]);

  const formValues = form.watch();
  const isValid =
    formValues.apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER &&
    formValues.name &&
    (isProviderApiKeyOptional({
      provider: formValues.provider,
      azureEntraIdEnabled: azureOpenAiEntraIdEnabled === true,
      anthropicKeylessAuthEnabled: anthropicKeylessAuthEnabled === true,
    }) ||
      formValues.apiKey);

  const handleCreate = form.handleSubmit(async (values) => {
    const isBedrockSigV4 =
      values.provider === "bedrock" && values.bedrockAuthMethod === "sigv4";
    try {
      const created = await createMutation.mutateAsync({
        name: values.name,
        provider: values.provider,
        apiKey: isBedrockSigV4 ? undefined : values.apiKey || undefined,
        baseUrl: values.baseUrl || undefined,
        inferenceBaseUrl: values.inferenceBaseUrl || undefined,
        shared: true,
        isPrimary: values.isPrimary,

        awsAccessKeyId: isBedrockSigV4
          ? values.awsAccessKeyId || undefined
          : undefined,
        awsSecretAccessKey: isBedrockSigV4
          ? values.awsSecretAccessKey || undefined
          : undefined,
        awsSessionToken: isBedrockSigV4
          ? values.awsSessionToken || undefined
          : undefined,
      });
      if (created?.id) onCreated?.(created.id);
      onOpenChange(false);
    } catch {
      // Error handled by mutation
    }
  });

  return (
    <FormDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Add LLM Provider Key"
      description={
        forEmbedding
          ? "Add an API key for knowledge base embeddings."
          : "Add an LLM provider API key for knowledge base reranking."
      }
      size="small"
    >
      <DialogForm
        onSubmit={handleCreate}
        className="flex min-h-0 flex-1 flex-col"
      >
        <DialogBody className="space-y-4">
          <LlmProviderApiKeyForm
            mode="full"
            showConsoleLink={false}
            form={form}
            isPending={createMutation.isPending}
            bedrockIamAuthEnabled={bedrockIamAuthEnabled}
            geminiVertexAiEnabled={geminiVertexAiEnabled}
            hideScopeAndPrimary
            forEmbedding={forEmbedding}
            allowPersonalSubscriptions={false}
          />
        </DialogBody>
        <DialogStickyFooter className="mt-0">
          <Button
            type="button"
            variant="outline"
            onClick={() => onOpenChange(false)}
          >
            Cancel
          </Button>
          <Button type="submit" disabled={!isValid || createMutation.isPending}>
            {createMutation.isPending && (
              <Loader2 className="h-4 w-4 animate-spin" />
            )}
            <span>Test & create</span>
          </Button>
        </DialogStickyFooter>
      </DialogForm>
    </FormDialog>
  );
}

function ApiKeySelector({
  value,
  onChange,
  disabled,
  forEmbedding,
  label,
  pulse,
  allowedKeyIds,
  selectAddedKey = true,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
  forEmbedding?: boolean;
  label: string;
  pulse?: boolean;
  allowedKeyIds?: Set<string>;
  /**
   * Select the key the admin adds through this selector's own dialog, as the
   * next step of what they started. Document OCR passes false and leaves the
   * choice to the admin.
   */
  selectAddedKey?: boolean;
}) {
  const { data: apiKeys, isPending } = useAvailableLlmProviderApiKeys();
  const [showAddDialog, setShowAddDialog] = useState(false);
  const [apiKeySelectorOpen, setApiKeySelectorOpen] = useState(false);
  const [addedKeyId, setAddedKeyId] = useState<string | null>(null);

  const allKeys = apiKeys ?? [];
  // Knowledge connections run outside the LLM proxy, so personal subscription
  // credentials (ChatGPT, X Premium, Copilot, …) cannot be used here — the
  // backend rejects them on connect. Only offer ordinary shareable API keys.
  const organizationKeys = allKeys.filter(
    (key) => !isPersonalSubscription(key),
  );
  const keys = allowedKeyIds
    ? organizationKeys.filter((k) => allowedKeyIds.has(k.id))
    : organizationKeys;
  const hasKeys = keys.length > 0;

  // The key added in this selector's dialog is selected once the list offers
  // it. Only that key: counting the list instead (0 → N keys) also fires when
  // the list fills late on a page load, which selected a key nobody chose.
  const addedKeyIsOffered =
    addedKeyId !== null && keys.some((key) => key.id === addedKeyId);
  useEffect(() => {
    if (!addedKeyId || !addedKeyIsOffered) return;
    setAddedKeyId(null);
    if (!value) onChange(addedKeyId);
  }, [addedKeyId, addedKeyIsOffered, value, onChange]);

  if (isPending) {
    return null;
  }

  if (!hasKeys) {
    return (
      <div className="space-y-2">
        {!disabled && (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              className={cn(pulse && SETUP_HIGHLIGHT_CLASS)}
              onClick={() => setShowAddDialog(true)}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add LLM Provider Key
            </Button>
            <AddApiKeyDialog
              open={showAddDialog}
              onOpenChange={setShowAddDialog}
              forEmbedding={forEmbedding}
              onCreated={selectAddedKey ? setAddedKeyId : undefined}
            />
          </>
        )}
      </div>
    );
  }

  return (
    <LlmProviderApiKeyDropdown
      availableKeys={keys}
      selectedApiKeyId={value}
      disabled={disabled}
      open={apiKeySelectorOpen}
      onOpenChange={setApiKeySelectorOpen}
      onSelectKey={(keyId) => {
        onChange(keyId);
        setApiKeySelectorOpen(false);
      }}
      triggerVariant="select"
      triggerClassName={cn("w-full", pulse && SETUP_HIGHLIGHT_CLASS)}
      popoverClassName="w-[var(--radix-popover-trigger-width)]"
      emptyTriggerLabel={`Select ${label}...`}
    />
  );
}

function RerankerModelSelector({
  value,
  onChange,
  disabled,
  selectedKeyId,
  pulse,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
  selectedKeyId: string | null;
  pulse?: boolean;
}) {
  const { data: apiKeys } = useAvailableLlmProviderApiKeys();
  const { data: allModels, isPending: modelsLoading } = useLlmModels();

  const selectedProvider = useMemo(() => {
    if (!selectedKeyId || !apiKeys) return null;
    return apiKeys.find((k) => k.id === selectedKeyId)?.provider ?? null;
  }, [selectedKeyId, apiKeys]);

  const models = useMemo(() => {
    if (!allModels || !selectedProvider) return [];
    return allModels.filter((m) => m.provider === selectedProvider);
  }, [allModels, selectedProvider]);

  if (!selectedKeyId) {
    return (
      <LlmModelSearchableSelect
        value=""
        onValueChange={() => {}}
        placeholder="Select a reranker API key first..."
        options={[]}
        className={cn("w-full")}
        disabled
      />
    );
  }

  if (modelsLoading) {
    return null;
  }

  const rerankerItems = models.map((model) => ({
    value: model.id,
    model: model.displayName ?? model.id,
    modelId: model.id,
    provider: model.provider,
    description: model.displayName === model.id ? undefined : model.id,
    capabilities: model.capabilities,
    isFree: model.isFree,
    isBest: model.isBest,
  }));

  return (
    <LlmModelSearchableSelect
      value={value ?? ""}
      onValueChange={(v) => onChange(v || null)}
      options={rerankerItems}
      placeholder="Select reranking model..."
      className={cn("w-full", pulse && SETUP_HIGHLIGHT_CLASS)}
      popoverContentClassName={KNOWLEDGE_MODEL_POPOVER_CLASS}
      popoverListClassName={KNOWLEDGE_MODEL_POPOVER_LIST_CLASS}
      popoverSide="bottom"
      popoverAlign="end"
      truncateOptionLabels={false}
      disabled={disabled}
    />
  );
}

function OcrModelSelector({
  value,
  onChange,
  disabled,
  selectedKeyId,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  disabled: boolean;
  selectedKeyId: string | null;
}) {
  const { data: apiKeys } = useAvailableLlmProviderApiKeys();
  const { data: allModels, isPending: modelsLoading } = useLlmModels();

  const selectedProvider = useMemo(() => {
    if (!selectedKeyId || !apiKeys) return null;
    return apiKeys.find((k) => k.id === selectedKeyId)?.provider ?? null;
  }, [selectedKeyId, apiKeys]);

  const models = useMemo(() => {
    if (!allModels || !selectedProvider) return [];
    return allModels.filter((m) => {
      if (m.provider !== selectedProvider) return false;
      // Vision-capable models only. Modality metadata is advisory: a model
      // with none (a custom endpoint) stays selectable — the save probe sends
      // a real PDF page and is the actual gate.
      if (!m.capabilities?.inputModalities) return true;
      return (
        m.capabilities.inputModalities.includes("pdf") ||
        m.capabilities.inputModalities.includes("image")
      );
    });
  }, [allModels, selectedProvider]);

  if (!selectedKeyId) {
    return (
      <LlmModelSearchableSelect
        value=""
        onValueChange={() => {}}
        placeholder="Select an OCR API key first..."
        options={[]}
        className={cn("w-full")}
        disabled
      />
    );
  }

  if (modelsLoading) {
    return null;
  }

  return (
    <LlmModelSearchableSelect
      value={value ?? ""}
      onValueChange={(v) => onChange(v || null)}
      options={models.map((model) => ({
        value: model.id,
        model: model.displayName ?? model.id,
        modelId: model.id,
        provider: model.provider,
        description: model.displayName === model.id ? undefined : model.id,
        capabilities: model.capabilities,
        isFree: model.isFree,
        isBest: model.isBest,
      }))}
      placeholder="Select vision model..."
      searchPlaceholder="Search vision models..."
      emptyMessage="No vision-capable models for this key's provider. Mark a model as reading images or PDFs under Model Providers > Models."
      className={cn("w-full")}
      popoverContentClassName={KNOWLEDGE_MODEL_POPOVER_CLASS}
      popoverListClassName={KNOWLEDGE_MODEL_POPOVER_LIST_CLASS}
      popoverSide="bottom"
      popoverAlign="end"
      truncateOptionLabels={false}
      disabled={disabled}
    />
  );
}

/**
 * Determine which setup step needs attention for a section.
 * Returns the step that should pulse, or null if setup is complete.
 */
function useSetupStep({
  selectedKeyId,
  selectedModel,
  hasSelectableKeys,
}: {
  selectedKeyId: string | null;
  selectedModel: string | null;
  hasSelectableKeys: boolean;
}): "add-key" | "select-key" | "select-model" | null {
  if (!hasSelectableKeys) return "add-key";
  if (!selectedKeyId) return "select-key";
  if (!selectedModel) return "select-model";
  return null;
}

function DropEmbeddingConfigDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const dropMutation = useDropEmbeddingConfig();

  const handleDrop = async () => {
    await dropMutation.mutateAsync();
    onOpenChange(false);
  };

  return (
    <DeleteConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Drop embedding configuration?"
      description="This deletes all embedded documents. Connectors and knowledge bases are preserved — the next sync will re-ingest everything with the new embedding model."
      isPending={dropMutation.isPending}
      onConfirm={handleDrop}
      confirmLabel="Drop"
      pendingLabel="Dropping..."
    />
  );
}

function TestConnectionIcon({ status }: { status: ConnectionStatus }) {
  if (status === "testing") {
    return <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />;
  }
  if (status === "connected") {
    return (
      <CheckCircle2
        className="h-3.5 w-3.5 text-green-600 dark:text-green-400"
        aria-hidden="true"
      />
    );
  }
  return <Zap className="h-3.5 w-3.5" aria-hidden="true" />;
}

/**
 * Where BM25 keyword ranking stands, compact enough to sit right-aligned on
 * the "Keyword ranking" heading line. BM25 scores from corpus statistics
 * rebuilt in the background, so until the first build — or for documents
 * first indexed since the last one — keyword search ranks with PostgreSQL's
 * built-in ranking. This answers "is it ready, and if not, when?" in one
 * glanceable phrase; `keywordRankingStatusNote` holds the consequence, which
 * the section shows as text of its own.
 */
function KeywordRankingStatusLine({
  status,
}: {
  status: archestraApiTypes.GetKeywordRankingStatusResponses["200"];
}) {
  const line = (
    icon: React.ReactNode,
    text: React.ReactNode,
    options?: { tone?: "muted" | "destructive" },
  ) => (
    // <output> is the semantic live region: announced when the poll moves the
    // state on, rather than changing silently under a screen reader mid-page.
    <output
      className={cn(
        "flex items-center gap-1.5 text-xs",
        options?.tone === "destructive"
          ? "text-destructive"
          : "text-muted-foreground",
      )}
    >
      {icon}
      <span>{text}</span>
    </output>
  );

  if (status.refreshing) {
    return line(
      <Loader2 className="size-3.5 shrink-0 animate-spin" />,
      <span>Updating statistics…</span>,
    );
  }
  // Before the failure branch: a rebuild covers the whole deployment, so an
  // organization with nothing indexed would otherwise be shown a failure that
  // has nothing to do with it.
  if (status.status === "no_documents") {
    return line(
      <Info className="size-3.5 shrink-0" />,
      <span>No documents indexed yet</span>,
    );
  }
  if (status.lastRefreshFailed) {
    return line(
      <AlertCircle className="size-3.5 shrink-0" />,
      <span>
        <span>Statistics update failed</span>
        {status.nextRefreshAt ? (
          <span> · retrying {inFromNow(status.nextRefreshAt)}</span>
        ) : null}
      </span>,
      { tone: "destructive" },
    );
  }
  if (status.status === "pending") {
    return line(
      <Clock className="size-3.5 shrink-0 text-amber-600 dark:text-amber-500" />,
      <span>
        <span>Building statistics</span>
        {status.nextRefreshAt ? (
          <span> · ready {inFromNow(status.nextRefreshAt)}</span>
        ) : null}
      </span>,
    );
  }
  return line(
    <CheckCircle2 className="size-3.5 shrink-0 text-green-600 dark:text-green-400" />,
    <span>
      <span>Ready</span>
      {status.lastRefreshedAt ? (
        <span>
          {" "}
          · statistics refreshed{" "}
          {formatDistanceToNow(new Date(status.lastRefreshedAt), {
            addSuffix: true,
          })}
        </span>
      ) : null}
    </span>,
  );
}

/**
 * What the status means for searches, for the states that need saying. It is
 * shown as text under the section's description: a `title` attribute reaches
 * neither a keyboard nor a touch screen. The branches follow
 * `KeywordRankingStatusLine`.
 */
function keywordRankingStatusNote(
  status: archestraApiTypes.GetKeywordRankingStatusResponses["200"],
): string | null {
  if (status.refreshing) return null;
  if (status.status === "no_documents") {
    return "Ranking statistics build after the first sync indexes documents.";
  }
  if (status.lastRefreshFailed) {
    return "The last rebuild of the ranking statistics did not finish. Searches keep using the statistics from the last successful one; the server logs carry the error.";
  }
  if (status.status === "pending") {
    return "Documents indexed since the last statistics update rank with PostgreSQL's built-in ranking until the next one.";
  }
  return null;
}

/**
 * "in 40 minutes" for a future time, "shortly" for one already past.
 *
 * The timestamp says when the rebuild is DUE, and a backed-up queue can leave
 * it behind. date-fns renders anything not strictly in the future with an
 * "ago" suffix — including a timestamp clamped to the present — so a late
 * rebuild would read "ready less than a minute ago", the opposite of what the
 * line means.
 */
function inFromNow(timestamp: string): string {
  const due = new Date(timestamp);
  if (due.getTime() <= Date.now()) return "shortly";
  return formatDistanceToNow(due, { addSuffix: true });
}

/**
 * What a section has to tell the admin, the same way in all three: the reason
 * its last test or save failed (the server's sentence, with links clickable),
 * or what is still missing while a key and a model are not both chosen.
 */
function KnowledgeSectionNotice({
  status,
  incomplete,
  missing,
}: {
  status: SectionStatus;
  incomplete: boolean;
  /** What to do about a half-filled pair. */
  missing: string;
}) {
  if (status.status === "failed" && status.error) {
    return (
      <InlineNotice variant="error" className="sm:ml-40">
        <AlertCircle />
        <InlineNoticeText className="break-words">
          <LinkifiedText>{status.error}</LinkifiedText>
        </InlineNoticeText>
      </InlineNotice>
    );
  }
  if (!incomplete) return null;
  return (
    <InlineNotice variant="neutral" className="sm:ml-40">
      <Info />
      <InlineNoticeText>{missing}</InlineNoticeText>
    </InlineNotice>
  );
}

/** The sentence under a pair with one half missing: what to choose to save it. */
function missingHalf({
  keyId,
  what,
  orClear,
}: {
  keyId: string | null;
  /** The pair with its article: "an embedding", "a reranking", "an OCR". */
  what: string;
  /** The section's own button that empties the pair, when it has one. */
  orClear?: string;
}): string {
  const choose = keyId
    ? `Select ${what} model to save this key`
    : `Select ${what} API key to save this model`;
  return orClear
    ? `${choose}, or use "${orClear}".`
    : `${choose}, or press Cancel.`;
}

/**
 * A section's saved key and model as the page treats them. A model counts
 * only together with its key: deleting a provider key leaves the model's name
 * stored without one, and the embedding column holds a name on organizations
 * that never chose a model. Neither is a choice the admin made, so the page
 * shows an empty pair and does not ask to complete it.
 */
function storedPair(
  keyId: string | null | undefined,
  model: string | null | undefined,
): { keyId: string | null; model: string | null } {
  return keyId ? { keyId, model: model ?? null } : { keyId: null, model: null };
}

function KnowledgeSettingsContent() {
  const { data: organization, isPending } = useOrganization();
  const { data: session } = useSession();
  const {
    data: apiKeys,
    isPending: areApiKeysPending,
    isLoadingError: isApiKeysLoadError,
    refetch: refetchApiKeys,
  } = useAvailableLlmProviderApiKeys({ toastOnError: false });
  const updateKnowledgeSettings = useUpdateKnowledgeSettings(
    "Knowledge settings updated",
    "Failed to update knowledge settings",
  );
  const testConnection = useTestEmbeddingConnection();
  const { data: keywordRankingStatus } = useKeywordRankingStatus();
  const testRerankerConnection = useTestRerankerConnection();
  const testOcrConnection = useTestOcrConnection();
  const [showDropDialog, setShowDropDialog] = useState(false);

  // Per-section connection status (the pill + inline reason on each card).
  const [embeddingStatus, setEmbeddingStatus] = useState<SectionStatus>({
    status: "untested",
    error: null,
  });
  const [rerankerStatus, setRerankerStatus] = useState<SectionStatus>({
    status: "untested",
    error: null,
  });
  const [ocrStatus, setOcrStatus] = useState<SectionStatus>({
    status: "untested",
    error: null,
  });

  const [embeddingModel, setEmbeddingModel] = useState<string | null>(null);
  const [embeddingChatApiKeyId, setEmbeddingChatApiKeyId] = useState<
    string | null
  >(null);
  const [rerankerChatApiKeyId, setRerankerChatApiKeyId] = useState<
    string | null
  >(null);
  const [rerankerModel, setRerankerModel] = useState<string | null>(null);
  const [ocrChatApiKeyId, setOcrChatApiKeyId] = useState<string | null>(null);
  const [ocrModel, setOcrModel] = useState<string | null>(null);
  const [contextualRetrievalMode, setContextualRetrievalMode] =
    useState<ContextualRetrievalMode | null>(null);
  // BM25 factors, as the text the inputs show. The deployment default is shown
  // as a value like any other; a value equal to it is saved as "inherit"
  // (null), so an organization that never strays from the default follows it
  // if it changes.
  // null = the admin has not touched the field, so it shows whatever is in
  // effect (the organization's override, else the deployment default). Keeping
  // "untouched" distinct from a typed value is what stops a late-arriving
  // config or organization refetch from overwriting an edit in progress, and
  // what makes an emptied field fall back to the SAVED value rather than
  // silently proposing to clear the override.
  const [bm25K1Text, setBm25K1Text] = useState<string | null>(null);
  const [bm25BText, setBm25BText] = useState<string | null>(null);
  const kbBm25DefaultK1 = useFeature("kbBm25DefaultK1");
  const kbBm25DefaultB = useFeature("kbBm25DefaultB");
  const kbContextualRetrievalDefaultMode = useFeature(
    "kbContextualRetrievalDefaultMode",
  );
  const bm25DefaultK1 =
    typeof kbBm25DefaultK1 === "number" ? kbBm25DefaultK1 : BM25_K1_DEFAULT;
  const bm25DefaultB =
    typeof kbBm25DefaultB === "number" ? kbBm25DefaultB : BM25_B_DEFAULT;
  const contextualRetrievalDefaultMode =
    typeof kbContextualRetrievalDefaultMode === "string"
      ? kbContextualRetrievalDefaultMode
      : "disabled";

  const { data: embeddingModels } = useEmbeddingModels(embeddingChatApiKeyId);
  // Embedding models only, to find the keys that can embed.
  const embeddingCatalog = useModelsWithApiKeys({
    toastOnError: false,
    embedding: true,
    includeAssignments: false,
  });
  // The selected key's models, to describe the selected model.
  const selectedKeyCatalog = useModelsWithApiKeys({
    toastOnError: false,
    enabled: !!embeddingChatApiKeyId,
    apiKeyIds: embeddingChatApiKeyId ? [embeddingChatApiKeyId] : undefined,
    includeAssignments: false,
  });
  const isModelsWithApiKeysLoadError =
    embeddingCatalog.isLoadingError || selectedKeyCatalog.isLoadingError;
  const refetchModelsWithApiKeys = () => {
    embeddingCatalog.refetch();
    if (embeddingChatApiKeyId) selectedKeyCatalog.refetch();
  };
  const embeddingModelsWithApiKeys = embeddingCatalog.data;
  const embeddingCapableKeyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const model of embeddingModelsWithApiKeys ?? []) {
      if (model.embeddingDimensions == null) continue;
      for (const key of model.apiKeys) {
        // Dimensioned models are not sufficient on their own: `ollama-native`
        // syncs them (it shares the `/api/show` enrichment) but has no
        // embedding adapter, so offering its key here is a dead end that fails
        // the save probe with a 400. The add-key path already declares this via
        // `supportsEmbeddings: false`; honour the same signal when picking an
        // existing key.
        const providerConfig =
          PROVIDER_CONFIG[key.provider as keyof typeof PROVIDER_CONFIG];
        if (providerConfig?.supportsEmbeddings === false) continue;
        ids.add(key.id);
      }
    }
    return ids;
  }, [embeddingModelsWithApiKeys]);
  // OCR can only run on transports verified to forward PDF file parts.
  const ocrCapableKeyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const key of apiKeys ?? []) {
      if (
        OCR_PDF_INPUT_PROVIDERS.includes(
          key.provider as (typeof OCR_PDF_INPUT_PROVIDERS)[number],
        )
      ) {
        ids.add(key.id);
      }
    }
    return ids;
  }, [apiKeys]);
  const selectedEmbeddingApiKey = useMemo(
    () =>
      apiKeys?.find((apiKey) => apiKey.id === embeddingChatApiKeyId) ?? null,
    [apiKeys, embeddingChatApiKeyId],
  );
  const selectedEmbeddingModel = useMemo(
    () => embeddingModels?.find((model) => model.id === embeddingModel) ?? null,
    [embeddingModels, embeddingModel],
  );
  const selectedEmbeddingCatalogModel =
    selectedKeyCatalog.data?.find(
      (model) =>
        model.modelId === embeddingModel &&
        model.apiKeys.some((apiKey) => apiKey.id === embeddingChatApiKeyId),
    ) ?? null;
  const selectedEmbeddingProvider =
    selectedEmbeddingApiKey?.provider ??
    selectedEmbeddingModel?.provider ??
    null;
  const selectedEmbeddingNativeDimensions = selectedEmbeddingModel
    ? nativeEmbeddingDimensions({
        provider: selectedEmbeddingModel.provider,
        modelId: selectedEmbeddingModel.id,
      })
    : null;
  const embeddingEmptyMessage = selectedEmbeddingApiKey
    ? `No embedding models detected for "${selectedEmbeddingApiKey.name}".`
    : "Select an embedding API key first.";
  const noticeDismissalScope =
    organization?.id && session?.user.id
      ? `${organization.id}:${session.user.id}`
      : null;

  useEffect(() => {
    if (organization) {
      const embedding = storedPair(
        organization.embeddingChatApiKeyId,
        organization.embeddingModel,
      );
      const reranker = storedPair(
        organization.rerankerChatApiKeyId,
        organization.rerankerModel,
      );
      const ocr = storedPair(
        organization.ocrChatApiKeyId,
        organization.ocrModel,
      );
      setEmbeddingChatApiKeyId(embedding.keyId);
      setEmbeddingModel(embedding.model);
      setRerankerChatApiKeyId(reranker.keyId);
      setRerankerModel(reranker.model);
      setOcrChatApiKeyId(ocr.keyId);
      setOcrModel(ocr.model);
      setContextualRetrievalMode(
        organization.kbContextualRetrievalMode ??
          contextualRetrievalDefaultMode,
      );
    }
  }, [organization, contextualRetrievalDefaultMode]);

  // The factors are re-seeded only when the SAVED values move, not on every
  // organization object. Other sections of this page (Available connectors,
  // for one) write the organization into the query cache when they save, and
  // keying this on the object identity would drop whatever the admin had
  // typed here in the meantime.
  const savedBm25K1 = organization?.kbBm25K1 ?? null;
  const savedBm25B = organization?.kbBm25B ?? null;
  useEffect(() => {
    setBm25K1Text(null);
    setBm25BText(null);
  }, [savedBm25K1, savedBm25B]);

  // Changing a section's key/model invalidates its last connection result.
  useEffect(() => {
    setEmbeddingStatus({ status: "untested", error: null });
  }, [embeddingChatApiKeyId, embeddingModel]);
  useEffect(() => {
    setRerankerStatus({ status: "untested", error: null });
  }, [rerankerChatApiKeyId, rerankerModel]);
  useEffect(() => {
    setOcrStatus({ status: "untested", error: null });
  }, [ocrChatApiKeyId, ocrModel]);

  // A stable signature of each section's current config. An in-flight test or
  // save captures the signature it ran against and only applies its result if
  // the signature still matches — so a result that resolves after the user
  // changed the key/model (or cleared it) isn't attributed to the new config.
  const embeddingConfigSig = `${embeddingChatApiKeyId ?? ""}|${embeddingModel ?? ""}`;
  const rerankerConfigSig = `${rerankerChatApiKeyId ?? ""}|${rerankerModel ?? ""}`;
  const ocrConfigSig = `${ocrChatApiKeyId ?? ""}|${ocrModel ?? ""}`;
  const embeddingConfigSigRef = useRef(embeddingConfigSig);
  const rerankerConfigSigRef = useRef(rerankerConfigSig);
  const ocrConfigSigRef = useRef(ocrConfigSig);
  // Sync the refs during render (not in an effect): the value is derived purely
  // from committed state, so writing it here keeps the ref in lock-step with the
  // current config. An effect would lag by a commit, leaving a window where an
  // in-flight test/save resolves against a stale signature and applies its result
  // to the just-changed config.
  embeddingConfigSigRef.current = embeddingConfigSig;
  rerankerConfigSigRef.current = rerankerConfigSig;
  ocrConfigSigRef.current = ocrConfigSig;

  const { keyId: serverEmbeddingKeyId, model: serverEmbeddingModel } =
    storedPair(
      organization?.embeddingChatApiKeyId,
      organization?.embeddingModel,
    );
  const { keyId: serverRerankerKeyId, model: serverRerankerModel } = storedPair(
    organization?.rerankerChatApiKeyId,
    organization?.rerankerModel,
  );
  const { keyId: serverOcrKeyId, model: serverOcrModel } = storedPair(
    organization?.ocrChatApiKeyId,
    organization?.ocrModel,
  );
  const serverBm25K1 = organization?.kbBm25K1 ?? bm25DefaultK1;
  const serverBm25B = organization?.kbBm25B ?? bm25DefaultB;
  const serverContextualRetrievalMode =
    organization?.kbContextualRetrievalMode ?? contextualRetrievalDefaultMode;
  const effectiveContextualRetrievalMode =
    contextualRetrievalMode ?? serverContextualRetrievalMode;
  // What the inputs show: the edit if there is one, else what is in effect.
  const bm25K1Value = bm25K1Text ?? String(serverBm25K1);
  const bm25BValue = bm25BText ?? String(serverBm25B);
  // An empty field is an editing state, not an instruction: it keeps meaning
  // the saved value until something parseable is typed.
  const bm25K1 = parseFactor(bm25K1Value) ?? serverBm25K1;
  const bm25B = parseFactor(bm25BValue) ?? serverBm25B;

  const embeddingChanged =
    embeddingModel !== serverEmbeddingModel ||
    embeddingChatApiKeyId !== serverEmbeddingKeyId;
  const rerankerChanged =
    rerankerChatApiKeyId !== serverRerankerKeyId ||
    rerankerModel !== serverRerankerModel;
  const ocrChanged =
    ocrChatApiKeyId !== serverOcrKeyId || ocrModel !== serverOcrModel;
  const hasChanges =
    embeddingChanged ||
    rerankerChanged ||
    ocrChanged ||
    effectiveContextualRetrievalMode !== serverContextualRetrievalMode ||
    bm25K1 !== serverBm25K1 ||
    bm25B !== serverBm25B;

  // Out-of-range tuning is rejected by the API; hold the save until it is
  // fixed rather than round-tripping to a 400.
  const bm25K1Invalid =
    !Number.isFinite(bm25K1) || bm25K1 < BM25_K1_MIN || bm25K1 > BM25_K1_MAX;
  const bm25BInvalid =
    !Number.isFinite(bm25B) || bm25B < BM25_B_MIN || bm25B > BM25_B_MAX;

  // A pair the admin has edited down to one half cannot be saved: the API
  // refuses it. Hold Save back and say what is missing instead of
  // round-tripping to a 400. A pair nobody touched is never sent, so it never
  // holds back the save of another section.
  const embeddingIncomplete =
    embeddingChanged && !!embeddingChatApiKeyId !== !!embeddingModel;
  const rerankerIncomplete =
    rerankerChanged && !!rerankerChatApiKeyId !== !!rerankerModel;
  const ocrIncomplete = ocrChanged && !!ocrChatApiKeyId !== !!ocrModel;

  // Embedding model is locked once both key and model have been saved
  const isEmbeddingModelLocked =
    !!serverEmbeddingKeyId && !!serverEmbeddingModel;
  const embeddingConfigured = !!embeddingChatApiKeyId && !!embeddingModel;
  const rerankerConfigured = !!rerankerChatApiKeyId && !!rerankerModel;
  const ocrConfigured = !!ocrChatApiKeyId && !!ocrModel;
  const ocrWasEnabled = !!serverOcrKeyId && !!serverOcrModel;
  // A section's connection can be tested whenever it is fully configured —
  // including a locked embedding, to confirm it still works.
  const showEmbeddingFooter = isEmbeddingModelLocked || embeddingConfigured;

  // Check if keys exist for pulsing logic
  const hasApiKeys = useMemo(() => (apiKeys ?? []).length > 0, [apiKeys]);
  const isInitialLoading = isPending || areApiKeysPending;

  const embeddingSetupStep = useSetupStep({
    selectedKeyId: embeddingChatApiKeyId,
    selectedModel: embeddingModel,
    hasSelectableKeys: isInitialLoading ? true : hasApiKeys,
  });

  const rerankerSetupStep = useSetupStep({
    selectedKeyId: rerankerChatApiKeyId,
    selectedModel: rerankerModel,
    hasSelectableKeys: isInitialLoading ? true : hasApiKeys,
  });

  const handleTestEmbedding = async () => {
    if (!embeddingChatApiKeyId || !embeddingModel) return;
    const sig = embeddingConfigSig;
    setEmbeddingStatus({ status: "testing", error: null });
    let next: SectionStatus;
    try {
      const result = await testConnection.mutateAsync({
        embeddingChatApiKeyId,
        embeddingModel,
      });
      next = result.success
        ? { status: "connected", error: null }
        : { status: "failed", error: result.error ?? "Connection failed." };
    } catch {
      next = { status: "failed", error: "Connection test failed." };
    }
    // Drop the result if the config changed while the test was in flight.
    if (embeddingConfigSigRef.current !== sig) return;
    setEmbeddingStatus(next);
  };

  const handleTestReranker = async () => {
    if (!rerankerChatApiKeyId || !rerankerModel) return;
    const sig = rerankerConfigSig;
    setRerankerStatus({ status: "testing", error: null });
    let next: SectionStatus;
    try {
      const result = await testRerankerConnection.mutateAsync({
        rerankerChatApiKeyId,
        rerankerModel,
      });
      next = result.success
        ? { status: "connected", error: null }
        : { status: "failed", error: result.error ?? "Connection failed." };
    } catch {
      next = { status: "failed", error: "Connection test failed." };
    }
    if (rerankerConfigSigRef.current !== sig) return;
    setRerankerStatus(next);
  };

  const handleTestOcr = async () => {
    if (!ocrChatApiKeyId || !ocrModel) return;
    const sig = ocrConfigSig;
    setOcrStatus({ status: "testing", error: null });
    let next: SectionStatus;
    try {
      const result = await testOcrConnection.mutateAsync({
        ocrChatApiKeyId,
        ocrModel,
      });
      next = result.success
        ? { status: "connected", error: null }
        : { status: "failed", error: result.error ?? "Connection failed." };
    } catch {
      next = { status: "failed", error: "Connection test failed." };
    }
    if (ocrConfigSigRef.current !== sig) return;
    setOcrStatus(next);
  };

  const handleSave = async () => {
    // Snapshot what we're validating so a save that resolves after the user
    // edited a section doesn't stamp its result onto the changed config.
    const embeddingSig = embeddingConfigSig;
    const rerankerSig = rerankerConfigSig;
    const ocrSig = ocrConfigSig;
    const savedEmbeddingConfigured = embeddingConfigured;
    const savedRerankerConfigured = rerankerConfigured;
    const savedOcrConfigured = ocrConfigured;
    // Drive each configured section's pill through the save; the checks run
    // server-side and resolve to connected / failed (with the reason) per field.
    if (savedEmbeddingConfigured) {
      setEmbeddingStatus({ status: "testing", error: null });
    }
    if (savedRerankerConfigured) {
      setRerankerStatus({ status: "testing", error: null });
    }
    if (savedOcrConfigured) {
      setOcrStatus({ status: "testing", error: null });
    }
    let saveError: unknown = null;
    try {
      // Only the sections that actually changed. The backend re-validates a
      // section by exercising it — a real embedding call, a real reranker
      // call, a real OCR page — whenever the payload mentions it, so sending
      // every field on every save bills three model calls for a factor edit
      // and lets a section the admin never touched (an expired reranker key,
      // say) fail the save.
      await updateKnowledgeSettings.mutateAsync({
        ...(embeddingChanged && {
          embeddingModel: embeddingModel ?? undefined,
          embeddingChatApiKeyId: embeddingChatApiKeyId ?? null,
        }),
        ...(rerankerChanged && {
          rerankerChatApiKeyId: rerankerChatApiKeyId ?? null,
          rerankerModel: rerankerModel ?? null,
        }),
        ...(ocrChanged && {
          ocrChatApiKeyId: ocrChatApiKeyId ?? null,
          ocrModel: ocrModel ?? null,
        }),
        // Like the factors below: a mode equal to the deployment default is
        // saved as "inherit", so the organization follows that default if it
        // changes.
        ...(effectiveContextualRetrievalMode !==
          serverContextualRetrievalMode && {
          kbContextualRetrievalMode:
            effectiveContextualRetrievalMode === contextualRetrievalDefaultMode
              ? null
              : effectiveContextualRetrievalMode,
        }),
        kbBm25K1: bm25K1 === bm25DefaultK1 ? null : bm25K1,
        kbBm25B: bm25B === bm25DefaultB ? null : bm25B,
      });
    } catch (error) {
      saveError = error;
    }
    const next = saveResultStatuses({
      error: saveError,
      embeddingConfigured: savedEmbeddingConfigured,
      rerankerConfigured: savedRerankerConfigured,
      ocrConfigured: savedOcrConfigured,
    });
    if (embeddingConfigSigRef.current === embeddingSig) {
      setEmbeddingStatus(next.embedding);
    }
    if (rerankerConfigSigRef.current === rerankerSig) {
      setRerankerStatus(next.reranker);
    }
    if (ocrConfigSigRef.current === ocrSig) {
      setOcrStatus(next.ocr);
    }
  };

  const handleCancel = () => {
    setEmbeddingModel(serverEmbeddingModel);
    setEmbeddingChatApiKeyId(serverEmbeddingKeyId);
    setRerankerChatApiKeyId(serverRerankerKeyId);
    setRerankerModel(serverRerankerModel);
    setOcrChatApiKeyId(serverOcrKeyId);
    setOcrModel(serverOcrModel);
    setContextualRetrievalMode(serverContextualRetrievalMode);
    setBm25K1Text(null);
    setBm25BText(null);
  };

  // Clear reranker model when switching provider keys
  const handleRerankerKeyChange = (keyId: string | null) => {
    setRerankerChatApiKeyId(keyId);
    if (keyId !== rerankerChatApiKeyId) {
      setRerankerModel(null);
    }
  };

  const handleOcrKeyChange = (keyId: string | null) => {
    setOcrChatApiKeyId(keyId);
    if (keyId !== ocrChatApiKeyId) {
      setOcrModel(null);
    }
  };

  const isLoadError = isApiKeysLoadError || isModelsWithApiKeysLoadError;
  const keywordRankingNote = keywordRankingStatus
    ? keywordRankingStatusNote(keywordRankingStatus)
    : null;

  if (!isInitialLoading && isLoadError) {
    return (
      <QueryLoadError
        title="Couldn't load your knowledge settings"
        onRetry={() => {
          refetchApiKeys();
          refetchModelsWithApiKeys();
        }}
      />
    );
  }

  return (
    <LoadingWrapper isPending={isInitialLoading} loadingFallback={null}>
      <SettingsSectionStack className="space-y-6 [&>section:not(:first-child)]:border-t [&>section:not(:first-child)]:pt-6">
        <SettingsBlock
          id="embedding-configuration"
          title="Embedding model"
          description={
            <>
              Choose the model that makes documents searchable. Changing it
              later requires re-indexing. Don&apos;t see your model?{" "}
              <Link
                href="/llm/models"
                className="inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline"
              >
                Sync models and configure embedding dimensions
                <ArrowUpRight className="size-3.5" />
              </Link>
            </>
          }
        >
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <div className="flex flex-col gap-4">
                <CardRow label="Key">
                  <ApiKeySelector
                    value={embeddingChatApiKeyId}
                    onChange={setEmbeddingChatApiKeyId}
                    disabled={!hasPermission || isEmbeddingModelLocked}
                    forEmbedding
                    label="embedding API key"
                    allowedKeyIds={embeddingCapableKeyIds}
                    pulse={
                      embeddingSetupStep === "add-key" ||
                      embeddingSetupStep === "select-key"
                    }
                  />
                </CardRow>
                <CardRow label="Model">
                  <LlmModelSearchableSelect
                    value={embeddingModel ?? ""}
                    onValueChange={(v) => setEmbeddingModel(v || null)}
                    options={(embeddingModels ?? []).map((model) => ({
                      value: model.id,
                      model: model.displayName ?? model.id,
                      modelId: model.id,
                      provider: model.provider,
                      description:
                        model.displayName === model.id ? undefined : model.id,
                      capabilities: embeddingOptionCapabilities(
                        model.capabilities,
                      ),
                      contextLengthKind: "input-limit",
                      isFree: model.isFree,
                      isBest: model.isBest,
                      badge: embeddingDimensionsLabel({
                        provider: model.provider,
                        modelId: model.id,
                        dimensions: model.embeddingDimensions,
                      }),
                    }))}
                    placeholder="Select embedding model..."
                    searchPlaceholder="Search embedding models..."
                    emptyMessage={embeddingEmptyMessage}
                    className={cn(
                      "w-full",
                      embeddingSetupStep === "select-model" &&
                        SETUP_HIGHLIGHT_CLASS,
                    )}
                    popoverContentClassName={KNOWLEDGE_MODEL_POPOVER_CLASS}
                    popoverListClassName={KNOWLEDGE_MODEL_POPOVER_LIST_CLASS}
                    popoverSide="bottom"
                    popoverAlign="end"
                    truncateOptionLabels={false}
                    disabled={
                      !hasPermission ||
                      isEmbeddingModelLocked ||
                      !embeddingChatApiKeyId
                    }
                  />
                </CardRow>
                {embeddingModel &&
                  selectedEmbeddingProvider &&
                  noticeDismissalScope && (
                    <EmbeddingModelImageSupportNotice
                      modelId={embeddingModel}
                      provider={selectedEmbeddingProvider}
                      dismissalScope={noticeDismissalScope}
                      supportsImages={
                        selectedEmbeddingCatalogModel
                          ? embeddingModelSupportsImages(
                              selectedEmbeddingCatalogModel,
                            )
                          : null
                      }
                      showSettingsLink={false}
                      className="sm:ml-40"
                    />
                  )}
                {selectedEmbeddingModel?.embeddingDimensions &&
                  selectedEmbeddingNativeDimensions !== null &&
                  selectedEmbeddingNativeDimensions >
                    selectedEmbeddingModel.embeddingDimensions && (
                    <p className="flex items-start gap-2 text-xs text-muted-foreground sm:pl-40">
                      <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>
                        This model produces {selectedEmbeddingNativeDimensions}{" "}
                        dimensions; its vectors are shortened to{" "}
                        {selectedEmbeddingModel.embeddingDimensions}. To keep
                        all of them, change the model&apos;s embedding
                        dimensions under{" "}
                        <Link
                          href="/llm/models"
                          className="text-primary underline-offset-2 hover:underline"
                        >
                          Model Providers &gt; Models
                        </Link>{" "}
                        before the first sync.
                      </span>
                    </p>
                  )}
                <KnowledgeSectionNotice
                  status={embeddingStatus}
                  incomplete={embeddingIncomplete}
                  missing={missingHalf({
                    keyId: embeddingChatApiKeyId,
                    what: "an embedding",
                  })}
                />
                <DropEmbeddingConfigDialog
                  open={showDropDialog}
                  onOpenChange={setShowDropDialog}
                />
              </div>
            )}
          </WithPermissions>
          {showEmbeddingFooter && (
            <div className="mt-4 flex flex-wrap items-center gap-3 border-t pt-3">
              {isEmbeddingModelLocked && (
                <p className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <Lock className="size-3.5 shrink-0" />
                  <span>
                    <span className="font-medium text-foreground">
                      Embedding index locked
                    </span>
                    <span> · Changing models re-embeds documents.</span>
                  </span>
                </p>
              )}
              <WithPermissions
                permissions={{ organizationSettings: ["update"] }}
                noPermissionHandle="tooltip"
              >
                {({ hasPermission }) => (
                  <div className="ml-auto flex shrink-0 items-center justify-end gap-2">
                    {embeddingConfigured && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          !hasPermission || embeddingStatus.status === "testing"
                        }
                        onClick={handleTestEmbedding}
                      >
                        <TestConnectionIcon status={embeddingStatus.status} />
                        Test connection
                      </Button>
                    )}
                    {isEmbeddingModelLocked && (
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        className="text-destructive hover:text-destructive"
                        disabled={!hasPermission}
                        onClick={() => setShowDropDialog(true)}
                      >
                        <Trash2 className="size-3.5" />
                        Drop index
                      </Button>
                    )}
                  </div>
                )}
              </WithPermissions>
            </div>
          )}
        </SettingsBlock>

        <SettingsBlock
          id="search-ranking-configuration"
          title="Search ranking"
          description="Control how search results are ordered and enriched."
        >
          <div className="space-y-5">
            <section
              id="reranking-configuration"
              className="flex flex-col gap-3"
            >
              <div className="space-y-1">
                <h4 className="text-xs font-medium">Reranking</h4>
                <p className="text-xs text-muted-foreground">
                  Use a model to reorder search results by relevance. Optional.{" "}
                  <ExternalDocsLink
                    href={getDocsUrl(
                      DocsPage.PlatformKnowledgeSettings,
                      "reranking",
                    )}
                    className="text-primary hover:underline"
                    showIcon={false}
                  >
                    Learn more.
                  </ExternalDocsLink>
                </p>
              </div>
              <WithPermissions
                permissions={{ organizationSettings: ["update"] }}
                noPermissionHandle="tooltip"
              >
                {({ hasPermission }) => (
                  <div className="flex flex-col gap-4">
                    <CardRow label="Key">
                      <ApiKeySelector
                        value={rerankerChatApiKeyId}
                        onChange={handleRerankerKeyChange}
                        disabled={!hasPermission}
                        label="reranker API key"
                        pulse={
                          !embeddingSetupStep &&
                          (rerankerSetupStep === "add-key" ||
                            rerankerSetupStep === "select-key")
                        }
                      />
                    </CardRow>
                    <CardRow label="Model">
                      <RerankerModelSelector
                        value={rerankerModel}
                        onChange={setRerankerModel}
                        disabled={!hasPermission}
                        selectedKeyId={rerankerChatApiKeyId}
                        pulse={
                          !embeddingSetupStep &&
                          rerankerSetupStep === "select-model"
                        }
                      />
                    </CardRow>
                    <KnowledgeSectionNotice
                      status={rerankerStatus}
                      incomplete={rerankerIncomplete}
                      missing={missingHalf({
                        keyId: rerankerChatApiKeyId,
                        what: "a reranking",
                        orClear: "Clear reranking",
                      })}
                    />
                  </div>
                )}
              </WithPermissions>
              {(rerankerChatApiKeyId || rerankerModel) && (
                <div className="flex justify-end">
                  <WithPermissions
                    permissions={{ organizationSettings: ["update"] }}
                    noPermissionHandle="tooltip"
                  >
                    {({ hasPermission }) => (
                      <div className="flex flex-wrap justify-end gap-2">
                        {rerankerConfigured && (
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            disabled={
                              !hasPermission ||
                              rerankerStatus.status === "testing"
                            }
                            onClick={handleTestReranker}
                          >
                            <TestConnectionIcon
                              status={rerankerStatus.status}
                            />
                            Test connection
                          </Button>
                        )}
                        <Button
                          type="button"
                          variant="ghost"
                          size="sm"
                          disabled={!hasPermission}
                          onClick={() => {
                            setRerankerChatApiKeyId(null);
                            setRerankerModel(null);
                          }}
                        >
                          <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                          Clear reranking
                        </Button>
                      </div>
                    )}
                  </WithPermissions>
                </div>
              )}
            </section>
            <Accordion type="single" collapsible>
              <AccordionItem value="advanced" className="border-b-0">
                <AccordionTrigger className="py-2 hover:no-underline">
                  Advanced options
                </AccordionTrigger>
                <AccordionContent className="pt-4 pb-0">
                  <div className="flex flex-col gap-6">
                    <section
                      id="keyword-ranking"
                      className="flex flex-col gap-3"
                    >
                      <div className="space-y-1">
                        <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between sm:gap-4">
                          <h4 className="text-xs font-medium">
                            Keyword ranking
                          </h4>
                          {keywordRankingStatus && (
                            <KeywordRankingStatusLine
                              status={keywordRankingStatus}
                            />
                          )}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          Scores each passage by the words it shares with the
                          question, using BM25 — rare, specific words count
                          most. Always on.{" "}
                          <ExternalDocsLink
                            href={getDocsUrl(
                              DocsPage.PlatformKnowledgeSettings,
                              "keyword-ranking",
                            )}
                            className="text-primary hover:underline"
                            showIcon={false}
                          >
                            Learn more.
                          </ExternalDocsLink>
                        </p>
                        {keywordRankingNote && (
                          <p className="flex items-start gap-2 text-xs text-muted-foreground">
                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>{keywordRankingNote}</span>
                          </p>
                        )}
                      </div>
                      <WithPermissions
                        permissions={{ organizationSettings: ["update"] }}
                        noPermissionHandle="tooltip"
                      >
                        {({ hasPermission }) => (
                          <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-2">
                              <Label
                                htmlFor="bm25-k1"
                                className="text-sm text-muted-foreground"
                              >
                                Term saturation
                              </Label>
                              <Input
                                id="bm25-k1"
                                type="number"
                                inputMode="decimal"
                                step="0.1"
                                min={BM25_K1_MIN}
                                max={BM25_K1_MAX}
                                value={bm25K1Value}
                                disabled={!hasPermission}
                                aria-invalid={bm25K1Invalid}
                                aria-label="Term saturation"
                                aria-describedby={
                                  bm25K1Invalid
                                    ? "bm25-k1-error bm25-k1-hint"
                                    : "bm25-k1-hint"
                                }
                                onChange={(e) => setBm25K1Text(e.target.value)}
                                onBlur={() => {
                                  if (bm25K1Text?.trim() === "") {
                                    setBm25K1Text(null);
                                  }
                                }}
                              />
                              {bm25K1Invalid && (
                                <p
                                  id="bm25-k1-error"
                                  className="mt-1 text-xs text-destructive"
                                >
                                  Enter a value between {BM25_K1_MIN} and{" "}
                                  {BM25_K1_MAX}.
                                </p>
                              )}
                              <p
                                id="bm25-k1-hint"
                                className="text-xs text-muted-foreground"
                              >
                                How much a repeated word keeps adding to a
                                passage&apos;s score. Higher values reward
                                repetition more. Between {BM25_K1_MIN} and{" "}
                                {BM25_K1_MAX}, default {bm25DefaultK1}.
                              </p>
                            </div>
                            <div className="space-y-2">
                              <Label
                                htmlFor="bm25-b"
                                className="text-sm text-muted-foreground"
                              >
                                Length normalization
                              </Label>
                              <Input
                                id="bm25-b"
                                type="number"
                                inputMode="decimal"
                                step="0.05"
                                min={BM25_B_MIN}
                                max={BM25_B_MAX}
                                value={bm25BValue}
                                disabled={!hasPermission}
                                aria-invalid={bm25BInvalid}
                                aria-label="Length normalization"
                                aria-describedby={
                                  bm25BInvalid
                                    ? "bm25-b-error bm25-b-hint"
                                    : "bm25-b-hint"
                                }
                                onChange={(e) => setBm25BText(e.target.value)}
                                onBlur={() => {
                                  if (bm25BText?.trim() === "") {
                                    setBm25BText(null);
                                  }
                                }}
                              />
                              {bm25BInvalid && (
                                <p
                                  id="bm25-b-error"
                                  className="mt-1 text-xs text-destructive"
                                >
                                  Enter a value between {BM25_B_MIN} and{" "}
                                  {BM25_B_MAX}.
                                </p>
                              )}
                              <p
                                id="bm25-b-hint"
                                className="text-xs text-muted-foreground"
                              >
                                How much a long passage is scored down for its
                                length. Higher values favor short passages more.
                                Between {BM25_B_MIN} and {BM25_B_MAX}, default{" "}
                                {bm25DefaultB}.
                              </p>
                            </div>
                          </div>
                        )}
                      </WithPermissions>
                    </section>
                    <Separator />
                    <section
                      id="contextual-retrieval"
                      className="flex flex-col gap-3"
                    >
                      <div className="space-y-1">
                        <h4 className="text-xs font-medium">
                          Contextual retrieval
                        </h4>
                        <p className="text-xs text-muted-foreground">
                          Adds search-only context to passages during ingestion.
                          The document option makes one model call per document.
                          The passage option generates specific context in
                          batches for longer documents and uses the document
                          option for short ones. Requires a chat reranking
                          model.{" "}
                          <ExternalDocsLink
                            href={getDocsUrl(
                              DocsPage.PlatformKnowledgeSettings,
                              "contextual-retrieval",
                            )}
                            className="text-primary hover:underline"
                            showIcon={false}
                          >
                            Learn more.
                          </ExternalDocsLink>
                        </p>
                      </div>
                      <WithPermissions
                        permissions={{ organizationSettings: ["update"] }}
                        noPermissionHandle="tooltip"
                      >
                        {({ hasPermission }) => (
                          <CardRow label="Context generation">
                            <Select
                              value={effectiveContextualRetrievalMode}
                              onValueChange={(value) =>
                                setContextualRetrievalMode(
                                  value as ContextualRetrievalMode,
                                )
                              }
                              disabled={!hasPermission}
                            >
                              <SelectTrigger
                                className="w-full max-w-xs"
                                aria-label="Context generation"
                              >
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                <SelectItem value="disabled">
                                  Disabled
                                </SelectItem>
                                <SelectItem value="document">
                                  Per document — lower cost
                                </SelectItem>
                                <SelectItem value="chunk">
                                  Per passage — higher recall
                                </SelectItem>
                              </SelectContent>
                            </Select>
                          </CardRow>
                        )}
                      </WithPermissions>
                      {effectiveContextualRetrievalMode !== "disabled" &&
                        !rerankerConfigured && (
                          <p className="flex items-start gap-2 text-xs text-muted-foreground sm:pl-40">
                            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                            <span>
                              Configure a chat reranking model before ingestion
                              can add context.
                            </span>
                          </p>
                        )}
                    </section>
                  </div>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>
        </SettingsBlock>

        <SettingsBlock
          id="document-ocr"
          title="Document OCR"
          description={
            <>
              Reads the text in scanned or image-only PDF pages — a signed
              contract that was scanned, for example — so those documents show
              up in search like any other. Without it, such pages are skipped.
              Each transcribed page is one metered model call, visible in LLM
              cost statistics. Optional.
            </>
          }
        >
          <WithPermissions
            permissions={{ organizationSettings: ["update"] }}
            noPermissionHandle="tooltip"
          >
            {({ hasPermission }) => (
              <div className="flex flex-col gap-4">
                <CardRow label="Key">
                  <ApiKeySelector
                    value={ocrChatApiKeyId}
                    onChange={handleOcrKeyChange}
                    disabled={!hasPermission}
                    label="OCR API key"
                    allowedKeyIds={ocrCapableKeyIds}
                    selectAddedKey={false}
                  />
                </CardRow>
                <CardRow label="Model">
                  <OcrModelSelector
                    value={ocrModel}
                    onChange={setOcrModel}
                    disabled={!hasPermission}
                    selectedKeyId={ocrChatApiKeyId}
                  />
                </CardRow>
                <p className="text-sm text-muted-foreground sm:pl-40">
                  Don't see your model?{" "}
                  <Link
                    href="/llm/models"
                    className="inline-flex items-center gap-0.5 text-primary underline-offset-2 hover:underline"
                  >
                    Mark it as reading images or PDFs
                    <ArrowUpRight className="h-3.5 w-3.5" />
                  </Link>
                </p>
                {ocrConfigured && !ocrWasEnabled && (
                  <p className="flex items-start gap-2 text-xs text-muted-foreground sm:pl-40">
                    <Info className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                    <span>
                      Saving triggers a full re-sync of every connector so
                      documents previously skipped as unreadable are picked up.
                    </span>
                  </p>
                )}
                <KnowledgeSectionNotice
                  status={ocrStatus}
                  incomplete={ocrIncomplete}
                  missing={missingHalf({
                    keyId: ocrChatApiKeyId,
                    what: "an OCR",
                    orClear: "Clear OCR configuration",
                  })}
                />
              </div>
            )}
          </WithPermissions>
          {(ocrChatApiKeyId || ocrModel) && (
            <div className="mt-5 flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
              <span />
              <WithPermissions
                permissions={{ organizationSettings: ["update"] }}
                noPermissionHandle="tooltip"
              >
                {({ hasPermission }) => (
                  <div className="flex flex-wrap justify-end gap-2">
                    {ocrConfigured && (
                      <Button
                        type="button"
                        variant="outline"
                        size="sm"
                        disabled={
                          !hasPermission || ocrStatus.status === "testing"
                        }
                        onClick={handleTestOcr}
                      >
                        <TestConnectionIcon status={ocrStatus.status} />
                        Test connection
                      </Button>
                    )}
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      disabled={!hasPermission}
                      onClick={() => {
                        setOcrChatApiKeyId(null);
                        setOcrModel(null);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                      Clear OCR configuration
                    </Button>
                  </div>
                )}
              </WithPermissions>
            </div>
          )}
        </SettingsBlock>

        <SettingsSaveBar
          hasChanges={hasChanges}
          isSaving={updateKnowledgeSettings.isPending}
          disabledSave={
            bm25K1Invalid ||
            bm25BInvalid ||
            embeddingIncomplete ||
            rerankerIncomplete ||
            ocrIncomplete
          }
          permissions={{ organizationSettings: ["update"] }}
          onSave={handleSave}
          onCancel={handleCancel}
        />

        <IntegrationAvailabilitySection
          id="available-connectors"
          catalogKey="knowledgeConnectorOverrides"
          catalog={CONNECTOR_TYPES}
          title="Available connectors"
          description="Which connector types this deployment offers. A type you remove leaves the pickers, and the API refuses to configure it. Connectors that already exist keep syncing until you delete them."
          options={CONNECTOR_TYPES.map((type) => ({
            value: type,
            label: CONNECTOR_TYPE_LABELS[type],
            icon: (
              <ConnectorTypeIcon type={type} className="h-[18px] w-[18px]" />
            ),
          }))}
          placeholder="Select connector types…"
          emptyMessage="No connector types found."
          savedMessage="Available connectors updated"
        />
      </SettingsSectionStack>
    </LoadingWrapper>
  );
}

const CONNECTOR_TYPES = Object.keys(CONNECTOR_TYPE_LABELS) as ConnectorType[];

export default function KnowledgeSettingsPage() {
  return (
    <ErrorBoundary>
      <SmallTeamTierBanner />
      <KnowledgeSettingsContent />
    </ErrorBoundary>
  );
}
