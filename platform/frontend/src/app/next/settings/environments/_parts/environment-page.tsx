"use client";

import { MoreHorizontal, Pencil, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { DeleteEnvironmentDialog } from "@/app/mcp/registry/_parts/delete-environment-dialog";
import {
  EnvironmentFoldersDialog,
  type EnvironmentFoldersRun,
} from "@/app/mcp/registry/_parts/environment-folders-dialog";
import {
  buildEditorNetworkPolicy,
  resolveEditorDraftPolicy,
  resolveNetworkPolicyUpdate,
} from "@/app/mcp/registry/_parts/environment-policy-draft";
import { compileValidationRegex } from "@/app/mcp/registry/_parts/environment-validation-helpers";
import {
  type ProfileLabel,
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { Button } from "@/components/kit/button";
import { Card } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Field, Input, Textarea } from "@/components/kit/field";
import {
  Menu,
  MenuContent,
  MenuItem,
  MenuSeparator,
  MenuTrigger,
} from "@/components/kit/menu";
import { Notice } from "@/components/kit/notice";
import {
  PAGE_COLUMN_CLASS,
  PageBar,
  PageTitle,
  TitleInput,
} from "@/components/kit/page-header";
import { RowList, RowListItem } from "@/components/kit/row-list";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Select } from "@/components/kit/select";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentWithAssignedCount,
  useCreateEnvironment,
  useK8sCapabilities,
  useUpdateEnvironment,
} from "@/lib/environment.query";
import { useIacManagedLockReason } from "@/lib/hooks/use-iac-managed-lock";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  type EnvironmentFoldersPreview,
  useAppaGithubSync,
  useCheckEnvironmentFolders,
} from "@/lib/openappa-github-sync.query";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateDefaultEnvironment,
} from "@/lib/organization.query";
import { cn } from "@/lib/utils/tailwind";
import { type EgressDraft, EgressFields } from "./egress-fields";
import { ENVIRONMENTS_HREF, environmentHref } from "./links";

type Mode = "create" | "edit" | "default";

/**
 * One page for an environment: the same while it is created, once it exists,
 * and for the organization's Default environment, which has no labels,
 * access list or Delete. Every section is edited in place; one bar at the
 * bottom saves them together. Moving an environment that runs MCP servers
 * to another namespace restarts them, so that save asks first.
 */
