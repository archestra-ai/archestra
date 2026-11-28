"use client";

import {
  ArrowLeft,
  ArrowRight,
  FileText,
  GitBranch,
  Github,
} from "lucide-react";
import { useCallback, useMemo, useRef, useState } from "react";
import { ErrorBoundary } from "@/app/_parts/error-boundary";
import type { ProfileLabelsRef } from "@/components/agent-labels";
import { CatalogSourceCard } from "@/components/catalog-source-card";
import { DownloadFilesButton } from "@/components/file-workspace/download-files-button";
import { FilterBar } from "@/components/filter-bar";
import Link from "@/components/link";
import { PageLayout } from "@/components/page-layout";
import { SearchInput } from "@/components/search-input";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { PermissionButton } from "@/components/ui/permission-button";
import { Separator } from "@/components/ui/separator";
import { UnstyledButton } from "@/components/ui/unstyled-button";
import {
  UnsavedChangesDialog,
  useBeforeUnloadWhileDirty,
  useGuardedInAppNavigation,
  useUnsavedChangesGuard,
} from "@/components/unsaved-changes-guard";
import { WizardFooter } from "@/components/wizard-footer";
import { WizardStepper } from "@/components/wizard-stepper";
import { useSession } from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import { parseManifestFields } from "@/lib/skills/manifest-compose";
import type { SkillManifestProblem } from "@/lib/skills/manifest-problem";
import {
  type SkillCatalogResult,
  useCreateSkill,
  useSearchSkillCatalog,
} from "@/lib/skills/skill.query";
import {
  ImportSkillsDialog,
  type IndexedSkillSelection,
} from "../_parts/import-skills-dialog";
import { POPULAR_REPOS } from "../_parts/popular-repos";
import {
  blankSkillDraft,
  buildSkillSaveBody,
  isSkillDraftDirty,
  type SkillDraft,
  skillArchiveFiles,
  skillDraftGap,
} from "../_parts/skill-draft";
import { SkillForm } from "../_parts/skill-form";
import { SkillBackLink } from "../_parts/skill-page-shell";
import { useNoVisibleSkills } from "../_parts/use-no-visible-skills";
import {
  skillDescriptionProblem,
  useSkillNameProblem,
} from "../_parts/use-skill-name-problem";

type CreateStep = "source" | "configure";

const CREATE_STEPS: Array<{ id: CreateStep; title: string }> = [
  { id: "source", title: "Source" },
  { id: "configure", title: "Configure" },
];

const STEP_DESCRIPTIONS: Record<CreateStep, string> = {
  source: "Import from GitHub or GitLab, or start blank.",
  // The whole skill is on one page, so the sentence names the whole of it —
  // and the skill's own page says the same thing over the same form.
  configure:
    "Write the SKILL.md manifest, add any resource files, and choose who can use it.",
};

export default function NewSkillPage() {
  return (
    <div className="h-full w-full">
      <ErrorBoundary>
        <NewSkillWizard />
      </ErrorBoundary>
    </div>
  );
}

