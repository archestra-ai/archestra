// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

"use client";

import {
  type archestraApiTypes,
  allowedIntegrationIds,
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
  OCR_PDF_INPUT_PROVIDERS,
  withAllowedIntegrationIds,
} from "@archestra/shared";
import { Loader2, Lock } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import {
  EmbeddingModelImageSupportNotice,
  embeddingModelSupportsImages,
} from "@/app/knowledge/_parts/embedding-model-image-support-notice";
import { ConnectorTypeIcon } from "@/app/knowledge/knowledge-bases/_parts/connector-icons";
import {
  type SectionStatus,
  saveResultStatuses,
} from "@/app/settings/knowledge/knowledge-validation";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Field, Input } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Switch } from "@/components/kit/switch";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { PROVIDER_CONFIG } from "@/components/llm-provider-api-key-form";
import { useFeature } from "@/lib/config/config.query";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import {
  useEmbeddingModels,
  useLlmModels,
  useModelsWithApiKeys,
} from "@/lib/llm-models.query";
import {
  useDropEmbeddingConfig,
  useKeywordRankingStatus,
  useTestEmbeddingConnection,
  useTestOcrConnection,
  useTestRerankerConnection,
  useUpdateIntegrationSettings,
  useUpdateKnowledgeSettings,
} from "@/lib/organization.query";
import {
  KeyModelFields,
  KeyPicker,
  type KnowledgeKey,
  ModelPicker,
  modelOption,
} from "./key-and-model";
import { ConnectionChip, KeywordRankingChip } from "./status-chips";

type Organization = archestraApiTypes.GetOrganizationResponses["200"];
type ConnectorOverrides =
  archestraApiTypes.UpdateIntegrationSettingsData["body"]["knowledgeConnectorOverrides"];

/**
 * Knowledge settings, edited in place: the embedding model, reranking,
 * keyword ranking, contextual retrieval, document OCR and the connector types
 * the deployment offers. One save bar; only the parts that changed are sent,
 * since the server checks a model section by calling its model.
 */
