"use client";

import {
  GIT_PROVIDER_LABELS,
  INVALID_SKILL_DESCRIPTION_LEAD,
  INVALID_SKILL_NAME_LEAD,
  SKILL_DESCRIPTION_RULE,
  SKILL_DESCRIPTION_SPEC_URL,
  SKILL_NAME_RULE,
  SKILL_NAME_SPEC_URL,
} from "@archestra/shared";
import {
  Download,
  GitBranch,
  History,
  Lock,
  MessageSquare,
  MoreHorizontal,
  Pencil,
  RefreshCw,
  Trash2,
  UserRound,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { SkillDetail } from "@/app/skills/_parts/github-sync-panel";
import {
  ImportSkillsDialog,
  type IndexedSkillSelection,
} from "@/app/skills/_parts/import-skills-dialog";
import { SkillContentEditor } from "@/app/skills/_parts/skill-content-editor";
import {
  blankSkillDraft,
  buildSkillSaveBody,
  isSyncedGithubSkill,
  type SkillDraft,
  skillArchiveFiles,
  skillDraftFromSkill,
  skillDraftGap,
} from "@/app/skills/_parts/skill-draft";
import { SkillVersionHistoryDialog } from "@/app/skills/_parts/skill-version-history-dialog";
import { useNoVisibleSkills } from "@/app/skills/_parts/use-no-visible-skills";
import {
  skillDescriptionProblem,
  type SkillNameProblem,
  useSkillNameProblem,
} from "@/app/skills/_parts/use-skill-name-problem";
import { AgentIconPicker } from "@/components/agent-icon-picker";
import {
  ProfileLabels,
  type ProfileLabelsRef,
} from "@/components/agent-labels";
import { creatorLabel } from "@/components/created-by-cell";
import { useDownloadFiles } from "@/components/file-workspace/download-files-button";
import { Button } from "@/components/kit/button";
import { Card, EditCard } from "@/components/kit/card";
import { Chip } from "@/components/kit/chip";
import { ConfirmDialog } from "@/components/kit/dialog";
import { Field, Textarea } from "@/components/kit/field";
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
import { RecordStepper } from "@/components/kit/record-stepper";
import { SaveBar } from "@/components/kit/save-bar";
import { Section, SectionStack } from "@/components/kit/section";
import { Tabs } from "@/components/kit/tabs";
import { Tooltip } from "@/components/kit/tooltip";
import { UnsavedPageGuard } from "@/components/kit/unsaved-page-guard";
import Link from "@/components/link";
import { ResourceAccessSection } from "@/components/resource-access-section";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { formatPermissionConstraint } from "@/lib/auth/auth.utils";
import { notYoursToChange } from "@/lib/design/resource-lexicon";
import { useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { setManifestFrontmatterField } from "@/lib/skills/manifest-compose";
import type { SkillManifestProblem } from "@/lib/skills/manifest-problem";
import {
  findFrontmatterNotKept,
  parseManifestFields,
} from "@/lib/skills/manifest-read";
import {
  parseRepoFromSourceRef,
  repositoryLabel,
} from "@/lib/skills/skill-source";
import {
  type SkillCatalogResult,
  useCreateSkill,
  useUpdateSkill,
} from "@/lib/skills/skill.query";
import { useSkillAccess } from "@/lib/skills/use-skill-access";
import { cn } from "@/lib/utils/tailwind";
import { DeleteSkillsDialog } from "./delete-skill-dialogs";
import { EnvironmentsSection } from "./environments-section";
import { GitSourceSection } from "./git-source-section";
import { useSkillNeighbours } from "./list-order";
import { skillChanges } from "./skill-changes";
import {
  resolveSkillPageSection,
  SKILLS_LIST_HREF,
  skillPageHref,
  standaloneChatHref,
} from "./skill-list-model";
import { SkillUsagePanel } from "./skill-usage-panel";
import { StartFromSection } from "./start-from-section";

const EDITOR_CLASS = "h-[calc(100dvh-16rem)] min-h-[28rem] max-h-[48rem]";

/**
 * One page for a skill, the same while it is created and once it exists.
 * The name is the title, edited in place; description, instructions and
 * files, who can use it, environments, labels and icon are sections; one
 * bar at the bottom saves them together. A saved skill has a Usage tab.
 */
export function SkillPage({
  skill,
  isGone = false,
  onDeleted,
}: {
  /** The saved skill; omitted on the New page. */
  skill?: SkillDetail;
  /** The skill was deleted elsewhere; this is the last copy held. */
  isGone?: boolean;
  onDeleted?: () => void;
}) {
  const isNew = !skill;
  const router = useRouter();
  const searchParams = useSearchParams();
  const { data: session } = useSession();
  const neighbours = useSkillNeighbours(skill?.id);
  const nameInput = useRef<HTMLInputElement>(null);
  const renameRequested = useRef(false);

  // ===== Access =====
  const {
    canModify,
    canUpdate,
    canEdit,
    canDelete,
    lockedReason,
    isPending: isAccessPending,
  } = useSkillAccess(skill);
  const { data: canCreate } = useHasPermissions({ skill: ["create"] });
  const { data: canChat } = useHasPermissions(
    { chat: ["read", "create"] },
    skill?.id,
  );
  const readOnly = !isNew && !isAccessPending && !canEdit;
  const synced = isSyncedGithubSkill(skill);
  const contentLocked = readOnly || synced;
  const notYours = skill
    ? notYoursToChange({ resource: "skill", scope: skill.scope })
    : null;
  const readOnlyReason = lockedReason
    ? lockedReason
    : canUpdate
      ? notYours
      : formatPermissionConstraint({ skill: ["update"] });
  const deleteReason = canDelete
    ? null
    : (lockedReason ??
      (canModify
        ? formatPermissionConstraint({ skill: ["delete"] })
        : notYours));

  // ===== Tabs (saved skills) =====
  const sectionParam = searchParams.get("section") ?? searchParams.get("tab");
  const section = resolveSkillPageSection(sectionParam);
  useEffect(() => {
    if (!skill) return;
    const wanted = section === "usage" ? "usage" : null;
    if (searchParams.get("section") === wanted && !searchParams.get("tab"))
      return;
    router.replace(skillPageHref(skill.id, section), { scroll: false });
  }, [searchParams, section, skill, router]);

  // ===== The draft =====
  // Seeded from the loaded skill; `base` is what it was seeded from and the
  // version a save is anchored to. A refetch is adopted only while nothing
  // is unsaved and it is not older than what this page wrote.
  const [blank] = useState(blankSkillDraft);
  const seed = useMemo(
    () => (skill ? skillDraftFromSkill(skill) : blank),
    [skill, blank],
  );
  const [draft, setDraft] = useState<SkillDraft>(seed);
  const [base, setBase] = useState<{ draft: SkillDraft; version: number }>({
    draft: seed,
    version: skill?.latestVersion ?? 0,
  });
  const [permissionsDirty, setPermissionsDirty] = useState(false);
  const permissionsSave = useRef<(() => Promise<void>) | null>(null);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  // Bumped by Discard and Save, so parts that keep their own edits (access,
  // labels) start over from what is saved.
  const [revision, setRevision] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const changes = leaving
    ? []
    : skillChanges({ draft, saved: base.draft, permissionsDirty });
  const isDirty = changes.length > 0;
  useEffect(() => {
    if (!skill || isDirty || skill.latestVersion < base.version) return;
    setDraft(seed);
    setBase({ draft: seed, version: skill.latestVersion });
  }, [skill, isDirty, seed, base.version]);
  const patch = (next: Partial<SkillDraft>) =>
    setDraft((prev) => ({ ...prev, ...next }));

  const [openSections, setOpenSections] = useState<Set<string>>(
    () => new Set(),
  );
  const open = (name: string) =>
    setOpenSections((prev) => new Set(prev).add(name));
  const close = (name: string) =>
    setOpenSections((prev) => {
      const next = new Set(prev);
      next.delete(name);
      return next;
    });

  const discard = useCallback(() => {
    setDraft(seed);
    setBase({ draft: seed, version: skill?.latestVersion ?? 0 });
    setPermissionsDirty(false);
    setOpenSections(new Set());
    setRevision((r) => r + 1);
  }, [seed, skill?.latestVersion]);

  // ===== Problems =====
  const parsed = useMemo(
    () => parseManifestFields(draft.manifest),
    [draft.manifest],
  );
  const [refused, setRefused] = useState<SkillManifestProblem | null>(null);
  const manifestProblem = refused?.manifest === draft.manifest ? refused : null;
  const createSkill = useCreateSkill({ onManifestProblem: setRefused });
  const updateSkill = useUpdateSkill({ onManifestProblem: setRefused });
  const nameProblem = useSkillNameProblem({
    name: parsed.name,
    originalName: skill?.name ?? null,
    ownerId: skill ? skill.authorId : session?.user?.id,
    skillId: skill?.id ?? createSkill.data?.id,
  });
  const descriptionProblem = skillDescriptionProblem({
    description: parsed.description,
    originalDescription: skill?.description ?? null,
  });
  const gap =
    skillDraftGap(parsed) ?? nameProblem?.message ?? descriptionProblem;
  const problem = isGone
    ? "This skill was deleted, so changes can't be saved."
    : gap;
  const notKept = useMemo(
    () => (contentLocked ? null : findFrontmatterNotKept(draft.manifest)),
    [draft.manifest, contentLocked],
  );

  // ===== Save and create =====
  const [saving, setSaving] = useState(false);
  const handleSave = async () => {
    if (!skill || problem) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const submitted = { ...draft, labels: finalLabels };
    setSaving(true);
    try {
      if (permissionsDirty) await permissionsSave.current?.();
      const contentChanged = skillChanges({
        draft: submitted,
        saved: base.draft,
      }).length;
      if (contentChanged === 0) {
        setPermissionsDirty(false);
        setRevision((r) => r + 1);
        return;
      }
      const saved = await updateSkill
        .mutateAsync({
          id: skill.id,
          body: buildSkillSaveBody(submitted, skill, base.version),
        })
        .catch(() => null);
      if (!saved) return;
      setBase({ draft: submitted, version: saved.latestVersion });
      setPermissionsDirty(false);
      setOpenSections(new Set());
      setRevision((r) => r + 1);
    } finally {
      setSaving(false);
    }
  };
  const handleCreate = async () => {
    if (gap) return;
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    const created = await createSkill
      .mutateAsync(buildSkillSaveBody({ ...draft, labels: finalLabels }, null))
      .catch(() => null);
    if (!created) return;
    setLeaving(true);
    router.push(skillPageHref(created.id));
  };

  // ===== New page: where the skill starts =====
  const { data: organization, isPending: isOrganizationPending } =
    useOrganization();
  // Fail closed: the public catalog shows only once it is known to be on.
  const catalogEnabled = organization?.onlineSkillCatalogEnabled === true;
  const [step, setStep] = useState<"source" | "configure">("source");
  const effectiveStep =
    !isNew || (!isOrganizationPending && !catalogEnabled) ? "configure" : step;
  const noSkills = useNoVisibleSkills();
  const firstSkill = isNew && noSkills.hasNoSkills;
  const [importState, setImportState] = useState<{
    repoUrl: string;
    autoDiscover: boolean;
    initialSkill?: IndexedSkillSelection;
  } | null>(null);
  const [pendingImport, setPendingImport] = useState<string | null>(null);
  const goToImported = (ids: string[]) => {
    const href = `${SKILLS_LIST_HREF}?${new URLSearchParams({ imported: ids.join(",") }).toString()}`;
    // Through the guard, like any other way off a page with a draft.
    if (isDirty) setPendingImport(href);
    else router.push(href);
  };

  // ===== Menus and dialogs =====
  const download = useDownloadFiles({
    name: parsed.name || skill?.name || "skill",
    files: skillArchiveFiles(draft),
  });
  const [historyOpen, setHistoryOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const descriptionOpen = isNew || openSections.has("Description");
  const labelsOpen = openSections.has("Labels") || draft.labels.length > 0;
  const holdNewPage = isNew && (isOrganizationPending || noSkills.isPending);

  const title = contentLocked ? (
    <h1 className="text-2xl leading-8 font-medium text-strong">
      {parsed.name || skill?.name}
    </h1>
  ) : effectiveStep === "source" ? (
    <h1 className="text-2xl leading-8 font-medium text-strong">
      {firstSkill ? "Teach your agent" : "New skill"}
    </h1>
  ) : (
    <>
      <TitleInput
        ref={nameInput}
        value={parsed.name ?? ""}
        onChange={(value) =>
          patch({
            manifest: setManifestFrontmatterField({
              manifest: draft.manifest,
              field: "name",
              value,
            }),
          })
        }
        placeholder="Skill name"
        invalid={!!nameProblem}
      />
      {nameProblem && <NameError problem={nameProblem} />}
    </>
  );

  return (
    <>
      <PageBar
        back={
          firstSkill ? undefined : { label: "Skills", href: SKILLS_LIST_HREF }
        }
        actions={
          skill ? (
            <>
              {neighbours && <RecordStepper {...neighbours} />}
              {canChat && (
                <Button asChild>
                  <Link href={standaloneChatHref(skill.id)}>
                    <MessageSquare />
                    <span>Chat</span>
                  </Link>
                </Button>
              )}
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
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
                  {!contentLocked && (
                    <MenuItem
                      icon={<Pencil />}
                      onSelect={() => {
                        renameRequested.current = true;
                      }}
                    >
                      Rename
                    </MenuItem>
                  )}
                  <MenuItem
                    icon={<Download />}
                    disabled={download.pending}
                    onSelect={download.download}
                  >
                    Download .zip
                  </MenuItem>
                  <MenuItem
                    icon={<History />}
                    onSelect={() => setHistoryOpen(true)}
                  >
                    Version history
                  </MenuItem>
                  <MenuSeparator />
                  <MenuItem
                    destructive
                    icon={<Trash2 />}
                    reason={deleteReason}
                    onSelect={() => setConfirmDelete(true)}
                  >
                    Delete
                  </MenuItem>
                </MenuContent>
              </Menu>
            </>
          ) : (
            effectiveStep === "configure" && (
              <Menu>
                <MenuTrigger asChild>
                  <Button
                    variant="ghost"
                    icon
                    type="button"
                    aria-label="More actions"
                  >
                    <MoreHorizontal />
                  </Button>
                </MenuTrigger>
                <MenuContent align="end">
                  <MenuItem
                    icon={<Download />}
                    disabled={download.pending}
                    onSelect={download.download}
                  >
                    Download .zip
                  </MenuItem>
                  {catalogEnabled && (
                    <MenuItem
                      icon={<GitBranch />}
                      onSelect={() => setStep("source")}
                    >
                      Start from a repository
                    </MenuItem>
                  )}
                </MenuContent>
              </Menu>
            )
          )
        }
      />
      <div className={cn(PAGE_COLUMN_CLASS, "pt-8")}>
        {holdNewPage ? null : (
          <>
            <UnsavedPageGuard
              changes={changes}
              onSave={() => void (isNew ? handleCreate() : handleSave())}
            />
            <PageTitle
              title={title}
              chips={
                skill && (
                  <SkillChips
                    skill={skill}
                    readOnlyReason={readOnly ? readOnlyReason : null}
                  />
                )
              }
            />

            {skill && (
              <Tabs
                aria-label="Skill"
                className="pt-8"
                value={section}
                items={[
                  {
                    value: "settings",
                    label: "Settings",
                    href: skillPageHref(skill.id),
                  },
                  {
                    value: "usage",
                    label: "Usage",
                    href: skillPageHref(skill.id, "usage"),
                  },
                ]}
              />
            )}

            {skill && section === "usage" ? (
              <div className="pt-8">
                <SkillUsagePanel
                  skillRef={{ kind: "standalone", skillId: skill.id }}
                  allTime={{
                    usageCount: skill.usageCount,
                    lastUsedAt: skill.lastUsedAt,
                  }}
                />
              </div>
            ) : effectiveStep === "source" ? (
              <div className="pt-12">
                <SectionStack>
                  <StartFromSection
                    onImport={() =>
                      setImportState({ repoUrl: "", autoDiscover: false })
                    }
                    onImportRepo={(repo) =>
                      setImportState({ repoUrl: repo, autoDiscover: true })
                    }
                    onImportIndexed={(result: SkillCatalogResult) =>
                      setImportState({
                        repoUrl: result.repo,
                        autoDiscover: true,
                        initialSkill: {
                          skillPath: result.skillPath,
                          name: result.name,
                          description: result.description,
                          compatibility: result.compatibility,
                          fileCount: result.fileCount,
                        },
                      })
                    }
                    onBlank={() => setStep("configure")}
                  />
                </SectionStack>
              </div>
            ) : (
              <div className={skill ? "pt-8" : "pt-12"}>
                <SectionStack>
                  {isGone && (
                    <Notice tone="error" title="This skill was deleted">
                      It was deleted while you were editing it. Your unsaved
                      changes can't be saved; copy anything you need before
                      leaving.
                    </Notice>
                  )}

                  {skill?.sourceType === "github" && (
                    <GitSourceSection
                      skill={skill}
                      sourceRepo={gitRepo(skill)}
                      canEdit={canEdit}
                    />
                  )}

                  <Section
                    title="Description"
                    summary={
                      parsed.description ? (
                        <p className="whitespace-pre-wrap text-foreground">
                          {parsed.description}
                        </p>
                      ) : (
                        <p>No description</p>
                      )
                    }
                    onEdit={
                      contentLocked ? undefined : () => open("Description")
                    }
                    open={descriptionOpen && !contentLocked}
                    error={
                      descriptionOpen || !descriptionProblem
                        ? null
                        : descriptionProblem
                    }
                  >
                    <DescriptionEditor
                      isNew={isNew}
                      value={parsed.description ?? ""}
                      problem={descriptionProblem}
                      onChange={(value) =>
                        patch({
                          manifest: setManifestFrontmatterField({
                            manifest: draft.manifest,
                            field: "description",
                            value,
                          }),
                        })
                      }
                      onCancel={() => {
                        patch({
                          manifest: setManifestFrontmatterField({
                            manifest: draft.manifest,
                            field: "description",
                            value:
                              parseManifestFields(base.draft.manifest)
                                .description ?? "",
                          }),
                        });
                        close("Description");
                      }}
                    />
                  </Section>

                  <Section title="Instructions and files">
                    <div className="space-y-3">
                      {notKept &&
                        (notKept.keys.length > 0 ||
                          notKept.nestedMetadataKeys.length > 0) && (
                          <Notice
                            tone="warning"
                            title="Some frontmatter will not be saved"
                          >
                            {notKept.keys.length > 0 && (
                              <span>
                                {`Only name, description, license, compatibility, allowed-tools, agent, templated and metadata are kept. Saving removes: ${notKept.keys.join(", ")}. `}
                              </span>
                            )}
                            {notKept.nestedMetadataKeys.length > 0 && (
                              <span>
                                {`Metadata values are saved as text, so these nested values become one line of JSON: ${notKept.nestedMetadataKeys.join(", ")}.`}
                              </span>
                            )}
                          </Notice>
                        )}
                      <SkillContentEditor
                        manifest={draft.manifest}
                        files={draft.files}
                        onManifestChange={(manifest) => patch({ manifest })}
                        onFilesChange={(update) =>
                          setDraft((prev) => ({
                            ...prev,
                            files: update(prev.files),
                          }))
                        }
                        readOnly={contentLocked}
                        showDownload={false}
                        nameNotice={false}
                        manifestProblem={manifestProblem}
                        className={EDITOR_CLASS}
                      />
                    </div>
                  </Section>

                  {skill ? (
                    <ResourceAccessSection
                      key={`access-${revision}`}
                      resource="skill"
                      id={skill.id}
                      labels={skill.labels}
                      registerSave={(save) => {
                        permissionsSave.current = save;
                      }}
                      onDirtyChange={setPermissionsDirty}
                      variant="kit"
                    />
                  ) : (
                    <ResourceAccessSection
                      resource="skill"
                      grants={draft.initialGrants ?? []}
                      onGrantsChange={(initialGrants) =>
                        patch({ initialGrants })
                      }
                      variant="kit"
                    />
                  )}

                  <EnvironmentsSection
                    value={draft.environmentIds}
                    onChange={(environmentIds) => patch({ environmentIds })}
                    open={isNew || openSections.has("Environments")}
                    onOpen={() => open("Environments")}
                    onCancel={() => {
                      patch({ environmentIds: base.draft.environmentIds });
                      close("Environments");
                    }}
                    revealEdit={isNew}
                    readOnly={readOnly}
                  />

                  <Section
                    title="Labels"
                    action={readOnly ? undefined : "Add label"}
                    open={labelsOpen || readOnly}
                    onOpen={() => open("Labels")}
                    summary={readOnly ? <p>No labels</p> : undefined}
                  >
                    <Card>
                      <fieldset disabled={readOnly} className="contents">
                        <ProfileLabels
                          key={`labels-${revision}`}
                          ref={labelsRef}
                          showLabel={false}
                          labels={draft.labels}
                          onLabelsChange={(labels) => patch({ labels })}
                        />
                      </fieldset>
                    </Card>
                  </Section>

                  <Section title="Icon">
                    <Card className="flex items-center gap-3">
                      <AgentIconPicker
                        value={draft.icon}
                        onChange={(icon) => patch({ icon })}
                        fallbackType="skill"
                        disabled={readOnly}
                        className="size-8 rounded-md"
                      />
                      <p className="min-w-0 flex-1 text-sm text-muted-foreground">
                        {draft.icon
                          ? "Your chosen icon"
                          : "The source's mark, until you choose one"}
                      </p>
                      {draft.icon && !readOnly && (
                        <Button
                          type="button"
                          variant="ghost"
                          onClick={() => patch({ icon: null })}
                        >
                          Reset
                        </Button>
                      )}
                    </Card>
                  </Section>
                </SectionStack>
              </div>
            )}

            {isNew
              ? effectiveStep === "configure" && (
                  <SaveBar
                    create={{
                      label: "Create skill",
                      cancelHref: SKILLS_LIST_HREF,
                    }}
                    problem={
                      canCreate === false
                        ? formatPermissionConstraint({ skill: ["create"] })
                        : gap
                    }
                    saving={createSkill.isPending}
                    onSave={() => void handleCreate()}
                  />
                )
              : !readOnly &&
                section === "settings" && (
                  <SaveBar
                    changes={changes}
                    problem={problem}
                    saving={saving}
                    onDiscard={discard}
                    onSave={() => void handleSave()}
                  />
                )}
          </>
        )}
      </div>

      {skill && historyOpen && (
        <SkillVersionHistoryDialog
          skillId={skill.id}
          open
          onOpenChange={setHistoryOpen}
        />
      )}
      {skill && confirmDelete && (
        <DeleteSkillsDialog
          skills={[skill]}
          open
          onOpenChange={setConfirmDelete}
          onDeleted={() => {
            setLeaving(true);
            onDeleted?.();
          }}
        />
      )}
      <ImportSkillsDialog
        open={importState !== null}
        initialRepoUrl={importState?.repoUrl ?? ""}
        initialSkill={importState?.initialSkill}
        autoDiscover={importState?.autoDiscover ?? false}
        onOpenChange={(next) => {
          if (!next) setImportState(null);
        }}
        onImported={goToImported}
      />
      <LeaveForImport
        href={pendingImport}
        changes={changes}
        onCancel={() => setPendingImport(null)}
        onLeave={(href) => {
          setPendingImport(null);
          setLeaving(true);
          router.push(href);
        }}
      />
    </>
  );
}

// ===== Parts =====

/** The record's facts under its title. */
function SkillChips({
  skill,
  readOnlyReason,
}: {
  skill: SkillDetail;
  readOnlyReason: string | null;
}) {
  const repo = gitRepo(skill);
  const synced = isSyncedGithubSkill(skill);
  return (
    <>
      <Chip>v{skill.latestVersion}</Chip>
      {skill.sourceType === "built_in" && <Chip>Built in</Chip>}
      {skill.sourceType === "github" && (
        <Chip icon={synced ? <RefreshCw aria-hidden /> : undefined}>
          {`${synced ? "Synced from" : "Imported from"} ${
            repo
              ? repositoryLabel(repo)
              : GIT_PROVIDER_LABELS[skill.sourceProvider ?? "github"]
          }`}
        </Chip>
      )}
      {skill.createdBy && (
        <Chip icon={<UserRound aria-hidden />}>
          Created by {creatorLabel(skill.createdBy)}
        </Chip>
      )}
      {readOnlyReason && (
        <Tooltip
          content={`You can view this skill but not change it. ${readOnlyReason}.`}
        >
          <Chip icon={<Lock aria-hidden />} tabIndex={0}>
            Read-only
          </Chip>
        </Tooltip>
      )}
    </>
  );
}

function DescriptionEditor({
  isNew,
  value,
  problem,
  onChange,
  onCancel,
}: {
  isNew: boolean;
  value: string;
  problem: string | null;
  onChange: (value: string) => void;
  onCancel: () => void;
}) {
  const [visited, setVisited] = useState(false);
  const missing = visited && !value.trim();
  const field = (
    <Field
      label="Description"
      error={
        problem ? (
          <RuleRefusal
            lead={INVALID_SKILL_DESCRIPTION_LEAD}
            rule={SKILL_DESCRIPTION_RULE}
            href={SKILL_DESCRIPTION_SPEC_URL}
          />
        ) : missing ? (
          "Enter a description."
        ) : null
      }
    >
      <Textarea
        value={value}
        rows={2}
        placeholder="What this skill teaches agents to do"
        onBlur={() => setVisited(true)}
        onChange={(event) => onChange(event.target.value)}
      />
    </Field>
  );
  // On a New page the field is simply open; on a saved skill it opened from
  // Edit, and Cancel puts the saved description back.
  return isNew ? (
    <Card>{field}</Card>
  ) : (
    <EditCard onCancel={onCancel}>{field}</EditCard>
  );
}

/** Why the typed name can't be saved, under the title. */
function NameError({ problem }: { problem: SkillNameProblem }) {
  return (
    <p role="alert" className="text-xs text-danger">
      {problem.kind === "invalid" ? (
        <RuleRefusal
          lead={INVALID_SKILL_NAME_LEAD}
          rule={SKILL_NAME_RULE}
          href={SKILL_NAME_SPEC_URL}
        />
      ) : (
        problem.message
      )}
    </p>
  );
}

/** A value refused by a rule of the Agent Skills specification, with the rule linked. */
function RuleRefusal({
  lead,
  rule,
  href,
}: {
  lead: string;
  rule: string;
  href: string;
}) {
  return (
    <>
      <span>{lead}</span>
      <a
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        className="underline underline-offset-4"
      >
        {rule}
      </a>
      <span>.</span>
    </>
  );
}

/** "Leave without saving?" for an import that finished with a draft open. */
function LeaveForImport({
  href,
  changes,
  onCancel,
  onLeave,
}: {
  href: string | null;
  changes: string[];
  onCancel: () => void;
  onLeave: (href: string) => void;
}) {
  return (
    <ConfirmLeave
      open={href !== null}
      changes={changes}
      onCancel={onCancel}
      onLeave={() => href && onLeave(href)}
    />
  );
}

function ConfirmLeave({
  open,
  changes,
  onCancel,
  onLeave,
}: {
  open: boolean;
  changes: string[];
  onCancel: () => void;
  onLeave: () => void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={(next) => !next && onCancel()}
      title="Leave without saving?"
      description={`Your changes to ${changes.join(", ") || "this skill"} will be lost.`}
      confirmLabel="Leave"
      onConfirm={onLeave}
    />
  );
}

function gitRepo(skill: SkillDetail) {
  return skill.sourceType === "github"
    ? parseRepoFromSourceRef(
        skill.sourceRef,
        skill.sourceOrigin,
        skill.sourceProvider,
      )
    : null;
}