export function EnvironmentPage({
  environment,
  defaultAssignedCount,
}: {
  /** The saved environment; omitted on the New page and for Default. */
  environment?: EnvironmentWithAssignedCount;
  /** Marks the page as the Default environment's: its MCP server count. */
  defaultAssignedCount?: number;
}) {
  const isDefault = defaultAssignedCount !== undefined;
  const mode: Mode = isDefault ? "default" : environment ? "edit" : "create";
  const router = useRouter();
  const searchParams = useSearchParams();
  const defaultEnvironment = useDefaultEnvironment();
  const { isSuccess: orgLoaded } = useOrganization();
  const { data: canUpdate } = useHasPermissions({ environment: ["update"] });
  const { data: canDelete } = useHasPermissions({ environment: ["delete"] });
  const lockedReason = useIacManagedLockReason(environment?.labels ?? []);
  const editable = mode === "create" || (canUpdate === true && !lockedReason);
  const { data: capabilities } = useK8sCapabilities(canUpdate === true);
  const runtimeEnabled = useFeature("orchestratorK8sRuntime");
  const orchestratorNamespace = useFeature("orchestratorK8sNamespace");
  const environmentNamespaces = useFeature("environmentNamespaces");

  // ===== The draft: only what was changed, over what is saved =====
  const target =
    mode === "default"
      ? { ...defaultEnvironment, labels: [] as ProfileLabel[] }
      : environment;
  const originalPolicy = target?.networkPolicy ?? null;
  const saved = savedDraft({
    target,
    mode,
    orgDefaultPolicy: defaultEnvironment.networkPolicy,
    orgLoaded,
  });
  const [edits, setEdits] = useState<Partial<Draft>>({});
  const draft: Draft = { ...saved, ...edits };
  const patch = (next: Partial<Draft>) => {
    if (editable) setEdits((current) => ({ ...current, ...next }));
  };
  const changed = (field: keyof Draft) =>
    JSON.stringify(draft[field]) !== JSON.stringify(saved[field]);
  const egressDirty = EGRESS_FIELDS.some(changed);

  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const [labelsOpen, setLabelsOpen] = useState(false);
  const [ruleOpen, setRuleOpen] = useState(false);
  const [registriesOpen, setRegistriesOpen] = useState(false);
  const [registryDraft, setRegistryDraft] = useState("");
  const [registryError, setRegistryError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const [tried, setTried] = useState(false);
  const [confirmRestart, setConfirmRestart] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  const changes =
    mode === "create"
      ? []
      : [
          ...(changed("name") ? ["Name"] : []),
          ...(changed("description") ? ["Description"] : []),
          ...(changed("namespace") ? ["Namespace"] : []),
          ...(egressDirty ? ["Network egress"] : []),
          ...(permissionsDirty ? ["Permissions"] : []),
          ...(changed("validationRegex") ? ["Validation rule"] : []),
          ...(changed("trustedImageRegistries")
            ? ["Trusted image registries"]
            : []),
          ...(changed("labels") ? ["Labels"] : []),
        ];

  const trimmedName = draft.name.trim();
  const nameProblem = trimmedName ? null : "Enter a name.";
  const regexValue =
    draft.validationRegex.trim() === "" ? null : draft.validationRegex;
  const regexProblem =
    regexValue !== null && compileValidationRegex(regexValue) === null
      ? "Not a valid regular expression."
      : null;
  const problem = nameProblem ?? regexProblem;

  const create = useCreateEnvironment();
  const update = useUpdateEnvironment();
  const updateDefault = useUpdateDefaultEnvironment(
    "Default environment updated",
    "Failed to update default environment",
  );
  const [saving, setSaving] = useState(false);

  // Under Git sync, a new environment or a new name changes the
  // environments' folders on the policy repository: the save waits for the
  // dialog that shows that pull request, and follows it once confirmed.
  const guardrails = useFeature("openappaEnabled") === true;
  const sync = useAppaGithubSync({ enabled: guardrails });
  const syncing = guardrails && !!sync.data?.enabled && !!sync.data.source;
  const checkFolders = useCheckEnvironmentFolders();
  const [checkingFolders, setCheckingFolders] = useState(false);
  const [folders, setFolders] = useState<FoldersFlow | null>(null);
  // The folders being read: an answer for a save cancelled since is dropped.
  const asking = useRef(0);
  // What the restart confirmation saves once it is confirmed.
  const afterSave = useRef<SaveFollowUp | undefined>(undefined);
  const ranFolders = (run: EnvironmentFoldersRun) =>
    setFolders((current) => (current ? { ...current, run } : current));
  /** Once saved: the folders are looked at a moment after, so what the status says now is from before it. */
  const followFolders = async () => {
    const known = await sync.refetch();
    ranFolders({
      state: "saved",
      before: known.data?.environmentFolders?.checkedAt ?? null,
    });
  };

  const enforcementUnavailable =
    capabilities?.networkPolicy.enforcementStatus === "verified-not-enforced";
  const baselineLoaded =
    mode === "create" || originalPolicy !== null || orgLoaded;
  const trimmedNamespace = draft.namespace.trim();
  const willRestart =
    mode === "edit" &&
    !!environment &&
    environment.assignedCatalogCount > 0 &&
    trimmedNamespace !== (environment.namespace ?? "");

  // A link to the egress policy (`?section=egress`) lands on that section.
  const egressSection = useRef<HTMLDivElement>(null);
  const linkedSection = searchParams.get("section");
  useEffect(() => {
    if (linkedSection === "egress")
      egressSection.current?.scrollIntoView({ block: "start" });
  }, [linkedSection]);

  const body = () => {
    const labels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    return {
      name: trimmedName,
      namespace: trimmedNamespace === "" ? null : trimmedNamespace,
      description: draft.description.trim() || null,
      ...resolveNetworkPolicyUpdate({
        mode,
        egressDirty,
        originalPolicy,
        orgLoaded,
        networkPolicy: buildEditorNetworkPolicy({
          enforcementUnavailable,
          egressMode: draft.egressMode,
          domainPreset: draft.domainPreset,
          allowedDomainsText: draft.allowedDomainsText,
          allowedCidrsText: draft.allowedCidrsText,
          originalPolicy,
        }),
      }),
      validationRegex: regexValue,
      trustedImageRegistries:
        draft.trustedImageRegistries.length > 0
          ? draft.trustedImageRegistries
          : null,
      labels,
    };
  };

  const handleCreate = async () => {
    setTried(true);
    if (problem || create.isPending || folders) return;
    // A new environment's folder is the same starter files for every one:
    // under Git sync its save starts at once, and the dialog follows it.
    if (syncing) {
      setFolders({ name: trimmedName, preview: undefined, run: SAVING });
      try {
        // The dialog says how it went: no toast says it over it.
        const created = await create.mutateAsync({ ...body(), quiet: true });
        if (!created) throw new Error(SAVE_FAILED);
        setFolders((current) =>
          current ? { ...current, created: created.id } : current,
        );
        await followFolders();
      } catch (error) {
        ranFolders({ state: "failed", reason: reasonOf(error) });
      }
      return;
    }
    const created = await create.mutateAsync(body());
    if (created) router.push(environmentHref(created.id));
  };

  const doSave = async (after?: SaveFollowUp) => {
    if (saving) return;
    setSaving(true);
    try {
      if (permissionsDirty && permissionsSave.current) {
        await permissionsSave.current();
      }
      const fieldsChanged = changes.some((change) => change !== "Permissions");
      if (fieldsChanged) {
        const { labels, ...rest } = body();
        const result =
          mode === "default"
            ? await updateDefault.mutateAsync(rest)
            : environment
              ? await update.mutateAsync({
                  id: environment.id,
                  body: { ...rest, labels },
                  // Followed in the folders' dialog, which says how it went.
                  ...(after ? { quiet: true } : {}),
                })
              : null;
        if (!result) {
          after?.onFailed(SAVE_FAILED);
          return;
        }
      }
      setEdits({});
      setRevision((current) => current + 1);
      setPermissionsDirty(false);
      setTried(false);
      setConfirmRestart(false);
      await after?.onSaved();
    } catch (error) {
      // The request's own toast says what failed, or the folders' dialog
      // does; the edits stay.
      after?.onFailed(reasonOf(error));
      if (after) setConfirmRestart(false);
    } finally {
      setSaving(false);
    }
  };
  const proceed = (after?: SaveFollowUp) => {
    if (willRestart) {
      afterSave.current = after;
      setConfirmRestart(true);
    } else void doSave(after);
  };
  /** Saves, with the folders' dialog following the save. */
  const saveFollowed = () => {
    ranFolders(SAVING);
    proceed({
      onSaved: followFolders,
      onFailed: (reason) => ranFolders({ state: "failed", reason }),
    });
  };
  const handleSave = () => {
    setTried(true);
    if (problem || saving || checkingFolders || changes.length === 0) return;
    if (
      !guardrails ||
      mode !== "edit" ||
      !environment ||
      trimmedName === environment.name
    ) {
      proceed();
      return;
    }
    // What a rename writes on the policy repository is shown before it.
    // Under Git sync the dialog opens at once and says it once it is read;
    // where it is not known to be on, the save is held until it is read,
    // and one that writes nothing there is saved straight away.
    const turn = ++asking.current;
    const flow = { from: environment.name, name: trimmedName };
    if (syncing) setFolders({ ...flow, preview: undefined, run: IDLE });
    else setCheckingFolders(true);
    checkFolders({ environmentId: environment.id, name: trimmedName })
      .then(
        (preview) => {
          if (asking.current !== turn) return;
          if (preview && (syncing || preview.outcome === "moves"))
            setFolders({ ...flow, preview, run: IDLE });
          else {
            setFolders(null);
            proceed();
          }
        },
        () => {
          if (asking.current !== turn) return;
          setFolders(null);
          proceed();
        },
      )
      .finally(() => setCheckingFolders(false));
  };
  const discard = () => {
    setEdits({});
    setRevision((current) => current + 1);
    setPermissionsDirty(false);
    setTried(false);
    setRegistryDraft("");
    setRegistryError(null);
  };

  const addRegistry = () => {
    const value = registryDraft.trim();
    if (!value) return;
    // As the API checks each entry, so one bad entry doesn't fail the save.
    if (!/^[a-z0-9._:/-]+$/i.test(value) || value.length > 255) {
      setRegistryError(
        "Use only letters, numbers and . _ : / - (e.g. ghcr.io/acme).",
      );
      return;
    }
    if (!draft.trustedImageRegistries.includes(value))
      patch({
        trustedImageRegistries: [...draft.trustedImageRegistries, value],
      });
    setRegistryDraft("");
    setRegistryError(null);
  };

  // The current value stays listed, so a namespace that predates the
  // configured list is never dropped.
  const namespaceOptions = [
    {
      value: NAMESPACE_DEFAULT,
      label:
        runtimeEnabled && orchestratorNamespace
          ? `Use default (${orchestratorNamespace})`
          : "Use default",
    },
    ...Array.from(
      new Set(
        [...(environmentNamespaces ?? []), trimmedNamespace].filter(Boolean),
      ),
    ).map((namespace) => ({ value: namespace, label: namespace })),
  ];

  const refusal =
    mode === "create"
      ? null
      : (lockedReason ??
        (canUpdate === false ? "Your role can't change environments" : null));
  const deleteRefusal =
    lockedReason ??
    (environment?.builtIn
      ? "This environment runs the built-in SRE agent and can't be deleted"
      : canDelete === false
        ? "Your role can't delete environments"
        : null);

  return (
    <>
      <PageBar
        back={{ label: "Environments", href: ENVIRONMENTS_HREF }}
        actions={
          mode !== "create" && (
            <Menu>
              <MenuTrigger asChild>
                <Button
                  type="button"
                  variant="ghost"
                  icon
                  aria-label="More actions"
                >
                  <MoreHorizontal />
                </Button>
              </MenuTrigger>
              <MenuContent
                align="end"
                onCloseAutoFocus={(event) => {
                  if (!renameRequested.current) return;
                  renameRequested.current = false;
                  event.preventDefault();
                  nameInput.current?.focus();
                  nameInput.current?.select();
                }}
              >
                <MenuItem
                  icon={<Pencil />}
                  reason={refusal}
                  onSelect={() => {
                    renameRequested.current = true;
                  }}
                >
                  Rename
                </MenuItem>
                {environment && (
                  <>
                    <MenuSeparator />
                    <MenuItem
                      destructive
                      icon={<Trash2 />}
                      reason={deleteRefusal}
                      onSelect={() => setConfirmDelete(true)}
                    >
                      Delete
                    </MenuItem>
                  </>
                )}
              </MenuContent>
            </Menu>
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        <UnsavedPageGuard
          changes={changes}
          onSave={() => void (mode === "create" ? handleCreate() : doSave())}
        />
        <PageTitle
          title={
            editable ? (
              <TitleInput
                ref={nameInput}
                value={draft.name}
                onChange={(name) => patch({ name: name.slice(0, 50) })}
                placeholder="Environment name"
                invalid={tried && !!nameProblem}
              />
            ) : (
              <h1 className="truncate text-2xl leading-8 font-medium text-strong">
                {saved.name}
              </h1>
            )
          }
          error={tried ? nameProblem : null}
          chips={
            mode !== "create" && (
              <>
                {mode === "default" && saved.name !== "Default" && (
                  <Chip>Default environment</Chip>
                )}
                {environment?.builtIn && <Chip>Built in</Chip>}
                <Chip>
                  {`Runs ${serverCount(
                    environment?.assignedCatalogCount ??
                      defaultAssignedCount ??
                      0,
                  )}`}
                </Chip>
              </>
            )
          }
        />

        {refusal && (
          <div className="pt-8">
            <Notice tone="info" title="You can view this environment">
              {refusal}.
            </Notice>
          </div>
        )}

        <div className="pt-12 pb-16">
          <SectionStack>
            <Section title="Description">
              <Card>
                <Textarea
                  aria-label="Description"
                  value={draft.description}
                  onChange={(event) =>
                    patch({ description: event.target.value })
                  }
                  readOnly={!editable}
                  maxLength={500}
                  placeholder="What runs here, and who it is for"
                  rows={2}
                />
              </Card>
            </Section>

            <Section title="Namespace">
              <Card>
                <Select
                  aria-label="Namespace"
                  options={namespaceOptions}
                  value={trimmedNamespace || NAMESPACE_DEFAULT}
                  onValueChange={(value) =>
                    patch({
                      namespace: value === NAMESPACE_DEFAULT ? "" : value,
                    })
                  }
                  disabled={!editable}
                />
              </Card>
            </Section>

            <div ref={egressSection} className="scroll-mt-8">
              <Section title="Network egress">
                <Card>
                  <EgressFields
                    value={draft}
                    onChange={patch}
                    capabilities={capabilities}
                    baselineLoaded={baselineLoaded}
                    disabled={!editable}
                  />
                </Card>
              </Section>
            </div>

            {/* Only a saved environment has an id to hang grants on; the
                Default environment is open to all. */}
            {environment && (
              <ResourceAccessSection
                key={`access-${revision}`}
                resource="environment"
                id={environment.id}
                labels={environment.labels}
                registerSave={(save) => {
                  permissionsSave.current = save;
                }}
                onDirtyChange={setPermissionsDirty}
                variant="kit"
              />
            )}

            <Section
              title="Validation rule"
              action="Add validation rule"
              open={ruleOpen || draft.validationRegex !== ""}
              onOpen={() => {
                if (editable) setRuleOpen(true);
              }}
              error={tried ? regexProblem : null}
            >
              <Card>
                <Field
                  label="Allowed config values"
                  hint="Config values entered when installing here must match this regular expression. To block a word, use a negative lookahead."
                  error={regexProblem}
                >
                  <Input
                    value={draft.validationRegex}
                    onChange={(event) =>
                      patch({ validationRegex: event.target.value })
                    }
                    placeholder="^(?!.*(prod|production)).*$"
                    className="font-mono"
                    readOnly={!editable}
                  />
                </Field>
              </Card>
            </Section>

            {runtimeEnabled && (
              <Section
                title="Trusted image registries"
                action="Add registry"
                open={registriesOpen || draft.trustedImageRegistries.length > 0}
                onOpen={() => {
                  if (editable) setRegistriesOpen(true);
                }}
              >
                <RowList
                  add={
                    editable && (
                      <form
                        className="flex items-start gap-2 px-4 py-2"
                        onSubmit={(event) => {
                          event.preventDefault();
                          addRegistry();
                        }}
                      >
                        <Field
                          label="Registry"
                          className="min-w-0 flex-1 [&>[data-slot=label]]:sr-only"
                          error={registryError}
                        >
                          <Input
                            value={registryDraft}
                            onChange={(event) => {
                              setRegistryDraft(event.target.value);
                              setRegistryError(null);
                            }}
                            onKeyDown={(event) => {
                              // Adds the registry; the page's Save waits.
                              if (event.key === "Enter") {
                                event.preventDefault();
                                addRegistry();
                              }
                            }}
                            placeholder="ghcr.io/acme"
                            className="font-mono"
                          />
                        </Field>
                        <Button type="submit">
                          <Plus aria-hidden />
                          Add
                        </Button>
                      </form>
                    )
                  }
                >
                  {draft.trustedImageRegistries.map((registry) => (
                    <RowListItem
                      key={registry}
                      title={<span className="font-mono">{registry}</span>}
                      onRemove={
                        editable
                          ? () =>
                              patch({
                                trustedImageRegistries:
                                  draft.trustedImageRegistries.filter(
                                    (each) => each !== registry,
                                  ),
                              })
                          : undefined
                      }
                      removeLabel={`Remove ${registry}`}
                    />
                  ))}
                </RowList>
              </Section>
            )}

            {mode !== "default" && (
              <Section
                title="Labels"
                action="Add label"
                open={labelsOpen || draft.labels.length > 0}
                onOpen={() => {
                  if (editable) setLabelsOpen(true);
                }}
              >
                <Card>
                  <ProfileLabels
                    key={`labels-${revision}`}
                    ref={labelsRef}
                    showLabel={false}
                    labels={draft.labels}
                    onLabelsChange={(labels) => patch({ labels })}
                  />
                </Card>
              </Section>
            )}
          </SectionStack>
        </div>

        {mode === "create" ? (
          <SaveBar
            create={{ label: "Add environment", cancelHref: ENVIRONMENTS_HREF }}
            problem={tried ? problem : null}
            saving={create.isPending || folders !== null}
            onSave={() => void handleCreate()}
          />
        ) : (
          editable && (
            <SaveBar
              changes={changes}
              problem={tried ? problem : null}
              saving={saving || checkingFolders}
              onDiscard={discard}
              onSave={handleSave}
            />
          )
        )}
      </div>

      {environment && (
        <ConfirmDialog
          open={confirmRestart}
          onOpenChange={(open) => {
            setConfirmRestart(open);
            if (open || !afterSave.current) return;
            // The folders' dialog waits again for its own confirmation.
            afterSave.current = undefined;
            ranFolders(IDLE);
          }}
          variant="primary"
          title={`Restart ${serverCount(environment.assignedCatalogCount)} now?`}
          description="They move to the new namespace, so each one restarts as the change saves."
          confirmLabel="Save and restart"
          pendingLabel="Saving…"
          isPending={saving}
          onConfirm={() => {
            const after = afterSave.current;
            afterSave.current = undefined;
            void doSave(after);
          }}
        />
      )}
      {folders && (
        <EnvironmentFoldersDialog
          open
          variant="kit"
          {...(folders.from !== undefined ? { from: folders.from } : {})}
          name={folders.name}
          preview={folders.preview}
          run={folders.run}
          onCancel={() => {
            asking.current += 1;
            setFolders(null);
          }}
          onConfirm={saveFollowed}
          onDone={() => {
            setFolders(null);
            // A new environment opens on its own page once it is made.
            if (folders.created && folders.run.state !== "failed")
              router.push(environmentHref(folders.created));
          }}
        />
      )}
      {environment && confirmDelete && (
        <DeleteEnvironmentDialog
          target={environment}
          onClose={() => {
            setConfirmDelete(false);
          }}
          onDeleted={() => router.push(ENVIRONMENTS_HREF)}
        />
      )}
    </>
  );
}

// === Internal helpers

/** The folders' dialog, for a new environment or a rename under Git sync. */
type FoldersFlow = {
  /** The name before a rename; absent for a new environment. */
  from?: string;
  /** The name it is saved under. */
  name: string;
  /** What the save writes there; absent while it is read, or for a new one. */
  preview: EnvironmentFoldersPreview | undefined;
  run: EnvironmentFoldersRun;
  /** The new environment, once it is made. */
  created?: string;
};

/** What a save the folders' dialog follows reports to it. */
type SaveFollowUp = {
  onSaved: () => void | Promise<void>;
  onFailed: (reason: string) => void;
};

const IDLE: EnvironmentFoldersRun = { state: "idle" };
const SAVING: EnvironmentFoldersRun = { state: "saving" };
const SAVE_FAILED = "The environment could not be saved";

function reasonOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : SAVE_FAILED;
}

type Draft = EgressDraft & {
  name: string;
  description: string;
  namespace: string;
  validationRegex: string;
  trustedImageRegistries: string[];
  labels: ProfileLabel[];
};

const EGRESS_FIELDS = [
  "egressMode",
  "domainPreset",
  "allowedDomainsText",
  "allowedCidrsText",
] as const satisfies (keyof Draft)[];

const NAMESPACE_DEFAULT = "\u0000default";

function savedDraft({
  target,
  mode,
  orgDefaultPolicy,
  orgLoaded,
}: {
  target:
    | {
        name: string;
        description: string | null;
        namespace: string | null;
        networkPolicy: EnvironmentWithAssignedCount["networkPolicy"];
        validationRegex: string | null;
        trustedImageRegistries: string[] | null;
        labels: ProfileLabel[];
      }
    | undefined;
  mode: Mode;
  orgDefaultPolicy: EnvironmentWithAssignedCount["networkPolicy"];
  orgLoaded: boolean;
}): Draft {
  const policy = resolveEditorDraftPolicy({
    mode,
    policy: target?.networkPolicy ?? null,
    orgDefaultPolicy,
    policyLoaded: orgLoaded,
  });
  return {
    name: target?.name ?? "",
    description: target?.description ?? "",
    namespace: target?.namespace ?? "",
    egressMode: policy.egressMode,
    domainPreset: policy.domainPreset,
    allowedDomainsText: policy.allowedDomains.join("\n"),
    allowedCidrsText: policy.allowedCidrs.join("\n"),
    validationRegex: target?.validationRegex ?? "",
    trustedImageRegistries: target?.trustedImageRegistries ?? [],
    labels: target?.labels ?? [],
  };
}

function serverCount(count: number) {
  return count === 1 ? "1 MCP server" : `${count} MCP servers`;
}