export function KnowledgeSettingsForm({
  top,
  organization,
  apiKeys,
  canEdit,
  sessionUserId,
}: {
  /** What sits above the sections: the licence banner, a read-only notice. */
  top: ReactNode;
  organization: Organization;
  apiKeys: KnowledgeKey[];
  canEdit: boolean;
  sessionUserId: string | null;
}) {
  const defaults = useDeploymentDefaults();
  const saved = savedDraft(organization, defaults);
  // Only what was touched: a refetch updates every other field.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const set = (patch: Partial<Draft>) => {
    if (canEdit) setEdits((current) => ({ ...current, ...patch }));
  };
  const forget = (fields: (keyof Draft)[]) =>
    setEdits((current) => {
      const next = { ...current };
      for (const field of fields) delete next[field];
      return next;
    });

  const updateKnowledge = useUpdateKnowledgeSettings(
    "Knowledge settings updated",
    "Failed to update knowledge settings",
  );
  const updateConnectors = useUpdateIntegrationSettings(
    "Available connectors updated",
    "Failed to update available connectors",
  );
  const testEmbedding = useTestEmbeddingConnection();
  const testReranker = useTestRerankerConnection();
  const testOcr = useTestOcrConnection();
  const { data: keywordRanking } = useKeywordRankingStatus();
  const dropEmbedding = useDropEmbeddingConfig();
  const [dropOpen, setDropOpen] = useState(false);

  // --- Keys each section can use
  // Knowledge calls run outside the LLM proxy, so personal subscriptions
  // can't be used here; only ordinary shareable API keys.
  const organizationKeys = apiKeys.filter(
    (key) => !isPersonalSubscription(key),
  );
  const embeddingCatalog = useModelsWithApiKeys({
    toastOnError: false,
    embedding: true,
    includeAssignments: false,
  });
  const embeddingKeyIds = useMemo(() => {
    const ids = new Set<string>();
    for (const model of embeddingCatalog.data ?? []) {
      if (model.embeddingDimensions == null) continue;
      for (const key of model.apiKeys) {
        // A provider without an embedding adapter (ollama-native) can sync
        // dimensioned models but can't embed: leave its keys out.
        const config =
          PROVIDER_CONFIG[key.provider as keyof typeof PROVIDER_CONFIG];
        if (config?.supportsEmbeddings === false) continue;
        ids.add(key.id);
      }
    }
    return ids;
  }, [embeddingCatalog.data]);
  const embeddingKeys = organizationKeys.filter((key) =>
    embeddingKeyIds.has(key.id),
  );
  // OCR runs only where PDF file parts are known to reach the model.
  const ocrKeys = organizationKeys.filter((key) =>
    OCR_PDF_INPUT_PROVIDERS.includes(
      key.provider as (typeof OCR_PDF_INPUT_PROVIDERS)[number],
    ),
  );

  // --- Models
  const { data: embeddingModels, isPending: embeddingModelsPending } =
    useEmbeddingModels(draft.embeddingKeyId);
  const selectedKeyCatalog = useModelsWithApiKeys({
    toastOnError: false,
    enabled: !!draft.embeddingKeyId,
    apiKeyIds: draft.embeddingKeyId ? [draft.embeddingKeyId] : undefined,
    includeAssignments: false,
  });
  const { data: llmModels, isPending: llmModelsPending } = useLlmModels();
  const providerOf = (keyId: string | null) =>
    apiKeys.find((key) => key.id === keyId)?.provider ?? null;
  const rerankerProvider = providerOf(draft.rerankerKeyId);
  const ocrProvider = providerOf(draft.ocrKeyId);
  const rerankerOptions = (llmModels ?? [])
    .filter((model) => model.provider === rerankerProvider)
    .map((model) => modelOption(model));
  const ocrOptions = (llmModels ?? [])
    .filter(
      (model) =>
        model.provider === ocrProvider &&
        // Modality metadata is advisory: a model with none (a custom
        // endpoint) stays; the save sends a real PDF page.
        (!model.capabilities?.inputModalities ||
          model.capabilities.inputModalities.includes("pdf") ||
          model.capabilities.inputModalities.includes("image")),
    )
    .map((model) => modelOption(model));
  const embeddingOptions = (embeddingModels ?? []).map((model) =>
    modelOption(
      model,
      model.embeddingDimensions
        ? `${model.embeddingDimensions} dims`
        : undefined,
    ),
  );
  const selectedEmbeddingKey =
    apiKeys.find((key) => key.id === draft.embeddingKeyId) ?? null;
  const selectedEmbeddingModel =
    embeddingModels?.find((model) => model.id === draft.embeddingModel) ?? null;
  const selectedEmbeddingCatalogModel =
    selectedKeyCatalog.data?.find(
      (model) =>
        model.modelId === draft.embeddingModel &&
        model.apiKeys.some((key) => key.id === draft.embeddingKeyId),
    ) ?? null;
  const embeddingProvider =
    selectedEmbeddingKey?.provider ?? selectedEmbeddingModel?.provider ?? null;

  // --- What changed
  const k1 = parseFactor(draft.k1) ?? saved.k1Number;
  const b = parseFactor(draft.b) ?? saved.bNumber;
  const k1Invalid =
    !Number.isFinite(k1) || k1 < BM25_K1_MIN || k1 > BM25_K1_MAX;
  const bInvalid = !Number.isFinite(b) || b < BM25_B_MIN || b > BM25_B_MAX;
  const changed = {
    embedding:
      draft.embeddingKeyId !== saved.embeddingKeyId ||
      draft.embeddingModel !== saved.embeddingModel,
    reranker:
      draft.rerankerKeyId !== saved.rerankerKeyId ||
      draft.rerankerModel !== saved.rerankerModel,
    keyword: k1 !== saved.k1Number || b !== saved.bNumber,
    context: draft.contextMode !== saved.contextMode,
    ocr: draft.ocrKeyId !== saved.ocrKeyId || draft.ocrModel !== saved.ocrModel,
    connectors:
      [...draft.connectors].sort().join() !==
      [...saved.connectors].sort().join(),
  };
  const changes = [
    changed.embedding && "Embedding model",
    changed.reranker && "Reranking",
    changed.keyword && "Keyword ranking",
    changed.context && "Contextual retrieval",
    changed.ocr && "Document OCR",
    changed.connectors && "Available connectors",
  ].filter((name): name is string => !!name);
  const knowledgeChanged =
    changed.embedding ||
    changed.reranker ||
    changed.keyword ||
    changed.context ||
    changed.ocr;
  const problem =
    k1Invalid || bInvalid ? "Fix the keyword ranking values to save." : null;

  const embeddingLocked = !!saved.embeddingKeyId && !!saved.embeddingModel;
  const embeddingConfigured = !!draft.embeddingKeyId && !!draft.embeddingModel;
  const rerankerConfigured = !!draft.rerankerKeyId && !!draft.rerankerModel;
  const ocrConfigured = !!draft.ocrKeyId && !!draft.ocrModel;
  const ocrWasOn = !!saved.ocrKeyId && !!saved.ocrModel;

  // --- Connection status per section
  const embedding = useSectionStatus(
    draft.embeddingKeyId,
    draft.embeddingModel,
  );
  const reranker = useSectionStatus(draft.rerankerKeyId, draft.rerankerModel);
  const ocr = useSectionStatus(draft.ocrKeyId, draft.ocrModel);

  const runTest = async (
    section: SectionStatusState,
    test: () => Promise<{ success: boolean; error?: string | null }>,
  ) => {
    const sig = section.sig;
    section.set({ status: "testing", error: null });
    let next: SectionStatus;
    try {
      const result = await test();
      next = result.success
        ? { status: "connected", error: null }
        : { status: "failed", error: result.error ?? "Connection failed." };
    } catch {
      next = { status: "failed", error: "Connection test failed." };
    }
    // A result for a key and model that have since changed is dropped.
    if (section.current() === sig) section.set(next);
  };

  // --- Optional sections open while used
  const [rerankerOpen, setRerankerOpen] = useState(false);
  const [ocrOpen, setOcrOpen] = useState(false);
  const [keywordOpen, setKeywordOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  const showReranker =
    rerankerOpen || !!draft.rerankerKeyId || !!draft.rerankerModel;
  const showOcr = ocrOpen || !!draft.ocrKeyId || !!draft.ocrModel;
  const showKeyword = keywordOpen || changed.keyword || k1Invalid || bInvalid;
  const showContext = contextOpen || changed.context;

  // --- Save
  const saving = updateKnowledge.isPending || updateConnectors.isPending;
  const save = async () => {
    if (problem || saving || changes.length === 0) return;
    if (knowledgeChanged) {
      const sigs = [embedding.sig, reranker.sig, ocr.sig];
      const configured = {
        embeddingConfigured,
        rerankerConfigured,
        ocrConfigured,
      };
      if (embeddingConfigured)
        embedding.set({ status: "testing", error: null });
      if (rerankerConfigured) reranker.set({ status: "testing", error: null });
      if (ocrConfigured) ocr.set({ status: "testing", error: null });
      let error: unknown = null;
      try {
        // Only the sections that changed: the server checks a model
        // section by calling its model whenever the request names it.
        await updateKnowledge.mutateAsync({
          ...(changed.embedding && {
            embeddingModel: draft.embeddingModel ?? undefined,
            embeddingChatApiKeyId: draft.embeddingKeyId ?? null,
          }),
          ...(changed.reranker && {
            rerankerChatApiKeyId: draft.rerankerKeyId ?? null,
            rerankerModel: draft.rerankerModel ?? null,
          }),
          ...(changed.ocr && {
            ocrChatApiKeyId: draft.ocrKeyId ?? null,
            ocrModel: draft.ocrModel ?? null,
          }),
          ...(changed.context && {
            kbContextualRetrievalMode: draft.contextMode,
          }),
          // A factor equal to the deployment default is saved as "inherit".
          kbBm25K1: k1 === defaults.k1 ? null : k1,
          kbBm25B: b === defaults.b ? null : b,
        });
        forget(KNOWLEDGE_FIELDS);
        setKeywordOpen(false);
        setContextOpen(false);
        setRerankerOpen(false);
        setOcrOpen(false);
      } catch (caught) {
        error = caught;
      }
      const next = saveResultStatuses({ error, ...configured });
      if (embedding.current() === sigs[0]) embedding.set(next.embedding);
      if (reranker.current() === sigs[1]) reranker.set(next.reranker);
      if (ocr.current() === sigs[2]) ocr.set(next.ocr);
    }
    if (changed.connectors) {
      const updated = await updateConnectors.mutateAsync({
        knowledgeConnectorOverrides: withAllowedIntegrationIds(
          organization.knowledgeConnectorOverrides,
          CONNECTOR_TYPES,
          draft.connectors,
        ) as ConnectorOverrides,
      });
      if (updated) forget(["connectors"]);
    }
  };
  const discard = () => {
    setEdits({});
    setRerankerOpen(false);
    setOcrOpen(false);
    setKeywordOpen(false);
    setContextOpen(false);
  };

  const disabled = !canEdit;
  const dismissalScope = sessionUserId
    ? `${organization.id}:${sessionUserId}`
    : null;

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void save()} />
      <SectionStack>
        {top}
        <div id="embedding-configuration" className="scroll-mt-8">
          <Section
            title="Embedding model"
            aside={<ConnectionChip status={embedding.status} />}
            description="Makes documents searchable. Changing it later re-embeds every document."
          >
            <Card className="space-y-4">
              {embeddingLocked ? (
                <LockedEmbedding
                  keyName={
                    apiKeys.find((key) => key.id === saved.embeddingKeyId)
                      ?.name ?? "A key you can't see"
                  }
                  model={
                    selectedEmbeddingModel?.displayName ??
                    saved.embeddingModel ??
                    ""
                  }
                  dimensions={selectedEmbeddingModel?.embeddingDimensions}
                />
              ) : (
                <>
                  <KeyModelFields
                    keyField={
                      <KeyPicker
                        label="Embedding key"
                        keys={embeddingKeys}
                        value={draft.embeddingKeyId}
                        onChange={(embeddingKeyId) =>
                          set({ embeddingKeyId, embeddingModel: null })
                        }
                        disabled={disabled}
                        forEmbedding
                        primaryAdd
                      />
                    }
                    modelField={
                      <ModelPicker
                        label="Embedding model"
                        value={draft.embeddingModel}
                        onChange={(embeddingModel) => set({ embeddingModel })}
                        options={embeddingOptions}
                        loading={
                          !!draft.embeddingKeyId && embeddingModelsPending
                        }
                        hasKey={!!draft.embeddingKeyId}
                        disabled={disabled}
                        emptyMessage={
                          selectedEmbeddingKey
                            ? `No embedding models found for "${selectedEmbeddingKey.name}".`
                            : undefined
                        }
                      />
                    }
                  />
                  <p className="text-xs text-muted-foreground">
                    Model not listed?{" "}
                    <Link
                      href="/llm/models"
                      className="text-link underline-offset-4 hover:underline"
                    >
                      Sync models and set their embedding dimensions
                    </Link>
                  </p>
                </>
              )}
              {draft.embeddingModel && embeddingProvider && dismissalScope && (
                <EmbeddingModelImageSupportNotice
                  modelId={draft.embeddingModel}
                  provider={embeddingProvider}
                  dismissalScope={dismissalScope}
                  supportsImages={
                    selectedEmbeddingCatalogModel
                      ? embeddingModelSupportsImages(
                          selectedEmbeddingCatalogModel,
                        )
                      : null
                  }
                  showSettingsLink={false}
                />
              )}
              {embeddingProvider === "gemini" &&
                selectedEmbeddingModel?.embeddingDimensions === 1536 && (
                  <Notice tone="info">
                    Gemini shortens its native 3072 dimensions to 1536.
                  </Notice>
                )}
              {embedding.status.status === "failed" &&
                embedding.status.error && (
                  <Notice tone="error">{embedding.status.error}</Notice>
                )}
              {(embeddingLocked || embeddingConfigured) && (
                <CardActions>
                  {embeddingConfigured && (
                    <TestButton
                      status={embedding.status}
                      disabled={disabled}
                      onClick={() =>
                        void runTest(embedding, () =>
                          testEmbedding.mutateAsync({
                            embeddingChatApiKeyId: draft.embeddingKeyId ?? "",
                            embeddingModel: draft.embeddingModel ?? "",
                          }),
                        )
                      }
                    />
                  )}
                  {embeddingLocked && (
                    <Button
                      type="button"
                      variant="ghost"
                      className="text-danger"
                      disabled={disabled}
                      onClick={() => setDropOpen(true)}
                    >
                      Drop index
                    </Button>
                  )}
                </CardActions>
              )}
            </Card>
          </Section>
        </div>

        <Section
          title="Reranking"
          aside={showReranker && <ConnectionChip status={reranker.status} />}
          open={showReranker}
          action={disabled ? undefined : "Set up reranking"}
          onOpen={() => setRerankerOpen(true)}
          summary="Off"
        >
          <Card className="space-y-4">
            <KeyModelFields
              keyField={
                <KeyPicker
                  label="Reranking key"
                  keys={organizationKeys}
                  value={draft.rerankerKeyId}
                  onChange={(rerankerKeyId) =>
                    set(
                      rerankerKeyId === draft.rerankerKeyId
                        ? { rerankerKeyId }
                        : { rerankerKeyId, rerankerModel: null },
                    )
                  }
                  disabled={disabled}
                />
              }
              modelField={
                <ModelPicker
                  label="Reranking model"
                  value={draft.rerankerModel}
                  onChange={(rerankerModel) => set({ rerankerModel })}
                  options={rerankerOptions}
                  loading={!!draft.rerankerKeyId && llmModelsPending}
                  hasKey={!!draft.rerankerKeyId}
                  disabled={disabled}
                />
              }
            />
            <Hint docs="reranking">
              Reorders search results by relevance with a model.
            </Hint>
            {reranker.status.status === "failed" && reranker.status.error && (
              <Notice tone="error">{reranker.status.error}</Notice>
            )}
            <CardActions>
              {rerankerConfigured && (
                <TestButton
                  status={reranker.status}
                  disabled={disabled}
                  onClick={() =>
                    void runTest(reranker, () =>
                      testReranker.mutateAsync({
                        rerankerChatApiKeyId: draft.rerankerKeyId ?? "",
                        rerankerModel: draft.rerankerModel ?? "",
                      }),
                    )
                  }
                />
              )}
              <Button
                type="button"
                variant="ghost"
                disabled={disabled}
                onClick={() => {
                  set({ rerankerKeyId: null, rerankerModel: null });
                  setRerankerOpen(false);
                }}
              >
                Clear reranking
              </Button>
            </CardActions>
          </Card>
        </Section>

        <Section
          title="Keyword ranking"
          aside={
            keywordRanking && <KeywordRankingChip status={keywordRanking} />
          }
          open={showKeyword}
          onEdit={disabled ? undefined : () => setKeywordOpen(true)}
          summary={`Term saturation ${draft.k1.trim() || saved.k1}, length normalization ${draft.b.trim() || saved.b}`}
        >
          <EditCard
            onCancel={() => {
              forget(["k1", "b"]);
              setKeywordOpen(false);
            }}
          >
            <div className="space-y-4">
              <Hint docs="keyword-ranking">
                Scores passages by the words they share with the question
                (BM25); rare words count most. Always on.
              </Hint>
              <div className="grid gap-4 sm:grid-cols-2">
                <Field
                  label="Term saturation"
                  error={
                    k1Invalid
                      ? `Enter a value from ${BM25_K1_MIN} to ${BM25_K1_MAX}.`
                      : undefined
                  }
                >
                  <Input
                    type="number"
                    inputMode="decimal"
                    step="0.1"
                    min={BM25_K1_MIN}
                    max={BM25_K1_MAX}
                    value={draft.k1}
                    disabled={disabled}
                    onChange={(event) => set({ k1: event.target.value })}
                    // An emptied field means the saved value again.
                    onBlur={() => {
                      if (draft.k1.trim() === "") forget(["k1"]);
                    }}
                  />
                </Field>
                <Field
                  label="Length normalization"
                  error={
                    bInvalid
                      ? `Enter a value from ${BM25_B_MIN} to ${BM25_B_MAX}.`
                      : undefined
                  }
                >
                  <Input
                    type="number"
                    inputMode="decimal"
                    step="0.05"
                    min={BM25_B_MIN}
                    max={BM25_B_MAX}
                    value={draft.b}
                    disabled={disabled}
                    onChange={(event) => set({ b: event.target.value })}
                    onBlur={() => {
                      if (draft.b.trim() === "") forget(["b"]);
                    }}
                  />
                </Field>
              </div>
            </div>
          </EditCard>
        </Section>

        <Section
          title="Contextual retrieval"
          open={showContext}
          onEdit={disabled ? undefined : () => setContextOpen(true)}
          summary={
            <>
              <span className="block text-foreground">
                {CONTEXT_MODE_SUMMARY[draft.contextMode]}
              </span>
              {draft.contextMode !== "disabled" && !rerankerConfigured && (
                <span className="block">
                  Needs a reranking model before ingestion can add context.
                </span>
              )}
            </>
          }
        >
          <EditCard
            onCancel={() => {
              forget(["contextMode"]);
              setContextOpen(false);
            }}
          >
            <div className="space-y-4">
              <Hint docs="contextual-retrieval">
                Adds search-only context to passages while ingesting. Uses the
                reranking model.
              </Hint>
              <SegmentedControl
                aria-label="Context generation"
                value={draft.contextMode}
                onValueChange={(contextMode) => set({ contextMode })}
                disabled={disabled}
                options={CONTEXT_MODE_OPTIONS}
              />
              <p className="text-xs text-muted-foreground">
                {CONTEXT_MODE_DETAIL[draft.contextMode]}
              </p>
              {draft.contextMode !== "disabled" && !rerankerConfigured && (
                <Notice tone="info">
                  Set up a reranking model before ingestion can add context.
                </Notice>
              )}
            </div>
          </EditCard>
        </Section>

        <div id="document-ocr" className="scroll-mt-8">
          <Section
            title="Document OCR"
            aside={showOcr && <ConnectionChip status={ocr.status} />}
            description="Reads scanned and image-only PDF pages so they show up in search. Each page is one metered model call."
            open={showOcr}
            action={disabled ? undefined : "Set up document OCR"}
            onOpen={() => setOcrOpen(true)}
            summary="Off: scanned pages are skipped"
          >
            <Card className="space-y-4">
              <KeyModelFields
                keyField={
                  <KeyPicker
                    label="OCR key"
                    keys={ocrKeys}
                    value={draft.ocrKeyId}
                    onChange={(ocrKeyId) =>
                      set(
                        ocrKeyId === draft.ocrKeyId
                          ? { ocrKeyId }
                          : { ocrKeyId, ocrModel: null },
                      )
                    }
                    disabled={disabled}
                    autoSelectFirstKey={false}
                  />
                }
                modelField={
                  <ModelPicker
                    label="OCR model"
                    value={draft.ocrModel}
                    onChange={(ocrModel) => set({ ocrModel })}
                    options={ocrOptions}
                    loading={!!draft.ocrKeyId && llmModelsPending}
                    hasKey={!!draft.ocrKeyId}
                    disabled={disabled}
                    emptyMessage="No models that read images or PDFs for this key's provider."
                  />
                }
              />
              <p className="text-xs text-muted-foreground">
                Model not listed?{" "}
                <Link
                  href="/llm/models"
                  className="text-link underline-offset-4 hover:underline"
                >
                  Mark its image or PDF input
                </Link>
              </p>
              {ocrConfigured && !ocrWasOn && (
                <Notice tone="info">
                  Saving re-syncs every connector, so pages skipped as
                  unreadable are picked up.
                </Notice>
              )}
              {ocr.status.status === "failed" && ocr.status.error && (
                <Notice tone="error">{ocr.status.error}</Notice>
              )}
              <CardActions>
                {ocrConfigured && (
                  <TestButton
                    status={ocr.status}
                    disabled={disabled}
                    onClick={() =>
                      void runTest(ocr, () =>
                        testOcr.mutateAsync({
                          ocrChatApiKeyId: draft.ocrKeyId ?? "",
                          ocrModel: draft.ocrModel ?? "",
                        }),
                      )
                    }
                  />
                )}
                <Button
                  type="button"
                  variant="ghost"
                  disabled={disabled}
                  onClick={() => {
                    set({ ocrKeyId: null, ocrModel: null });
                    setOcrOpen(false);
                  }}
                >
                  Clear OCR
                </Button>
              </CardActions>
            </Card>
          </Section>
        </div>

        <Section title="Available connectors">
          <RowList aria-label="Available connectors">
            {CONNECTOR_TYPES.map((type) => (
              <RowListItem
                key={type}
                icon={<ConnectorTypeIcon type={type} className="size-4" />}
                title={CONNECTOR_TYPE_LABELS[type]}
                trailing={
                  <Switch
                    aria-label={`Offer ${CONNECTOR_TYPE_LABELS[type]}`}
                    checked={draft.connectors.includes(type)}
                    disabled={disabled}
                    onCheckedChange={(on) =>
                      set({
                        connectors: on
                          ? [...draft.connectors, type]
                          : draft.connectors.filter((id) => id !== type),
                      })
                    }
                  />
                }
              />
            ))}
          </RowList>
        </Section>
      </SectionStack>

      <ConfirmDialog
        open={dropOpen}
        onOpenChange={setDropOpen}
        title="Drop the embedding index?"
        description="Every embedded document is deleted. Connectors and knowledge bases stay, and the next sync re-embeds everything with the new model."
        confirmLabel="Drop index"
        pendingLabel="Dropping…"
        isPending={dropEmbedding.isPending}
        onConfirm={() => {
          void dropEmbedding.mutateAsync().then(() => {
            forget(["embeddingKeyId", "embeddingModel"]);
            setDropOpen(false);
          });
        }}
      />
      {canEdit && (
        <SaveBar
          changes={changes}
          problem={problem}
          saving={saving}
          onDiscard={discard}
          onSave={() => void save()}
        />
      )}
    </>
  );
}

