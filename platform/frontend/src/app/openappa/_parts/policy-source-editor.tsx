"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import type { OnMount } from "@monaco-editor/react";
import { ExternalLink, LockKeyhole, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { Editor } from "@/components/editor";
import Link from "@/components/link";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { SearchableSelect } from "@/components/ui/searchable-select";
import { Skeleton } from "@/components/ui/skeleton";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type PolicyEnvironment,
  useGuardrailsEnvironmentPolicy,
  useGuardrailsEnvironmentPolicyFiles,
  useGuardrailsPolicy,
  useGuardrailsPolicyEnvironments,
} from "@/lib/guardrails-policy.query";
import { useRouter } from "@/lib/navigation";
import {
  type PolicyDeclarations,
  useEffectivePolicy,
  usePolicyDeclarations,
} from "@/lib/openappa-batteries.query";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import { batteryDisplayName } from "./battery-display-name";
import {
  BatteryPolicySourceView,
  EnvironmentBatterySourceView,
  EnvironmentFileSourceView,
} from "./battery-policy-source-view";
import { BATTERY_STATUS, batteriesHref } from "./battery-status";
import {
  batteryWorks,
  compositionNotice,
  compositionOf,
  enforcedStatus,
} from "./composition-view";
import { EffectivePolicyView } from "./effective-policy-view";
import {
  GithubManagedPolicyNotice,
  githubPolicyFileUrl,
} from "./github-managed-policy-notice";
import { OpenAppaChatButton } from "./openappa-chat-button";
import {
  annotationDecorations,
  focusPolicyLine,
  policyAnnotations,
} from "./policy-decorations";
import { POLICY_EDITOR_OPTIONS } from "./policy-editor-options";
import {
  FOLLOWED_BY_EVERY_ENVIRONMENT,
  PolicyEnvironmentSelect,
} from "./policy-environment-select";
import { POLICY_FILE_KIND } from "./policy-file-kind";
import { ENVIRONMENT_RULES_ENTRY, noOwnRulesText } from "./policy-files";

/**
 * The Policy page: the selected environment's policy as it is written, and
 * as it is enforced. The built-in environment's is the policy itself, with
 * its batteries and files, which every other environment follows; another
 * environment's is the rules of its own with the files they include from
 * its own folder, and nothing else.
 */
