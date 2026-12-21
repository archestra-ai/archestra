"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import type { OnMount } from "@monaco-editor/react";
import { ExternalLink, Layers, LockKeyhole, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { batteryDisplayName } from "@/app/openappa/_parts/battery-display-name";
import {
  BatteryPolicySourceView,
  EnvironmentFileSourceView,
  NamedBatterySourceView,
} from "@/app/openappa/_parts/battery-policy-source-view";
import { BATTERY_STATUS } from "@/app/openappa/_parts/battery-status";
import {
  batteryWorks,
  compositionNotice,
  compositionOf,
  enforcedStatus,
} from "@/app/openappa/_parts/composition-view";
import { EffectivePolicyView } from "@/app/openappa/_parts/effective-policy-view";
import { githubPolicyFileUrl } from "@/app/openappa/_parts/github-managed-policy-notice";
import {
  annotationDecorations,
  focusPolicyLine,
  policyAnnotations,
} from "@/app/openappa/_parts/policy-decorations";
import { POLICY_EDITOR_OPTIONS } from "@/app/openappa/_parts/policy-editor-options";
import { FOLLOWED_BY_EVERY_ENVIRONMENT } from "@/app/openappa/_parts/policy-environment-select";
import {
  ENVIRONMENT_RULES_ENTRY,
  noOwnRulesText,
} from "@/app/openappa/_parts/policy-files";
import { ClientRedirect } from "@/components/client-redirect";
import { Editor } from "@/components/editor";
import { Button } from "@/components/kit/button";
import { EmptyCard } from "@/components/kit/empty-card";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  type PolicyEnvironment,
  useGuardrailsEnvironmentPolicy,
  useGuardrailsEnvironmentPolicyFiles,
  useGuardrailsPolicy,
  useGuardrailsPolicyEnvironments,
} from "@/lib/guardrails-policy.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  type PolicyBattery,
  type PolicyDeclarations,
  useEffectivePolicy,
  usePolicyDeclarations,
} from "@/lib/openappa-batteries.query";
import {
  useAppaGithubSync,
  useServerRulesAccess,
} from "@/lib/openappa-github-sync.query";
import { POLICY_WORKSPACE_PATH } from "@/lib/openappa-policy-views";
import { ChatButton } from "../_parts/chat-button";
import {
  ENVIRONMENT_PARAM,
  EnvironmentPicker,
  useGuardrailsEnvironment,
} from "../_parts/environment-picker";
import { GUARDRAILS_HREF, GuardrailsPage } from "../_parts/guardrails-page";
import { SyncNotice } from "../_parts/sync-notice";

const POLICY_HREF = `${GUARDRAILS_HREF}/policy`;
const ROOT = "root";
const SERVER_RULES = "MCP server rules";
const REPOSITORY_FILES = "Repository files";

/**
 * /next: the guardrail policy of the selected environment, read-only: its
 * source, file by file, or the effective policy the runtime enforces. The
 * built-in environment's is the organization's policy with its batteries and
 * files, which every other environment follows; another environment's is
 * its own rules, with the batteries and files they include. A reader of MCP
 * servers' rules alone has no organization policy to read, so they go to
 * the file workspace, which lists their files.
 */
export default function NextGuardrailsPolicyPage() {
  const searchParams = useSearchParams();
  const line = Number(searchParams.get("line"));
  const focusLine = Number.isSafeInteger(line) && line > 0 ? line : undefined;
  const sourceEntry = searchParams.get("entry") ?? undefined;
  const environmentParam = searchParams.get(ENVIRONMENT_PARAM);
  const { scoped } = useServerRulesAccess();
  if (scoped === null) return null;
  if (scoped) return <ClientRedirect to={POLICY_WORKSPACE_PATH} keepQuery />;
  return (
    <GuardrailsPage tab="policy">
      <PolicyView
        sourceEntry={sourceEntry}
        focusLine={focusLine}
        environmentParam={environmentParam}
      />
    </GuardrailsPage>
  );
}

