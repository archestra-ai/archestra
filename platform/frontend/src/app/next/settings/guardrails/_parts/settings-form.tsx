"use client";

import { DocsPage, getDocsUrl, providerSupportsChat } from "@archestra/shared";
import { type ReactNode, useId, useMemo, useState } from "react";
import { useKeyModelOptions } from "@/app/nocturne/_parts/settings-tab";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { ChoiceCards } from "@/components/kit/choice-card";
import { Input } from "@/components/kit/field";
import { Notice } from "@/components/kit/notice";
import { RowList, RowListAdd, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { LlmModelSearchableSelect } from "@/components/llm-model-select";
import { LlmProviderApiKeyDropdown } from "@/components/llm-provider-api-key-dropdown";
import { getVisibleDocsUrl } from "@/lib/docs/docs";
import {
  type GuardrailsMode,
  type GuardrailsSettingsChange,
  type PersonApproval,
  type useGuardrailsDeployment,
  useIsGuardrailsModeOrApprovalSaving,
  useSaveGuardrailsSettings,
} from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { isPersonalSubscription } from "@/lib/llm-key-subscription";
import { useAvailableLlmProviderApiKeys } from "@/lib/llm-provider-api-keys.query";
import { useAvailableModelPools } from "@/lib/model-pools.query";

type Deployment = NonNullable<
  ReturnType<typeof useGuardrailsDeployment>["data"]
>;
type ClientAction = Deployment["unsupportedClientAction"];
/** A key and one of its models, or a model pool in their place. */
type KeyModel = {
  keyId: string | null;
  modelId: string | null;
  poolId: string | null;
};

type Draft = {
  mode: GuardrailsMode;
  personApproval: PersonApproval;
  annotator: KeyModel;
  reviewSummary: KeyModel;
  unsupportedClientAction: ClientAction;
};

/**
 * The Guardrails settings, edited in place: the mode, who answers approvals,
 * the marks that always wait for a person, the models OpenAPPA asks, and
 * what happens to clients guardrails can't follow. One save bar sends every
 * change in one request.
 */
export function GuardrailsSettingsForm({
  deployment,
  canEdit,
  isFresh,
  notice,
  children,
}: {
  deployment: Deployment;
  /** Shown above the sections: why they can't be changed. */
  notice?: ReactNode;
  /** Sections after these that act at once (Git sync), above the save bar. */
  children?: ReactNode;
  /** Organization settings may be changed, and OpenAPPA is active. */
  canEdit: boolean;
  /** No policy yet (undefined while that loads): the mode stays Off. */
  isFresh: boolean | undefined;
}) {
  const save = useSaveGuardrailsSettings();
  const otherSaving = useIsGuardrailsModeOrApprovalSaving();
  const saving = save.isPending || otherSaving;
  const saved = draftOf(deployment);
  // Only what was changed: a poll updates every other setting.
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const [marks, setMarks] = useState<{ add: string[]; remove: string[] }>({
    add: [],
    remove: [],
  });
  const draft: Draft = { ...saved, ...edits };
  const shownMarks = [
    ...deployment.enforcedMarks.filter((mark) => !marks.remove.includes(mark)),
    ...marks.add.filter((mark) => !deployment.enforcedMarks.includes(mark)),
  ];
  const marksChanged =
    marks.add.some((mark) => !deployment.enforcedMarks.includes(mark)) ||
    marks.remove.some((mark) => deployment.enforcedMarks.includes(mark));

  const pinnedBy = deployment.environmentOverrides.find(
    ({ setting }) => setting === "personApproval",
  )?.variable;
  const modeLocked = deployment.mode === "off" && isFresh !== false;

  const changed = {
    mode: draft.mode !== saved.mode,
    personApproval: draft.personApproval !== saved.personApproval,
    annotator: !sameKeyModel(draft.annotator, saved.annotator),
    reviewSummary: !sameKeyModel(draft.reviewSummary, saved.reviewSummary),
    unsupportedClientAction:
      draft.unsupportedClientAction !== saved.unsupportedClientAction,
  };
  const changes = [
    changed.mode && "Mode",
    changed.personApproval && "Approvals",
    marksChanged && "Approvals that need a person",
    (changed.annotator || changed.reviewSummary) && "Models",
    changed.unsupportedClientAction && "Other clients",
  ].filter((change): change is string => !!change);
  const problem =
    changed.annotator && draft.annotator.keyId && !draft.annotator.modelId
      ? "Pick a model for the annotator."
      : changed.reviewSummary &&
          draft.reviewSummary.keyId &&
          !draft.reviewSummary.modelId
        ? "Pick a model for review summaries."
        : null;

  const set = <K extends keyof Draft>(field: K, value: Draft[K]) => {
    if (canEdit) setEdits((current) => ({ ...current, [field]: value }));
  };
  // Discard also closes the mark being typed.
  const [marksKey, setMarksKey] = useState(0);
  const discard = () => {
    setMarksKey((key) => key + 1);
    setEdits({});
    setMarks({ add: [], remove: [] });
  };
  const submit = async () => {
    if (!canEdit || changes.length === 0 || problem || saving) return;
    const body: GuardrailsSettingsChange = {};
    if (changed.mode) body.mode = draft.mode;
    if (changed.personApproval) body.personApproval = draft.personApproval;
    if (changed.unsupportedClientAction)
      body.unsupportedClientAction = draft.unsupportedClientAction;
    if (changed.annotator && draft.annotator.poolId) {
      body.annotatorModelPoolId = draft.annotator.poolId;
    } else if (changed.annotator) {
      body.annotatorLlmApiKeyId = draft.annotator.keyId;
      body.annotatorModelId = draft.annotator.keyId
        ? draft.annotator.modelId
        : null;
    }
    if (changed.reviewSummary && draft.reviewSummary.poolId) {
      body.reviewSummaryModelPoolId = draft.reviewSummary.poolId;
    } else if (changed.reviewSummary) {
      body.reviewSummaryLlmApiKeyId = draft.reviewSummary.keyId;
      body.reviewSummaryModelId = draft.reviewSummary.keyId
        ? draft.reviewSummary.modelId
        : null;
    }
    if (marksChanged) body.marks = marks;
    try {
      await save.mutateAsync(body);
      discard();
    } catch {
      // The request's error toasts; the draft stays for another try.
    }
  };

  return (
    <>
      <UnsavedPageGuard changes={changes} onSave={() => void submit()} />
      <SectionStack>
        {notice}
        <Section title="Mode" aside={<ModesDocsLink />}>
          <div className="flex flex-col gap-3">
            {modeLocked && isFresh && (
              <Notice
                tone="info"
                title="There is no policy yet"
                action={
                  <Button asChild>
                    <Link href="/openappa">Create your policy</Link>
                  </Button>
                }
              >
                Saving your first policy turns guardrails on.
              </Notice>
            )}
            <ChoiceCards<GuardrailsMode>
              aria-label="Guardrails mode"
              value={draft.mode}
              onValueChange={(value) => set("mode", value)}
              disabled={!canEdit || modeLocked || saving}
              options={MODE_OPTIONS}
            />
            {changed.mode && saved.mode !== "off" && draft.mode !== "off" && (
              <SessionsNote />
            )}
          </div>
        </Section>
        <Section title="Approvals">
          <div className="flex flex-col gap-3">
            <ChoiceCards<PersonApproval>
              aria-label="Approvals"
              value={draft.personApproval}
              onValueChange={(value) => set("personApproval", value)}
              disabled={!canEdit || pinnedBy !== undefined || saving}
              options={APPROVAL_OPTIONS}
            />
            {pinnedBy ? (
              <p className="text-xs text-muted-foreground">
                Set by <code className="font-mono">{pinnedBy}</code>.
              </p>
            ) : (
              changed.personApproval && <SessionsNote />
            )}
          </div>
        </Section>
        <EnforcedMarks
          key={marksKey}
          marks={shownMarks}
          disabled={!canEdit || saving}
          onAdd={(mark) =>
            setMarks((current) => ({
              add: [...current.add.filter((each) => each !== mark), mark],
              remove: current.remove.filter((each) => each !== mark),
            }))
          }
          onRemove={(mark) =>
            setMarks((current) => ({
              add: current.add.filter((each) => each !== mark),
              remove: [...current.remove.filter((each) => each !== mark), mark],
            }))
          }
        />
        <Section title="Models">
          <Card className="space-y-6">
            <KeyModelRow
              label="Annotator"
              hint="Sets trust and audience for tool calls your policy has no rule for. By default, a fast model on the organization's default key."
              value={draft.annotator}
              onChange={(value) => set("annotator", value)}
              noneLabel="Organization default"
              disabled={!canEdit || saving}
            />
            <KeyModelRow
              label="Review summary"
              hint="Summarizes a call waiting for approval above its arguments. The arguments are sent to this model."
              value={draft.reviewSummary}
              onChange={(value) => set("reviewSummary", value)}
              noneLabel="Off"
              disabled={!canEdit || saving}
            />
          </Card>
        </Section>
        <Section title="Other clients" description={<ClientCoverage />}>
          <ChoiceCards<ClientAction>
            aria-label="Requests from other clients"
            value={draft.unsupportedClientAction}
            onValueChange={(value) => set("unsupportedClientAction", value)}
            disabled={!canEdit || saving}
            options={CLIENT_OPTIONS}
          />
        </Section>
        {children}
      </SectionStack>
      {canEdit && (
        <SaveBar
          changes={changes}
          problem={problem}
          saving={saving}
          onDiscard={discard}
          onSave={() => void submit()}
        />
      )}
    </>
  );
}

// ===

/** Mirrors the backend's EnforcedMarksSchema for one mark. */
const MAX_MARK_LENGTH = 128;

const MODE_OPTIONS: {
  value: GuardrailsMode;
  title: string;
  description: string;
}[] = [
  { value: "off", title: "Off", description: "Your policy isn't applied." },
  {
    value: "observe",
    title: "Observe",
    description:
      "Calls are checked and recorded; the platform answers remedies.",
  },
  {
    value: "enforce",
    title: "Enforce",
    description: "Calls run only as your policy allows.",
  },
];

const APPROVAL_OPTIONS: {
  value: PersonApproval;
  title: string;
  description: string;
}[] = [
  {
    value: "ask",
    title: "Ask the person",
    description: "The person in the session answers.",
  },
  {
    value: "auto_unattended",
    title: "Automatic in Agent Runtime",
    description:
      "The platform answers in sessions opened with an Agent Runtime credential.",
  },
  {
    value: "auto_everywhere",
    title: "Always automatic",
    description: "The platform answers in every session.",
  },
];

const CLIENT_OPTIONS: {
  value: ClientAction;
  title: string;
  description: string;
}[] = [
  {
    value: "bypass",
    title: "Allowed",
    description: "Their model calls work, but guardrails don't check them.",
  },
  {
    value: "block",
    title: "Blocked",
    description:
      "Their model calls fail with an error saying how to add support.",
  },
];

function draftOf(deployment: Deployment): Draft {
  return {
    mode: deployment.mode,
    personApproval: deployment.personApproval,
    annotator: keyModelOf(
      deployment.annotatorLlmApiKeyId,
      deployment.annotatorModelId,
      deployment.annotatorModelPoolId,
    ),
    reviewSummary: keyModelOf(
      deployment.reviewSummaryLlmApiKeyId,
      deployment.reviewSummaryModelId,
      deployment.reviewSummaryModelPoolId,
    ),
    unsupportedClientAction: deployment.unsupportedClientAction,
  };
}

/** A saved pool hides the member it keeps as the key and model. */
function keyModelOf(
  keyId: string | null,
  modelId: string | null,
  poolId: string | null,
): KeyModel {
  return poolId
    ? { keyId: null, modelId: null, poolId }
    : { keyId, modelId, poolId: null };
}

function sameKeyModel(a: KeyModel, b: KeyModel) {
  return (
    a.poolId === b.poolId &&
    a.keyId === b.keyId &&
    (a.keyId === null || a.modelId === b.modelId)
  );
}

function markProblem(mark: string, marks: string[]): string | null {
  if (!mark) return "Enter a mark.";
  if (mark.length > MAX_MARK_LENGTH)
    return `Use at most ${MAX_MARK_LENGTH} characters.`;
  if (mark.includes("\u0000")) return "A mark can't contain NUL.";
  if (marks.includes(mark)) return "Already in the list.";
  return null;
}

/** A session follows the mode and approvals it opened with for its whole life. */
function SessionsNote() {
  return (
    <p className="text-xs text-muted-foreground">
      Applies to sessions that start after you save. Sessions already open, and
      forks of them, keep the setting they started with.
    </p>
  );
}

/**
 * Marks that Observe and automatic approval never answer for. The list
 * changes in the draft; Save applies it to the list as saved then.
 */
function EnforcedMarks({
  marks,
  disabled,
  onAdd,
  onRemove,
}: {
  marks: string[];
  disabled: boolean;
  onAdd: (mark: string) => void;
  onRemove: (mark: string) => void;
}) {
  const [adding, setAdding] = useState(false);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();
  const add = () => {
    const mark = value.trim();
    const problem = markProblem(mark, marks);
    if (problem) {
      setError(problem);
      return;
    }
    onAdd(mark);
    setValue("");
    setError(null);
  };
  return (
    <Section title="Approvals that need a person">
      <RowList
        add={
          adding ? (
            <div className="flex flex-col gap-1 px-4 py-2">
              <div className="flex items-center gap-2">
                <Input
                  autoFocus
                  aria-label="New enforced mark"
                  aria-invalid={!!error}
                  aria-describedby={error ? errorId : undefined}
                  placeholder="human-approval"
                  className="font-mono"
                  value={value}
                  disabled={disabled}
                  onChange={(event) => {
                    setValue(event.target.value);
                    setError(null);
                  }}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      setAdding(false);
                      setValue("");
                      setError(null);
                      return;
                    }
                    if (event.key !== "Enter" || event.nativeEvent.isComposing)
                      return;
                    // Enter adds the mark here; it doesn't save the page.
                    event.preventDefault();
                    add();
                  }}
                />
                <Button type="button" disabled={disabled} onClick={add}>
                  Add
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => {
                    setAdding(false);
                    setValue("");
                    setError(null);
                  }}
                >
                  Cancel
                </Button>
              </div>
              {error && (
                <p id={errorId} role="alert" className="text-xs text-danger">
                  {error}
                </p>
              )}
            </div>
          ) : (
            <RowListAdd disabled={disabled} onClick={() => setAdding(true)}>
              Add mark
            </RowListAdd>
          )
        }
      >
        {marks.map((mark) => (
          <RowListItem
            key={mark}
            title={<span className="font-mono">{mark}</span>}
            onRemove={disabled ? undefined : () => onRemove(mark)}
            removeLabel={`Remove ${mark}`}
          />
        ))}
      </RowList>
      <p className="text-xs text-muted-foreground">
        In Observe and with automatic approval, calls with these marks still
        wait for a person.
      </p>
    </Section>
  );
}