export function PolicySourceEditor({
  sourceEntry,
  environment: environmentParam,
  focusLine,
}: {
  sourceEntry?: string;
  /** The environment the URL names, by id; the built-in one when left out. */
  environment?: string;
  focusLine?: number;
}) {
  const declarations = usePolicyDeclarations();
  const sync = useAppaGithubSync();
  const router = useRouter();
  // The page opens on the built-in environment, unless the URL names another
  // the reader may open.
  const environments = useGuardrailsPolicyEnvironments();
  const builtIn =
    environments.data?.find((candidate) => candidate.isDefault) ?? null;
  const environment =
    environments.data?.find((candidate) => candidate.id === environmentParam) ??
    builtIn;
  // One environment leaves nothing to choose, and nothing to tell apart.
  const several = (environments.data?.length ?? 0) > 1;
  // Another environment's own rules are all its Source shows. Until the
  // environments are read, one the URL names is taken to be another.
  const ownRules = environments.data
    ? environment !== null && !environment.isDefault
    : environmentParam !== undefined;
  // The files another environment's own rules include from its folder.
  const ownFiles = useGuardrailsEnvironmentPolicyFiles(
    ownRules ? (environment?.id ?? null) : null,
  ).data;
  const ownFile = ownRules
    ? ownFiles?.find((file) => file.path === sourceEntry)
    : undefined;
  // A file of the policy itself, or of another environment's folder; an
  // entry that is none of that environment's opens its own rules. A link to
  // "the environment's own rules" opens the policy when the environment is
  // the built-in one.
  // The batteries the environment's own rules include: each one's own
  // connection there.
  const ownBatteries =
    ownRules && environment
      ? (declarations.data?.batteries ?? []).flatMap((battery) => {
          const connection = battery.connections.find(
            (candidate) => candidate.environment === environment.id,
          );
          return connection ? [{ battery, status: connection.status }] : [];
        })
      : [];
  const ownBattery = ownBatteries.find(
    ({ battery }) => battery.entry === sourceEntry,
  )?.battery;
  const fileEntry = ownRules
    ? (ownFile?.path ?? ownBattery?.entry)
    : sourceEntry === ENVIRONMENT_RULES_ENTRY
      ? undefined
      : sourceEntry;
  // Another environment's rules come before the policy every environment
  // follows. The header says so, where it is read before the rules are.
  const ownLevel = useGuardrailsEnvironmentPolicy(
    ownRules ? (environment?.id ?? null) : null,
  ).data;
  const rulesOrder =
    ownRules && environment && ownLevel && ownLevel.content.trim() !== ""
      ? `Calls in ${environment.name} follow these rules first, then ${followedPolicy(builtIn)}.`
      : null;
  const [tab, setTab] = useState<"policy" | "effective">("policy");
  // The self-service folder's files are MCP servers' rules; any other file
  // the policy includes is the repository's own.
  const selfService = sync.data?.selfService;
  const serversFolder =
    selfService?.enabled && selfService.directory
      ? `${selfService.directory}/`
      : null;
  const effective = useEffectivePolicy(tab === "effective");
  const openEnvironment = (id: string) =>
    // The URL leaves the built-in environment out. A file of its policy is
    // not another environment's, so the choice opens each one's own source.
    router.push(policyHref({ environment: id === builtIn?.id ? null : id }));
  // The policy's repository files, each kind under its own heading.
  const repositoryFiles = (declarations.data?.repositoryFiles ?? []).map(
    (file) => ({
      value: file.path,
      label: file.path,
      mcpServerRules:
        serversFolder !== null && file.path.startsWith(serversFolder),
    }),
  );
  return (
    <div className="space-y-4">
      {declarations.data?.managedInGithub && <GithubManagedPolicyNotice />}
      <Tabs
        className="gap-0"
        value={tab}
        onValueChange={(next) => setTab(next === "effective" ? next : "policy")}
      >
        {/* The card's header; each view's card below completes it. */}
        <div className="flex flex-wrap items-center gap-3 rounded-t-lg border border-b-0 bg-background px-4 py-2.5">
          <TabsList size="sm" aria-label="Policy view">
            <TabsTrigger value="policy">Source</TabsTrigger>
            <TabsTrigger value="effective">Effective</TabsTrigger>
          </TabsList>
          {environment && several && (
            <PolicyEnvironmentSelect
              environments={environments.data ?? []}
              value={environment.id}
              onChange={openEnvironment}
            />
          )}
          {tab === "policy" && !ownRules && (
            <SearchableSelect
              value={fileEntry ?? "root"}
              onValueChange={(value) =>
                router.push(
                  policyHref({ entry: value === "root" ? undefined : value }),
                )
              }
              ariaLabel="Policy source file"
              searchPlaceholder="Search batteries and files"
              // On phones the picker takes its own full-width row under the
              // view toggle and the guide link, instead of a ragged middle row.
              className="order-last h-8 w-full sm:order-none sm:w-64"
              headingForOneGroup
              pinnedItems={[
                {
                  value: "root",
                  label: POLICY_FILE_KIND.root.label,
                  ...(several
                    ? { description: FOLLOWED_BY_EVERY_ENVIRONMENT }
                    : {}),
                },
              ]}
              items={[
                // The batteries the policy itself includes: one only named
                // environments include is theirs.
                ...(declarations.data?.batteries ?? [])
                  .filter((battery) => battery.organization !== false)
                  .map((battery) => ({
                    value: battery.entry,
                    label: batteryDisplayName(battery.name),
                    description:
                      BATTERY_STATUS[
                        declarations.data
                          ? enforcedStatus(declarations.data, battery)
                          : battery.status
                      ].label,
                    disabled: battery.status === "unavailable",
                    group: POLICY_FILE_KIND.battery.section,
                  })),
                // The repository's files the policy folds in, in include
                // order: the MCP servers' own, then every other.
                ...fileOptions(repositoryFiles),
              ]}
            />
          )}
          {tab === "policy" && ownRules && environment && (
            // Another environment's own rules are a file too, so the picker
            // is here with or without files beside them.
            <SearchableSelect
              value={fileEntry ?? "root"}
              onValueChange={(value) =>
                router.push(
                  policyHref({
                    environment: environment.id,
                    entry: value === "root" ? undefined : value,
                  }),
                )
              }
              ariaLabel="Policy source file"
              searchPlaceholder="Search files"
              // Its own rules alone are the whole list: nothing to search,
              // and no "no results" under them.
              showSearch={(ownFiles?.length ?? 0) + ownBatteries.length > 0}
              emptyMessage={
                (ownFiles?.length ?? 0) + ownBatteries.length > 0
                  ? undefined
                  : ""
              }
              className="order-last h-8 w-full sm:order-none sm:w-64"
              headingForOneGroup
              pinnedItems={[
                { value: "root", label: POLICY_FILE_KIND.environment.label },
              ]}
              items={[
                ...ownBatteries.map(({ battery, status }) => ({
                  value: battery.entry,
                  label: batteryDisplayName(battery.name),
                  description: BATTERY_STATUS[status].label,
                  disabled: status === "unavailable",
                  group: POLICY_FILE_KIND.battery.section,
                })),
                ...fileOptions(
                  (ownFiles ?? []).map((file) => ({
                    value: file.path,
                    label: file.name,
                    mcpServerRules: file.mcpServerRules,
                  })),
                ),
              ]}
            />
          )}
          <div className="ml-auto flex flex-wrap items-center justify-end gap-x-2 gap-y-1 sm:gap-x-3">
            {tab === "effective" ? (
              effective.data &&
              (effective.data.lastError !== null ? (
                <span className="text-xs font-medium">
                  {servedHeading(compositionOf(effective.data))}
                </span>
              ) : (
                <span className="text-xs text-muted-foreground">
                  {environment && several
                    ? `What the runtime enforces in ${environment.name} including batteries and self-service MCP guardrails.`
                    : "What the runtime enforces including batteries and self-service MCP guardrails."}
                </span>
              ))
            ) : fileEntry ? (
              <>
                <span className="min-w-0 truncate font-mono text-xs text-muted-foreground">
                  {fileEntry}
                </span>
                {focusLine && (
                  <span className="text-xs text-muted-foreground">{`Line ${focusLine}`}</span>
                )}
              </>
            ) : (
              <>
                {rulesOrder && (
                  <span className="text-xs text-muted-foreground">
                    {rulesOrder}
                  </span>
                )}
                {/* Last, so on a phone the bare icon sits on the card's edge
                    above the picker's end rather than floating mid-row. */}
                <Button
                  asChild
                  variant="ghost"
                  size="sm"
                  className="-mr-2 w-8 has-[>svg]:px-0 sm:mr-0 sm:w-auto sm:has-[>svg]:px-2.5"
                >
                  <a
                    href={getDocsUrl(
                      DocsPage.PlatformAiToolGuardrails,
                      "configure-with-the-agent",
                    )}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span className="sr-only sm:not-sr-only">Policy guide</span>
                    <ExternalLink className="size-3.5" />
                  </a>
                </Button>
              </>
            )}
          </div>
        </div>
        <TabsContent value="policy">
          {ownFile ? (
            <EnvironmentFileSourceView
              key={`${ownFile.path}:${focusLine ?? ""}`}
              file={ownFile}
              focusLine={focusLine}
            />
          ) : ownRules && ownBattery ? (
            <EnvironmentBatterySourceView
              key={`${environment?.id}:${ownBattery.entry}:${focusLine ?? ""}`}
              battery={ownBattery}
              focusLine={focusLine}
            />
          ) : ownRules ? (
            <EnvironmentPolicySource
              environment={environment}
              builtIn={builtIn}
              onOpenBuiltIn={() => builtIn && openEnvironment(builtIn.id)}
              environmentsLoading={environments.isLoading}
              onRetryEnvironments={() => environments.refetch()}
              environmentsError={environments.error}
              focusLine={focusLine}
              managed={declarations.data?.managedInGithub === true}
            />
          ) : fileEntry ? (
            <BatteryPolicySourceView
              key={`${fileEntry}:${focusLine ?? ""}`}
              entry={fileEntry}
              focusLine={focusLine}
            />
          ) : (
            <RootPolicySource
              focusLine={focusLine}
              declarations={declarations.data}
            />
          )}
        </TabsContent>
        <TabsContent value="effective">
          {/* The view fills the height it is given; here that is this card. */}
          <div className="flex h-[65vh] flex-col overflow-hidden rounded-b-lg border bg-background">
            <EffectivePolicyView
              environment={environment?.id ?? null}
              environmentPending={environments.isLoading}
            />
          </div>
        </TabsContent>
      </Tabs>
    </div>
  );
}