// === Internal helpers

const CONNECTOR_TYPES = Object.keys(CONNECTOR_TYPE_LABELS) as ConnectorType[];

type Draft = {
  embeddingKeyId: string | null;
  embeddingModel: string | null;
  rerankerKeyId: string | null;
  rerankerModel: string | null;
  ocrKeyId: string | null;
  ocrModel: string | null;
  contextMode: ContextualRetrievalMode;
  /** BM25 factors as typed; empty means the saved value. */
  k1: string;
  b: string;
  connectors: string[];
};

const KNOWLEDGE_FIELDS: (keyof Draft)[] = [
  "embeddingKeyId",
  "embeddingModel",
  "rerankerKeyId",
  "rerankerModel",
  "ocrKeyId",
  "ocrModel",
  "contextMode",
  "k1",
  "b",
];

const CONTEXT_MODE_OPTIONS: {
  value: ContextualRetrievalMode;
  label: string;
}[] = [
  { value: "disabled", label: "Off" },
  { value: "document", label: "Per document" },
  { value: "chunk", label: "Per passage" },
];

const CONTEXT_MODE_SUMMARY: Record<ContextualRetrievalMode, string> = {
  disabled: "Off",
  document: "Per document, lower cost",
  chunk: "Per passage, higher recall",
};