/**
 * A model OpenAPPA asks, as a key and one of its models. No key is
 * `noneLabel`: the organization default for the annotator, Off for review
 * summaries. A personal subscription, which only its owner may use, is never
 * offered: these run for whoever's session is checked.
 */
function KeyModelRow({
  label,
  hint,
  value,
  onChange,
  noneLabel,
  disabled,
}: {
  label: string;
  hint: string;
  value: KeyModel;
  onChange: (value: KeyModel) => void;
  noneLabel: string;
  disabled: boolean;
}) {
  const { data: apiKeys } = useAvailableLlmProviderApiKeys({
    includeKeyId: value.keyId ?? undefined,
    toastOnError: false,
  });
  const keys = useMemo(
    () =>
      (apiKeys ?? []).filter(
        (key) =>
          providerSupportsChat(key.provider) && !isPersonalSubscription(key),
      ),
    [apiKeys],
  );
  const { options, loading } = useKeyModelOptions(value.keyId);
  const { data: pools = [] } = useAvailableModelPools();
  const organizationDefault = noneLabel === "Organization default";
  return (
    <div className="@container space-y-2">
      <div>
        <p className="text-sm font-medium text-strong">{label}</p>
        <p className="text-xs text-muted-foreground">{hint}</p>
      </div>
      <div className="grid gap-2 @md:grid-cols-2">
        <LlmProviderApiKeyDropdown
          triggerVariant="kit"
          availableKeys={keys}
          selectedApiKeyId={value.keyId}
          disabled={disabled}
          open={false}
          onOpenChange={() => {}}
          onSelectKey={(keyId) => {
            if (keyId !== value.keyId)
              onChange({ keyId, modelId: null, poolId: null });
          }}
          pools={pools}
          selectedPoolId={value.poolId}
          onSelectPool={(poolId) =>
            onChange({ keyId: null, modelId: null, poolId })
          }
          {...(organizationDefault
            ? {
                allowOrganizationDefault: true,
                organizationDefaultSelected: !value.keyId && !value.poolId,
                onSelectOrganizationDefault: () =>
                  onChange({ keyId: null, modelId: null, poolId: null }),
              }
            : {
                allOptionLabel: noneLabel,
                allOptionSelected: !value.keyId && !value.poolId,
                onSelectAllOption: () =>
                  onChange({ keyId: null, modelId: null, poolId: null }),
              })}
          triggerAriaLabel={`${label} key`}
        />
        {!value.poolId && (
          <LlmModelSearchableSelect
            variant="kit"
            ariaLabel={`${label} model`}
            value={value.keyId ? (value.modelId ?? "") : ""}
            onValueChange={(modelId) =>
              onChange({ keyId: value.keyId, modelId, poolId: null })
            }
            options={options}
            placeholder={
              !value.keyId
                ? noneLabel
                : loading
                  ? "Loading models…"
                  : "Select model"
            }
            disabled={disabled || !value.keyId || loading}
          />
        )}
      </div>
    </div>
  );
}