function RootPolicySource({
  focusLine,
  declarations,
}: {
  focusLine?: number;
  declarations: PolicyDeclarations | null | undefined;
}) {
  const policy = useGuardrailsPolicy();
  const sync = useAppaGithubSync();
  const { data: canUpdate } = useHasPermissions({
    guardrailsPolicy: ["update"],
  });
  const managed = declarations?.managedInGithub === true;
  const editUrl = managed ? githubPolicyFileUrl(sync.data, "edit") : null;
  if (policy.isLoading)
    return <Skeleton className="h-[65vh] w-full rounded-t-none" />;
  if (policy.isError || !policy.data)
    return (
      <QueryLoadError
        title="Could not load policy"
        error={policy.error}
        onRetry={() => policy.refetch()}
      />
    );
  return (
    <div className="overflow-hidden rounded-b-lg border bg-background">
      <InlineNotice
        variant="neutral"
        action={
          <>
            {editUrl && (
              <Button asChild size="xs" variant="outline">
                <a href={editUrl} target="_blank" rel="noopener noreferrer">
                  <span>Edit in repository</span>
                  <ExternalLink aria-hidden />
                </a>
              </Button>
            )}
            {!managed && canUpdate && (
              <OpenAppaChatButton size="xs" variant="outline">
                <span>Change in chat</span>
              </OpenAppaChatButton>
            )}
          </>
        }
      >
        <LockKeyhole aria-hidden />
        <span className="font-medium">Read-only source</span>
        <InlineNoticeText>
          {managed
            ? "Change this policy in its connected repository."
            : canUpdate
              ? "Change this policy with the configuration agent in chat."
              : "Ask an administrator to change this policy."}
        </InlineNoticeText>
      </InlineNotice>
      <AnnotatedEditor
        content={policy.data.content}
        focusLine={focusLine}
        declarations={
          // The annotations are line numbers into the revision they were read at.
          declarations?.rootRevision === policy.data.revision
            ? declarations
            : null
        }
      />
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 border-t px-4 py-3 text-xs text-muted-foreground">
        <span>Conversations follow saved changes.</span>
        <CompositionSummary declarations={declarations} />
      </div>
    </div>
  );
}