function PolicyView({
  sourceEntry,
  focusLine,
  environmentParam,
}: {
  sourceEntry?: string;
  focusLine?: number;
  /** The environment the URL names, by id; null for the built-in one. */
  environmentParam: string | null;
}) {
  const declarations = usePolicyDeclarations();
  const sync = useAppaGithubSync();
  const router = useRouter();
  const [view, setView] = useState<"source" | "effective">("source");
  const effective = useEffectivePolicy(view === "effective");
  const environmentsQuery = useGuardrailsPolicyEnvironments();
  const { environments, builtIn, named } = useGuardrailsEnvironment();
  // One environment leaves nothing to choose, and nothing to tell apart.
  const several = (environments?.length ?? 0) > 1;
  // Until the environments are read, one the URL names is taken to be
  // another: its own rules are shown once it is known, never the policy.
  const namedPending = !environments && environmentParam !== null;
  const ownFiles = useGuardrailsEnvironmentPolicyFiles(named?.id ?? null).data;
  const ownLevel = useGuardrailsEnvironmentPolicy(named?.id ?? null).data;
  // The batteries the environment's own rules include: each one's own
  // connection there.
  const ownBatteries = named
    ? (declarations.data?.batteries ?? []).flatMap((battery) => {
        const connection = battery.connections.find(
          (candidate) => candidate.environment === named.id,
        );
        return connection ? [{ battery, status: connection.status }] : [];
      })
    : [];
  const ownFile = named
    ? ownFiles?.find((file) => file.path === sourceEntry)
    : undefined;
  const ownBattery = named
    ? ownBatteries.find(({ battery }) => battery.entry === sourceEntry)?.battery
    : undefined;
  // The file the Source view opens: one of the environment's own, or of the
  // policy. Any other entry opens the environment's own rules; a link to
  // "the environment's own rules" opens the policy for the built-in one.
  const fileEntry = named
    ? (ownFile?.path ?? ownBattery?.entry)
    : sourceEntry === ENVIRONMENT_RULES_ENTRY
      ? undefined
      : sourceEntry;
  const rulesOrder =
    named && builtIn && ownLevel && ownLevel.content.trim() !== ""
      ? `Calls in ${named.name} follow these rules first, then ${builtIn.name}'s policy.`
      : null;
  // The environment the Effective view is read for, once there is a choice.
  const shownEnvironment = named ?? (several ? builtIn : undefined);
  // The self-service folder's files are MCP servers' rules; any other file
  // the root includes is the repository's own.
  const selfService = sync.data?.selfService;
  const serversFolder =
    selfService?.enabled && selfService.directory
      ? `${selfService.directory}/`
      : null;
  const files = named
    ? [
        { value: ROOT, label: "Environment rules" },
        ...ownBatteries.map(({ battery, status }) => ({
          value: battery.entry,
          label: batteryDisplayName(battery.name),
          group: "Batteries",
          badge: BATTERY_STATUS[status].label,
          disabled: status === "unavailable",
        })),
        ...fileOptions(
          (ownFiles ?? []).map((file) => ({
            value: file.path,
            label: file.name,
            mcpServerRules: file.mcpServerRules,
          })),
        ),
      ]
    : [
        {
          value: ROOT,
          label: "Organization policy",
          ...(several ? { description: FOLLOWED_BY_EVERY_ENVIRONMENT } : {}),
        },
        ...(declarations.data?.batteries ?? []).map((battery) => ({
          value: battery.entry,
          label: batteryDisplayName(battery.name),
          group: "Batteries",
          badge:
            BATTERY_STATUS[
              declarations.data
                ? enforcedStatus(declarations.data, battery)
                : battery.status
            ].label,
          disabled: battery.status === "unavailable",
        })),
        // The repository's files the root folds in, in include order.
        ...(declarations.data?.repositoryFiles ?? []).map((file) => ({
          value: file.path,
          label: file.path,
          group:
            serversFolder && file.path.startsWith(serversFolder)
              ? SERVER_RULES
              : REPOSITORY_FILES,
        })),
      ];
  const openBuiltIn = () => router.push(policyHref({}));

  return (
    <>
      {declarations.data?.managedInGithub && <SyncNotice healthy />}
      <div className="flex flex-col gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <SegmentedControl
            aria-label="Policy view"
            value={view}
            onValueChange={setView}
            options={[
              { value: "source", label: "Source" },
              { value: "effective", label: "Effective" },
            ]}
          />
          <EnvironmentPicker
            value={named?.id ?? null}
            // Another environment opens on its own source: a file of one is
            // not another's.
            onChange={(id) => router.push(policyHref({ environment: id }))}
          />
          {view === "source" && !namedPending && (
            <Select
              aria-label="Policy source file"
              className="w-64"
              searchPlaceholder={
                named ? "Search files" : "Search batteries and files"
              }
              value={fileEntry ?? ROOT}
              onValueChange={(value) =>
                router.push(
                  policyHref({
                    environment: named?.id ?? null,
                    entry: value === ROOT ? undefined : value,
                  }),
                )
              }
              options={files}
            />
          )}
          <span className="ml-auto flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
            {view === "effective" ? (
              effective.data &&
              (effective.data.lastError !== null ? (
                <span className="font-medium text-strong">
                  {servedHeading(compositionOf(effective.data))}
                </span>
              ) : (
                <span>
                  {shownEnvironment
                    ? `What the runtime enforces in ${shownEnvironment.name}, batteries included`
                    : "What the runtime enforces, batteries included"}
                </span>
              ))
            ) : fileEntry ? (
              <>
                <span className="min-w-0 truncate font-mono">{fileEntry}</span>
                {focusLine && (
                  <span className="whitespace-nowrap">{`Line ${focusLine}`}</span>
                )}
              </>
            ) : (
              <>
                {rulesOrder && <span>{rulesOrder}</span>}
                <Button asChild variant="ghost">
                  <a
                    href={getDocsUrl(
                      DocsPage.PlatformAiToolGuardrails,
                      "configure-with-the-agent",
                    )}
                    target="_blank"
                    rel="noreferrer"
                  >
                    <span>Policy guide</span>
                    <ExternalLink aria-hidden />
                  </a>
                </Button>
              </>
            )}
          </span>
        </div>
        {view === "effective" ? (
          <div className="flex h-[65vh] flex-col overflow-hidden rounded-lg border bg-card">
            <EffectivePolicyView
              environment={shownEnvironment?.id ?? null}
              environmentPending={environmentsQuery.isLoading}
            />
          </div>
        ) : namedPending ? (
          environmentsQuery.isError ? (
            <LoadError
              title="Couldn't load environments"
              error={environmentsQuery.error}
              onRetry={() => void environmentsQuery.refetch()}
            />
          ) : (
            <Skeleton className="h-[50vh] w-full" />
          )
        ) : named && ownFile ? (
          <div className="overflow-hidden rounded-lg border bg-card">
            <EnvironmentFileSourceView
              key={`${ownFile.path}:${focusLine ?? ""}`}
              file={ownFile}
              focusLine={focusLine}
            />
          </div>
        ) : named && ownBattery ? (
          <div className="overflow-hidden rounded-lg border bg-card">
            <OwnBatterySource
              key={`${named.id}:${ownBattery.entry}:${focusLine ?? ""}`}
              battery={ownBattery}
              focusLine={focusLine}
            />
          </div>
        ) : named ? (
          <EnvironmentSource
            environment={named}
            builtIn={builtIn}
            focusLine={focusLine}
            managed={declarations.data?.managedInGithub === true}
            onOpenBuiltIn={openBuiltIn}
          />
        ) : fileEntry ? (
          <div className="overflow-hidden rounded-lg border bg-card">
            <BatteryPolicySourceView
              key={`${fileEntry}:${focusLine ?? ""}`}
              entry={fileEntry}
              focusLine={focusLine}
            />
          </div>
        ) : (
          <RootSource focusLine={focusLine} declarations={declarations.data} />
        )}
      </div>
    </>
  );
}