const CONTEXT_MODE_DETAIL: Record<ContextualRetrievalMode, string> = {
  disabled: "Passages are indexed as they are.",
  document: "One model call per document.",
  chunk:
    "Context per passage, in batches, for long documents; short ones get one call per document.",
};

type Defaults = { k1: number; b: number; contextMode: ContextualRetrievalMode };

function useDeploymentDefaults(): Defaults {
  const k1 = useFeature("kbBm25DefaultK1");
  const b = useFeature("kbBm25DefaultB");
  const contextMode = useFeature("kbContextualRetrievalDefaultMode");
  return {
    k1: typeof k1 === "number" ? k1 : BM25_K1_DEFAULT,
    b: typeof b === "number" ? b : BM25_B_DEFAULT,
    contextMode:
      typeof contextMode === "string"
        ? (contextMode as ContextualRetrievalMode)
        : "disabled",
  };
}

function savedDraft(organization: Organization, defaults: Defaults) {
  const k1Number = organization.kbBm25K1 ?? defaults.k1;
  const bNumber = organization.kbBm25B ?? defaults.b;
  const embeddingKeyId = organization.embeddingChatApiKeyId ?? null;
  return {
    embeddingKeyId,
    // The database has a default model; it is a choice only once a key is set.
    embeddingModel: embeddingKeyId
      ? (organization.embeddingModel ?? null)
      : null,
    rerankerKeyId: organization.rerankerChatApiKeyId ?? null,
    rerankerModel: organization.rerankerModel ?? null,
    ocrKeyId: organization.ocrChatApiKeyId ?? null,
    ocrModel: organization.ocrModel ?? null,
    contextMode: organization.kbContextualRetrievalMode ?? defaults.contextMode,
    k1: String(k1Number),
    b: String(bNumber),
    k1Number,
    bNumber,
    connectors: allowedIntegrationIds(
      organization.knowledgeConnectorOverrides ?? null,
      CONNECTOR_TYPES,
    ),
  } satisfies Draft & { k1Number: number; bNumber: number };
}