function NewSkillWizard() {
  const router = useRouter();
  const [importState, setImportState] = useState<{
    repoUrl: string;
    autoDiscover: boolean;
    initialSkill?: IndexedSkillSelection;
  } | null>(null);
  const [search, setSearch] = useState("");
  const { data: organization, isPending: isOrganizationPending } =
    useOrganization();

  // Fail closed: only offer the public skill catalog (popular repos + skill
  // index search) and the GitHub-import entry points once the org read confirms
  // it is enabled. A missing/stale read keeps them hidden rather than exposing
  // them against an admin's intent. When disabled, the wizard skips the source
  // step and opens on the blank template.
  const catalogEnabled = organization?.onlineSkillCatalogEnabled === true;
  const catalogDisabled = !isOrganizationPending && !catalogEnabled;

  const [step, setStep] = useState<CreateStep>("source");
  const effectiveStep: CreateStep =
    catalogDisabled && step === "source" ? "configure" : step;
  const steps = catalogDisabled
    ? CREATE_STEPS.filter((s) => s.id !== "source")
    : CREATE_STEPS;
  const stepIndex = steps.findIndex((s) => s.id === effectiveStep);
  // With no skill to list, this page is where Skills opens. Its first step
  // then says what a skill is, and has no list to go back to.
  const noSkills = useNoVisibleSkills();
  const isFirstSkill = noSkills.hasNoSkills && stepIndex === 0;

  const [blankDraft] = useState<SkillDraft>(blankSkillDraft);
  const [draft, setDraft] = useState<SkillDraft>(blankDraft);
  const labelsRef = useRef<ProfileLabelsRef>(null);
  const patchDraft = (patch: Partial<SkillDraft>) =>
    setDraft((prev) => ({ ...prev, ...patch }));
  const parsed = useMemo(
    () => parseManifestFields(draft.manifest),
    [draft.manifest],
  );
  const { data: session } = useSession();
  // A save refused for a line of SKILL.md marks that line in the editor,
  // until the manifest is edited.
  const [refusedManifest, setRefusedManifest] =
    useState<SkillManifestProblem | null>(null);
  const manifestProblem =
    refusedManifest?.manifest === draft.manifest ? refusedManifest : null;
  const createSkill = useCreateSkill({
    onManifestProblem: setRefusedManifest,
  });
  const nameProblem = useSkillNameProblem({
    name: parsed.name,
    originalName: null,
    ownerId: session?.user?.id,
    // A successful create refreshes the skills while this page is still up,
    // on its way to the new skill. The skill just created carries the
    // draft's name and owner, and is not the draft's duplicate.
    skillId: createSkill.data?.id,
  });

  const descriptionProblem = skillDescriptionProblem({
    description: parsed.description,
    originalDescription: null,
  });
  const createGap =
    skillDraftGap(parsed) ?? nameProblem?.message ?? descriptionProblem ?? null;

  // The draft exists only on this page, so every way off it asks first: the
  // sidebar, the back link, a reload. The wizard's own steps are buttons that
  // keep the draft, and a create that succeeded has nothing left to lose.
  const [isLeavingAfterCreate, setIsLeavingAfterCreate] = useState(false);
  const isDirty = !isLeavingAfterCreate && isSkillDraftDirty(draft, blankDraft);
  useBeforeUnloadWhileDirty(isDirty);
  const pendingHrefRef = useRef<string | null>(null);
  const guard = useUnsavedChangesGuard({
    isDirty,
    onOpenChange: (open) => {
      if (open) return;
      const href = pendingHrefRef.current;
      pendingHrefRef.current = null;
      if (href) router.push(href);
    },
  });
  const requestNavigate = useCallback(
    (href: string) => {
      pendingHrefRef.current = href;
      guard.requestClose();
    },
    [guard],
  );
  useGuardedInAppNavigation({ isDirty, onRequestNavigate: requestNavigate });

  const handleCreate = async () => {
    const finalLabels = labelsRef.current?.saveUnsavedLabel() ?? draft.labels;
    // A handled failure resolves to null and a rejection is reported by the
    // mutation's own `onError`; both keep the wizard where it is with the
    // draft intact, so the author can retry without retyping.
    const created = await createSkill
      .mutateAsync(buildSkillSaveBody({ ...draft, labels: finalLabels }, null))
      .catch(() => null);
    if (!created) return;
    setIsLeavingAfterCreate(true);
    router.push(`/skills/${created.id}`);
  };

  const openImport = () => setImportState({ repoUrl: "", autoDiscover: false });
  const importPopular = (repoUrl: string) =>
    setImportState({ repoUrl, autoDiscover: true });
  const importIndexedSkill = (skill: SkillCatalogResult) =>
    setImportState({
      repoUrl: skill.repo,
      autoDiscover: true,
      initialSkill: {
        skillPath: skill.skillPath,
        name: skill.name,
        description: skill.description,
        compatibility: skill.compatibility,
        fileCount: skill.fileCount,
      },
    });
  // Through the guard, like every other way off the page: an import started
  // from the source step leaves a draft typed before it behind.
  const goToSkills = (skillIds: string[]) => {
    const params = new URLSearchParams({ imported: skillIds.join(",") });
    requestNavigate(`/skills?${params.toString()}`);
  };
  const goToConfigureStep = () => setStep("configure");

  const catalogSearch = useSearchSkillCatalog(search);
  const skillResults = catalogSearch.data?.results ?? [];
  const skillTotalCount = catalogSearch.data?.totalCount ?? null;

  const filteredRepos = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return POPULAR_REPOS;
    return POPULAR_REPOS.filter(
      (item) =>
        item.repo.toLowerCase().includes(q) ||
        item.description.toLowerCase().includes(q),
    );
  }, [search]);

  const isSearchingSkills = search.trim().length > 0;

  return (
    <>
      <PageLayout
        title="Add a new skill"
        description={STEP_DESCRIPTIONS[effectiveStep]}
        backLink={
          isFirstSkill ? undefined : (
            <SkillBackLink href="/skills" label="Skills" />
          )
        }
        actionButton={
          <div className="flex items-center gap-3">
            {effectiveStep === "configure" && (
              <DownloadFilesButton
                name={parsed.name || "skill"}
                files={skillArchiveFiles(draft)}
              />
            )}
            <WizardStepper
              compact
              steps={steps}
              activeStep={effectiveStep}
              onStepClick={(target) => {
                const targetIndex = steps.findIndex((s) => s.id === target);
                if (targetIndex < stepIndex) setStep(target);
              }}
            />
          </div>
        }
        contentOverflowX="clip"
      >
        <div className="space-y-6">
          {/* Held until it is known whether any skill exists, so the step does
              not jump down when the introduction arrives above it. */}
          {isOrganizationPending || noSkills.isPending ? null : (
            <>
              {isFirstSkill && (
                <div className="max-w-2xl space-y-2">
                  <h2 className="text-lg font-semibold tracking-tight">
                    Teach your agent
                  </h2>
                  <p className="leading-relaxed text-pretty text-muted-foreground">
                    A skill teaches your agent how to do a specific task. It can
                    be a simple SKILL.md file or bundled with scripts and
                    example files. Add ready skills from marketplaces or write
                    your own. Then share them with a single command.
                  </p>
                </div>
              )}
              {effectiveStep === "source" && (
                <div className="space-y-8">
                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                    <CatalogSourceCard
                      icon={<GitBranch className="size-5" />}
                      title="Git repository"
                      description="GitHub or GitLab, public or private."
                      onClick={openImport}
                    />
                    <CatalogSourceCard
                      icon={<FileText className="size-5" />}
                      title="Blank template"
                      description="Write a SKILL.md manifest from scratch."
                      onClick={goToConfigureStep}
                    />
                  </div>

                  <Card className="gap-0 py-0">
                    <CardHeader className="gap-3 border-b py-4">
                      <div className="flex items-center justify-between gap-3">
                        <CardTitle className="text-base">
                          {isSearchingSkills
                            ? "Skill index"
                            : "Popular repositories"}
                        </CardTitle>
                        <Badge variant="secondary" className="tabular-nums">
                          {isSearchingSkills
                            ? `${skillResults.length} / ${skillTotalCount ?? "…"}`
                            : POPULAR_REPOS.length}
                        </Badge>
                      </div>
                      <FilterBar
                        onClearFilters={
                          search ? () => setSearch("") : undefined
                        }
                        search={
                          <SearchInput
                            value={search}
                            onSearchChange={setSearch}
                            syncQueryParams={false}
                            placeholder="Search skills by name, repo, or use case..."
                            className="w-full flex-1"
                          />
                        }
                      />
                    </CardHeader>
                    <CardContent className="p-0">
                      {isSearchingSkills ? (
                        catalogSearch.isLoading ? (
                          <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                            <span>Searching the skill index…</span>
                          </div>
                        ) : catalogSearch.isError ? (
                          <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                            <span>
                              Could not search the skill index. Try again.
                            </span>
                          </div>
                        ) : skillResults.length === 0 ? (
                          <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                            <span>No indexed skills match “{search}”.</span>
                          </div>
                        ) : (
                          <ul>
                            {skillResults.map((skill, idx) => (
                              <li key={`${skill.repo}:${skill.skillPath}`}>
                                {idx > 0 && <Separator />}
                                <SkillIndexResult
                                  skill={skill}
                                  onClick={() => importIndexedSkill(skill)}
                                />
                              </li>
                            ))}
                          </ul>
                        )
                      ) : filteredRepos.length === 0 ? (
                        <div className="px-6 py-10 text-center text-sm text-muted-foreground">
                          No repositories match “{search}”.
                        </div>
                      ) : (
                        <ul>
                          {filteredRepos.map((item, idx) => {
                            const owner = item.repo.split("/")[0];
                            return (
                              <li key={item.repo}>
                                {idx > 0 && <Separator />}
                                <UnstyledButton
                                  type="button"
                                  onClick={() => importPopular(item.repo)}
                                  className="group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
                                >
                                  <Avatar className="size-8">
                                    <AvatarImage
                                      src={`https://github.com/${owner}.png?size=64`}
                                      alt=""
                                    />
                                    <AvatarFallback>
                                      <Github className="size-4 text-muted-foreground" />
                                    </AvatarFallback>
                                  </Avatar>
                                  <div className="min-w-0 flex-1">
                                    <div className="truncate font-mono text-sm font-medium">
                                      {item.repo}
                                    </div>
                                    <div className="truncate text-xs text-muted-foreground">
                                      {item.description}
                                    </div>
                                  </div>
                                  <ArrowRight className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
                                </UnstyledButton>
                              </li>
                            );
                          })}
                        </ul>
                      )}
                    </CardContent>
                  </Card>
                </div>
              )}

              {effectiveStep === "configure" && (
                <div className="flex flex-col gap-4">
                  <SkillForm
                    creating
                    draft={draft}
                    onChange={patchDraft}
                    onFilesChange={(update) =>
                      setDraft((prev) => ({
                        ...prev,
                        files: update(prev.files),
                      }))
                    }
                    labelsRef={labelsRef}
                    nameProblem={nameProblem}
                    descriptionProblem={descriptionProblem}
                    manifestProblem={manifestProblem}
                  />
                  <WizardFooter>
                    {catalogDisabled ? (
                      noSkills.hasNoSkills ? (
                        // No list to cancel back to; the empty item keeps
                        // Create on the right.
                        <span aria-hidden />
                      ) : (
                        <Button variant="outline" asChild>
                          <Link href="/skills">Cancel</Link>
                        </Button>
                      )
                    ) : (
                      <Button
                        variant="outline"
                        onClick={() => setStep("source")}
                      >
                        <ArrowLeft className="h-4 w-4" />
                        Back
                      </Button>
                    )}
                    <PermissionButton
                      permissions={{ skill: ["create"] }}
                      disabled={createGap !== null || createSkill.isPending}
                      // Says what is missing: a disabled button with no
                      // reason left the author guessing.
                      tooltip={createGap ?? undefined}
                      onClick={handleCreate}
                    >
                      {createSkill.isPending ? "Creating..." : "Create skill"}
                    </PermissionButton>
                  </WizardFooter>
                </div>
              )}
            </>
          )}
        </div>
      </PageLayout>

      <ImportSkillsDialog
        open={importState !== null}
        initialRepoUrl={importState?.repoUrl ?? ""}
        initialSkill={importState?.initialSkill}
        autoDiscover={importState?.autoDiscover ?? false}
        onOpenChange={(open) => {
          if (!open) setImportState(null);
        }}
        onImported={goToSkills}
      />
      <UnsavedChangesDialog
        open={guard.confirmOpen}
        onKeepEditing={() => {
          pendingHrefRef.current = null;
          guard.keepEditing();
        }}
        onDiscard={guard.discardChanges}
      />
    </>
  );
}