/** Which clients guardrails follow, with the docs links that say more. */
function ClientCoverage() {
  const appName = useAppName();
  return (
    <>
      <span>Guardrails follow {appName} chat, Claude Code, Codex, and </span>
      <DocsLink page={DocsPage.PlatformAiToolGuardrailsClients}>more</DocsLink>
      <span>, plus any client that sends </span>
      <DocsLink
        page={DocsPage.PlatformAiToolGuardrailsClients}
        anchor="session-headers"
      >
        OpenAPPA session headers
      </DocsLink>
      <span>.</span>
    </>
  );
}

function ModesDocsLink() {
  const href = getVisibleDocsUrl(
    getDocsUrl(DocsPage.PlatformAiToolGuardrails, "off-observe-and-enforce"),
  );
  if (!href) return null;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-sm text-link hover:underline"
    >
      How Observe differs from Enforce
    </a>
  );
}

/**
 * A docs link inside a sentence. A white-labeled deployment hides public docs
 * links; the words then stay as plain text so the sentence still reads whole.
 */
function DocsLink({
  page,
  anchor,
  children,
}: {
  page: DocsPage;
  anchor?: string;
  children: ReactNode;
}) {
  const href = getVisibleDocsUrl(getDocsUrl(page, anchor));
  if (!href) return <span>{children}</span>;
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="text-link hover:underline"
    >
      {children}
    </a>
  );
}