/**
 * The rules of an environment other than the built-in one, read-only like
 * the policy itself. With none, the card says whose policy the environment
 * follows instead of opening an editor on nothing.
 */
function EnvironmentPolicySource({
  environment,
  builtIn,
  onOpenBuiltIn,
  environmentsLoading,
  environmentsError,
  onRetryEnvironments,
  focusLine,
  managed,
}: {
  environment: PolicyEnvironment | null;
  /** The built-in environment, whose policy this one follows; null until it is read. */
  builtIn: PolicyEnvironment | null;
  /** Switch the page to the built-in environment. */
  onOpenBuiltIn: () => void;
  environmentsLoading: boolean;
  environmentsError: Error | null;
  onRetryEnvironments: () => void;
  focusLine?: number;
  /** Git sync owns the policy: the rules change in the repository. */
  managed: boolean;
}) {
  const rules = useGuardrailsEnvironmentPolicy(environment?.id ?? null);
  if (environmentsLoading || (environment && rules.isPending))
    return <Skeleton className="h-[65vh] w-full rounded-t-none" />;
  if (!environment)
    return (
      <QueryLoadError
        title="Could not load environments"
        error={environmentsError}
        onRetry={onRetryEnvironments}
      />
    );
  if (rules.isError || !rules.data)
    return (
      <QueryLoadError
        title="Could not load the environment's rules"
        error={rules.error}
        onRetry={() => rules.refetch()}
      />
    );
  const { name } = environment;
  const followed = followedPolicy(builtIn);
  return (
    <div className="overflow-hidden rounded-b-lg border bg-background">
      <InlineNotice
        variant="neutral"
        action={
          !managed && environment.canUpdate ? (
            <OpenAppaChatButton size="xs" variant="outline">
              <span>Change in chat</span>
            </OpenAppaChatButton>
          ) : null
        }
      >
        <LockKeyhole aria-hidden />
        <span className="font-medium">Read-only source</span>
        <InlineNoticeText>
          {managed
            ? `Change these rules in ${name}'s folder of the connected repository.`
            : environment.canUpdate
              ? "Change these rules with the configuration agent in chat."
              : "Ask an administrator to change these rules."}
        </InlineNoticeText>
      </InlineNotice>
      {rules.data.content.trim() === "" ? (
        <div className="flex h-[min(50vh,560px)] flex-col items-center justify-center gap-3 bg-muted/30 px-4 text-center text-sm text-muted-foreground">
          <span className="max-w-sm">
            {noOwnRulesText(name, builtIn?.name)}
          </span>
          {builtIn && (
            <Button size="sm" variant="outline" onClick={onOpenBuiltIn}>
              {`View ${followed}`}
            </Button>
          )}
        </div>
      ) : (
        <AnnotatedEditor
          // One editor per environment: another's rules open at their top.
          key={environment.id}
          content={rules.data.content}
          focusLine={focusLine}
          declarations={null}
          ariaLabel={`${name} environment rules`}
        />
      )}
    </div>
  );
}