/** A BM25 factor's text as a number; empty is "no value" (the saved one). */
function parseFactor(text: string): number | null {
  return text.trim() === "" ? null : Number(text);
}

type SectionStatusState = {
  status: SectionStatus;
  set: (status: SectionStatus) => void;
  /** The key and model the section holds now. */
  sig: string;
  current: () => string;
};

/**
 * A section's last connection result. Changing its key or model clears it;
 * a test or save that ends after such a change is dropped by the caller.
 */
function useSectionStatus(
  keyId: string | null,
  model: string | null,
): SectionStatusState {
  const [status, set] = useState<SectionStatus>(UNTESTED);
  const sig = `${keyId ?? ""}|${model ?? ""}`;
  // Kept in step during render, so a result that lands right after a change
  // sees the new value.
  const ref = useRef(sig);
  ref.current = sig;
  useEffect(() => set(UNTESTED), [sig]);
  return { status, set, sig, current: () => ref.current };
}

const UNTESTED: SectionStatus = { status: "untested", error: null };

function LockedEmbedding({
  keyName,
  model,
  dimensions,
}: {
  keyName: string;
  model: string;
  dimensions?: number | null;
}) {
  return (
    <div className="space-y-4">
      <dl className="grid gap-4 sm:grid-cols-2">
        <div className="min-w-0 space-y-1">
          <dt className="text-sm font-medium">Key</dt>
          <dd className="truncate text-sm text-muted-foreground">{keyName}</dd>
        </div>
        <div className="min-w-0 space-y-1">
          <dt className="text-sm font-medium">Model</dt>
          <dd className="truncate text-sm text-muted-foreground">
            {model}
            {dimensions ? `, ${dimensions} dimensions` : ""}
          </dd>
        </div>
      </dl>
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Lock aria-hidden className="size-3.5 shrink-0" />
        Locked. To change the model, drop the index; documents are re-embedded.
      </p>
    </div>
  );
}

function CardActions({ children }: { children: ReactNode }) {
  return <div className="flex flex-wrap justify-end gap-2">{children}</div>;
}

function TestButton({
  status,
  disabled,
  onClick,
}: {
  status: SectionStatus;
  disabled: boolean;
  onClick: () => void;
}) {
  const testing = status.status === "testing";
  return (
    <Button type="button" disabled={disabled || testing} onClick={onClick}>
      {testing && <Loader2 aria-hidden className="animate-spin" />}
      <span>Test connection</span>
    </Button>
  );
}

/** One muted line on what a section does, with its docs. */
function Hint({
  docs,
  children,
}: {
  docs: "reranking" | "keyword-ranking" | "contextual-retrieval";
  children: ReactNode;
}) {
  return (
    <p className="text-xs text-muted-foreground">
      {children}{" "}
      <a
        href={getDocsUrl(DocsPage.PlatformKnowledgeSettings, docs)}
        target="_blank"
        rel="noreferrer"
        className="text-link underline-offset-4 hover:underline"
      >
        Learn more
      </a>
    </p>
  );
}
