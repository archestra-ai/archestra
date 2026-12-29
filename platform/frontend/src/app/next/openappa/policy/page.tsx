"use client";

import { DocsPage, getDocsUrl } from "@archestra/shared";
import type { OnMount } from "@monaco-editor/react";
import { ExternalLink, LockKeyhole, TriangleAlert } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { batteryDisplayName } from "@/app/openappa/_parts/battery-display-name";
import { BatteryPolicySourceView } from "@/app/openappa/_parts/battery-policy-source-view";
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
import { ClientRedirect } from "@/components/client-redirect";
import { Editor } from "@/components/editor";
import { Button } from "@/components/kit/button";
import { LoadError } from "@/components/kit/load-error";
import { Notice } from "@/components/kit/notice";
import { SegmentedControl } from "@/components/kit/segmented-control";
import { Select } from "@/components/kit/select";
import { Skeleton } from "@/components/kit/skeleton";
import Link from "@/components/link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useGuardrailsPolicy } from "@/lib/guardrails-policy.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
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
import { GUARDRAILS_HREF, GuardrailsPage } from "../_parts/guardrails-page";
import { SyncNotice } from "../_parts/sync-notice";

const POLICY_HREF = `${GUARDRAILS_HREF}/policy`;
const ROOT = "root";

/**
 * /next: the organization's guardrail policy, read-only: its source, file
 * by file, or the effective policy the runtime enforces. A reader of MCP
 * servers' rules alone has no organization policy to read, so they go to
 * the file workspace, which lists their files.
 */
export default function NextGuardrailsPolicyPage() {
  const searchParams = useSearchParams();
  const line = Number(searchParams.get("line"));
  const focusLine = Number.isSafeInteger(line) && line > 0 ? line : undefined;
  const sourceEntry = searchParams.get("entry") ?? undefined;
  const { scoped } = useServerRulesAccess();
  if (scoped === null) return null;
  if (scoped) return <ClientRedirect to={POLICY_WORKSPACE_PATH} keepQuery />;
  return (
    <GuardrailsPage tab="policy">
      <PolicyView sourceEntry={sourceEntry} focusLine={focusLine} />
    </GuardrailsPage>
  );
}

function PolicyView({
  sourceEntry,
  focusLine,
}: {
  sourceEntry?: string;
  focusLine?: number;
}) {
  const declarations = usePolicyDeclarations();
  const sync = useAppaGithubSync();
  const router = useRouter();
  const [view, setView] = useState<"source" | "effective">("source");
  const effective = useEffectivePolicy(view === "effective");
  // The self-service folder's files are MCP servers' rules; any other file
  // the root includes is the repository's own.
  const selfService = sync.data?.selfService;
  const serversFolder =
    selfService?.enabled && selfService.directory
      ? `${selfService.directory}/`
      : null;
  const files = [
    { value: ROOT, label: "Organization policy" },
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
          ? "MCP server rules"
          : "Repository files",
    })),
  ];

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
          {view === "source" && (
            <Select
              aria-label="Policy source file"
              className="w-64"
              searchPlaceholder="Search batteries and files"
              value={sourceEntry ?? ROOT}
              onValueChange={(value) =>
                router.push(
                  value === ROOT
                    ? POLICY_HREF
                    : `${POLICY_HREF}?${new URLSearchParams({ entry: value })}`,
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
                <span>What the runtime enforces, batteries included</span>
              ))
            ) : sourceEntry ? (
              <>
                <span className="min-w-0 truncate font-mono">
                  {sourceEntry}
                </span>
                {focusLine && (
                  <span className="whitespace-nowrap">{`Line ${focusLine}`}</span>
                )}
              </>
            ) : (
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
            )}
          </span>
        </div>
        {view === "effective" ? (
          <div className="flex h-[65vh] flex-col overflow-hidden rounded-lg border bg-card">
            <EffectivePolicyView />
          </div>
        ) : sourceEntry ? (
          <div className="overflow-hidden rounded-lg border bg-card">
            <BatteryPolicySourceView
              key={`${sourceEntry}:${focusLine ?? ""}`}
              entry={sourceEntry}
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

/** The policy text with a glyph beside each line the declarations speak for. */
function AnnotatedEditor({
  content,
  focusLine,
  declarations,
}: {
  content: string;
  focusLine?: number;
  declarations: PolicyDeclarations | null;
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
        ariaLabel: "Organization guardrails policy",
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