/** The policy text with a glyph beside each line the declarations speak for. */
function AnnotatedEditor({
  content,
  focusLine,
  declarations,
  ariaLabel = "Guardrails policy",
}: {
  content: string;
  focusLine?: number;
  declarations: PolicyDeclarations | null;
  ariaLabel?: string;
}) {
  const [editor, setEditor] = useState<Parameters<OnMount>[0] | null>(null);
  const decorations = useMemo(
    () =>
      declarations
        ? annotationDecorations(policyAnnotations(declarations))
        : [],
    [declarations],
  );
  useEffect(() => {
    if (!editor) return;
    const collection = editor.createDecorationsCollection(decorations);
    return () => collection.clear();
  }, [editor, decorations]);
  useEffect(() => {
    if (!editor) return;
    return focusPolicyLine(editor, focusLine);
  }, [editor, focusLine]);
  return (
    <Editor
      height="min(50vh, 560px)"
      language="ini"
      value={content}
      onMount={setEditor}
      options={{
        ...POLICY_EDITOR_OPTIONS,
        readOnly: true,
        ariaLabel,
        glyphMargin: true,
      }}
    />
  );
}

/** One line on what the text composes to, beside the editor's own footer. */
function CompositionSummary({
  declarations,
}: {
  declarations: PolicyDeclarations | null | undefined;
}) {
  if (!declarations) return null;
  const { served } = compositionOf(declarations);
  if (served.kind === "root_only")
    return (
      <output
        data-testid="composition-summary"
        data-failed="true"
        className="text-destructive"
      >
        Composition failed: nothing is enforced
      </output>
    );
  // The batteries the policy itself includes compose into it.
  const own = declarations.batteries.filter(
    (battery) => battery.organization !== false,
  );
  const total = own.length;
  const files = declarations.repositoryFiles.length;
  const notEnforced = own.filter(
    (battery) => !batteryWorks(declarations, battery),
  ).length;
  const stale = served.kind === "previous";
  return (
    <output
      data-testid="composition-summary"
      data-batteries={total}
      data-not-enforced={notEnforced}
      data-stale={stale}
      // Each part keeps to one line and they wrap as wholes, so a phone
      // never strands a separator or splits "1 not enforced".
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
    >
      <span className={stale ? undefined : "whitespace-nowrap"}>
        {stale
          ? `${compositionNotice(declarations)?.title ?? "The latest revision was refused"} · an earlier composition stays enforced`
          : `${[
              total === 1 ? "1 battery" : `${total} batteries`,
              ...(files > 0
                ? [
                    files === 1
                      ? "1 repository file"
                      : `${files} repository files`,
                  ]
                : []),
            ].join(
              " and ",
            )} ${total + files === 1 ? "composes" : "compose"} into this policy`}
      </span>
      {notEnforced > 0 && (
        // Every included battery with a problem is in the Needs attention group.
        <Link
          href={batteriesHref("attention")}
          className="inline-flex items-center gap-1 whitespace-nowrap font-medium text-destructive underline-offset-2 hover:underline"
        >
          <TriangleAlert className="size-3.5" />
          <span>{notEnforced} not enforced</span>
        </Link>
      )}
    </output>
  );
}