function RootSource({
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
  if (policy.isLoading) return <Skeleton className="h-[50vh] w-full" />;
  if (policy.isError || !policy.data)
    return (
      <LoadError
        title="Couldn't load the policy"
        error={policy.error}
        onRetry={() => void policy.refetch()}
      />
    );
  return (
    <div className="flex flex-col gap-3">
      <Notice
        tone="info"
        icon={<LockKeyhole aria-hidden />}
        title="Read-only source"
        action={
          <>
            {editUrl && (
              <Button asChild>
                <a href={editUrl} target="_blank" rel="noopener noreferrer">
                  <span>Edit in repository</span>
                  <ExternalLink aria-hidden />
                </a>
              </Button>
            )}
            {!managed && canUpdate && (
              <ChatButton subject={{ kind: "suggestedPrompts" }}>
                Change in chat
              </ChatButton>
            )}
          </>
        }
      >
        {managed
          ? "Change this policy in its connected repository."
          : canUpdate
            ? "Change this policy with the configuration agent in chat."
            : "Ask an administrator to change this policy."}
      </Notice>
      <div className="overflow-hidden rounded-lg border bg-card">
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
      </div>
      <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs text-muted-foreground">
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
function EnvironmentSource({
  environment,
  builtIn,
  focusLine,
  managed,
  onOpenBuiltIn,
}: {
  environment: PolicyEnvironment;
  /** The built-in environment, whose policy this one follows. */
  builtIn: PolicyEnvironment | undefined;
  focusLine?: number;
  /** Git sync owns the policy: the rules change in the repository. */
  managed: boolean;
  onOpenBuiltIn: () => void;
}) {
  const rules = useGuardrailsEnvironmentPolicy(environment.id);
  if (rules.isPending) return <Skeleton className="h-[50vh] w-full" />;
  if (rules.isError || !rules.data)
    return (
      <LoadError
        title="Couldn't load the environment's rules"
        error={rules.error}
        onRetry={() => void rules.refetch()}
      />
    );
  const { name, canUpdate } = environment;
  return (
    <div className="flex flex-col gap-3">
      <Notice
        tone="info"
        icon={<LockKeyhole aria-hidden />}
        title="Read-only source"
        action={
          !managed &&
          canUpdate && (
            <ChatButton subject={{ kind: "suggestedPrompts" }}>
              Change in chat
            </ChatButton>
          )
        }
      >
        {managed
          ? `Change these rules in ${name}'s folder of the connected repository.`
          : canUpdate
            ? "Change these rules with the configuration agent in chat."
            : "Ask an administrator to change these rules."}
      </Notice>
      {rules.data.content.trim() === "" ? (
        <EmptyCard
          icon={Layers}
          title={`${name} has no rules of its own`}
          description={noOwnRulesText(name, builtIn?.name)}
          action={
            builtIn && (
              <Button variant="secondary" onClick={onOpenBuiltIn}>
                {`View ${builtIn.name}'s policy`}
              </Button>
            )
          }
        />
      ) : (
        <div className="overflow-hidden rounded-lg border bg-card">
          <AnnotatedEditor
            // One editor per environment: another's rules open at their top.
            key={environment.id}
            content={rules.data.content}
            focusLine={focusLine}
            declarations={null}
            ariaLabel={`${name} environment rules`}
          />
        </div>
      )}
    </div>
  );
}

/**
 * A battery another environment's own rules include. One the policy itself
 * includes too reads as its include there; any other by its name.
 */
function OwnBatterySource({
  battery,
  focusLine,
}: {
  battery: PolicyBattery;
  focusLine?: number;
}) {
  return battery.organization ? (
    <BatteryPolicySourceView entry={battery.entry} focusLine={focusLine} />
  ) : (
    <NamedBatterySourceView name={battery.name} focusLine={focusLine} />
  );
}

/** The policy text with a glyph beside each line the declarations speak for. */
function AnnotatedEditor({
  content,
  focusLine,
  declarations,
  ariaLabel = "Organization guardrails policy",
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
      height="min(60vh, 640px)"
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

/** What the text composes to, under the editor. */
function CompositionSummary({
  declarations,
}: {
  declarations: PolicyDeclarations | null | undefined;
}) {
  if (!declarations) return null;
  const { served } = compositionOf(declarations);
  if (served.kind === "root_only")
    return (
      <output data-testid="composition-summary" className="text-danger">
        Composition failed: nothing is enforced
      </output>
    );
  const total = declarations.batteries.length;
  const files = declarations.repositoryFiles.length;
  const notEnforced = declarations.batteries.filter(
    (battery) => !batteryWorks(declarations, battery),
  ).length;
  const stale = served.kind === "previous";
  const parts = [
    total === 1 ? "1 battery" : `${total} batteries`,
    ...(files > 0
      ? [files === 1 ? "1 repository file" : `${files} repository files`]
      : []),
  ];
  return (
    <output
      data-testid="composition-summary"
      className="flex flex-wrap items-center gap-x-3 gap-y-1"
    >
      <span>
        {stale
          ? `${compositionNotice(declarations)?.title ?? "The latest revision was refused"}; an earlier composition stays enforced`
          : `${parts.join(" and ")} ${total + files === 1 ? "composes" : "compose"} into this policy`}
      </span>
      {notEnforced > 0 && (
        <Link
          href={`${GUARDRAILS_HREF}/batteries?status=attention`}
          className="inline-flex items-center gap-1 font-medium whitespace-nowrap text-danger hover:underline"
        >
          <TriangleAlert aria-hidden className="size-3.5" />
          <span>{`${notEnforced} not enforced`}</span>
        </Link>
      )}
    </output>
  );
}

/** What the Effective view says it shows while the latest attempt is refused. */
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
 * Files an environment's own rules include as the file picker lists them:
 * the MCP servers' rules under one heading, every other file under another.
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
      .map(option(REPOSITORY_FILES)),
  ];
}

/**
 * The Policy page's link: a file, of another environment when one is
 * named. The URL leaves both out for the policy itself, read for the
 * built-in environment.
 */
function policyHref(params: {
  entry?: string;
  environment?: string | null;
}): string {
  const query = new URLSearchParams();
  if (params.entry) query.set("entry", params.entry);
  if (params.environment) query.set(ENVIRONMENT_PARAM, params.environment);
  const search = query.toString();
  return search ? `${POLICY_HREF}?${search}` : POLICY_HREF;
}