function SkillIndexResult({
  skill,
  onClick,
}: {
  skill: SkillCatalogResult;
  onClick: () => void;
}) {
  const owner = skill.repo.split("/")[0];
  return (
    <UnstyledButton
      type="button"
      onClick={onClick}
      className="group flex w-full items-center gap-3 px-4 py-3 text-left transition-colors hover:bg-muted/50 focus-visible:bg-muted/50 focus-visible:outline-none"
      aria-label={`Import ${skill.name} from ${skill.repo}`}
    >
      <Avatar className="size-8">
        <AvatarImage src={`https://github.com/${owner}.png?size=64`} alt="" />
        <AvatarFallback>
          <Github className="size-4 text-muted-foreground" />
        </AvatarFallback>
      </Avatar>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="flex min-w-0 items-center gap-2">
          <span className="truncate text-sm font-medium">{skill.name}</span>
          <span className="shrink-0 rounded border px-1.5 py-px font-mono text-[10px] text-muted-foreground">
            {skill.repo}
          </span>
        </div>
        <div className="truncate text-xs text-muted-foreground">
          {skill.description}
        </div>
        <div className="truncate font-mono text-[11px] text-muted-foreground/80">
          {skill.skillPath || "repo root"} · {skill.fileCount}{" "}
          {skill.fileCount === 1 ? "file" : "files"}
        </div>
      </div>
      <ArrowRight className="size-4 shrink-0 text-muted-foreground opacity-0 transition-opacity group-hover:opacity-100" />
    </UnstyledButton>
  );
}