/**
 * Repository files as the file picker lists them: the MCP servers' rules
 * under one heading, every other included file under another.
 */
function fileOptions(
  files: { value: string; label: string; mcpServerRules: boolean }[],
) {
  const option = (group: string) => (file: (typeof files)[number]) => ({
    value: file.value,
    label: file.label,
    group,
  });
  return [
    ...files.filter((file) => file.mcpServerRules).map(option(SERVER_RULES)),
    ...files
      .filter((file) => !file.mcpServerRules)
      .map(option(POLICY_FILE_KIND.repository.section)),
  ];
}

const SERVER_RULES = "MCP server rules";

/** What the effective tab says it shows while the latest attempt is refused. */
function servedHeading(composition: PolicyDeclarations["composition"]): string {
  const { served, refusal } = composition;
  if (served.kind === "root_only")
    return "Nothing is enforced: the root text alone";
  if (served.kind === "current" || served.rootRevision === null)
    return "Still enforced: the last composition that opened";
  return served.rootRevision === refusal?.rootRevision
    ? `Still enforced: the earlier composition of revision ${served.rootRevision}`
    : `Still enforced: revision ${served.rootRevision}`;
}

/**
 * The Policy page's link: a file of the policy, or another environment. The
 * URL leaves both out for the policy itself, read for the built-in one.
 */
function policyHref(params: {
  entry?: string;
  environment?: string | null;
}): string {
  const query = new URLSearchParams();
  if (params.entry) query.set("entry", params.entry);
  if (params.environment) query.set("environment", params.environment);
  const search = query.toString();
  return search ? `/openappa/policy?${search}` : "/openappa/policy";
}

/** The policy every other environment follows, as a sentence names it. */
function followedPolicy(builtIn: PolicyEnvironment | null): string {
  return builtIn ? `${builtIn.name}'s policy` : "the policy";
}
