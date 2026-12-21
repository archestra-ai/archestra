"use client";

import type { OnMount } from "@monaco-editor/react";
import { ExternalLink, LockKeyhole } from "lucide-react";
import { useCallback } from "react";
import { Editor } from "@/components/editor";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { InlineNotice, InlineNoticeText } from "@/components/ui/inline-notice";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useBatteryPolicySource,
  useBatterySource,
} from "@/lib/openappa-batteries.query";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import { batteryDisplayName } from "./battery-display-name";
import { githubRepositoryFileUrl } from "./github-managed-policy-notice";
import { focusPolicyLine } from "./policy-decorations";
import { POLICY_EDITOR_OPTIONS } from "./policy-editor-options";

/**
 * Read-only source for one include: the exact battery a tool rule links to,
 * or a file of the policy repository the root folds in, edited there.
 */
export function BatteryPolicySourceView({
  entry,
  focusLine,
}: {
  entry: string;
  focusLine?: number;
}) {
  const source = useBatteryPolicySource(entry);
  const onMount = useCallback<OnMount>(
    (editor) => {
      focusPolicyLine(editor, focusLine);
    },
    [focusLine],
  );

  if (source.isPending)
    return <Skeleton className="h-72 w-full rounded-t-none" />;
  if (source.isError || !source.data)
    return (
      <QueryLoadError
        title="Could not load battery policy source"
        error={source.error}
        onRetry={() => source.refetch()}
      />
    );

  const file = source.data.kind === "repository";
  return (
    <PolicyFileSource
      file={file}
      name={file ? source.data.name : batteryDisplayName(source.data.name)}
      entry={source.data.entry}
      content={source.data.content}
      onMount={onMount}
    />
  );
}

/**
 * Read-only source for a battery by its name: the text it adds where a
 * policy includes it. For a battery another environment's own rules include
 * and the policy itself does not, which has no include of the policy's to
 * read.
 */
export function NamedBatterySourceView({
  name,
  focusLine,
}: {
  name: string;
  focusLine?: number;
}) {
  const source = useBatterySource(name);
  const onMount = useCallback<OnMount>(
    (editor) => {
      focusPolicyLine(editor, focusLine);
    },
    [focusLine],
  );
  if (source.isPending)
    return <Skeleton className="h-72 w-full rounded-t-none" />;
  if (source.isError || !source.data)
    return (
      <QueryLoadError
        title="Could not load battery policy source"
        error={source.error}
        onRetry={() => source.refetch()}
      />
    );
  return (
    <PolicyFileSource
      file={false}
      name={batteryDisplayName(source.data.name)}
      entry={source.data.entry}
      content={source.data.content}
      onMount={onMount}
    />
  );
}

/**
 * Read-only source for one file another environment's own rules include
 * from its folder of the policy repository, edited there.
 */
export function EnvironmentFileSourceView({
  file,
  focusLine,
}: {
  file: { path: string; name: string; content: string };
  focusLine?: number;
}) {
  const onMount = useCallback<OnMount>(
    (editor) => {
      focusPolicyLine(editor, focusLine);
    },
    [focusLine],
  );
  return (
    <PolicyFileSource
      file
      name={file.name}
      entry={file.path}
      content={file.content}
      onMount={onMount}
    />
  );
}

/** One battery's or repository file's text, under where the file is changed. */
function PolicyFileSource({
  file,
  name,
  entry,
  content,
  onMount,
}: {
  /** A file of the policy repository, changed there; a battery when not. */
  file: boolean;
  name: string;
  /** The file's path from the policy file's folder. */
  entry: string;
  content: string;
  onMount: OnMount;
}) {
  const sync = useAppaGithubSync();
  const editUrl = file
    ? githubRepositoryFileUrl(sync.data, entry, "edit")
    : null;

  return (
    <section
      aria-label={
        file ? `${name} policy file source` : `${name} battery policy source`
      }
      className="overflow-hidden rounded-b-lg border bg-background"
    >
      {file ? (
        <InlineNotice
          variant="neutral"
          action={
            editUrl ? (
              <Button asChild size="xs" variant="outline">
                <a href={editUrl} target="_blank" rel="noopener noreferrer">
                  <span>Edit in repository</span>
                  <ExternalLink aria-hidden />
                </a>
              </Button>
            ) : null
          }
        >
          <LockKeyhole aria-hidden />
          <span className="font-medium">Read-only source</span>
          <InlineNoticeText>
            Change this file in its connected repository.
          </InlineNoticeText>
        </InlineNotice>
      ) : null}
      <Editor
        height="min(50vh, 560px)"
        language="ini"
        value={content}
        onMount={onMount}
        options={{
          ...POLICY_EDITOR_OPTIONS,
          readOnly: true,
          ariaLabel: file ? `${name} TOML` : `${name} battery policy TOML`,
        }}
      />
    </section>
  );
}

/**
 * A battery another environment's own rules include. One the policy itself
 * includes too reads as its include there; any other by its name.
 */
export function EnvironmentBatterySourceView({
  battery,
  focusLine,
}: {
  battery: { entry: string; name: string; organization: boolean };
  focusLine?: number;
}) {
  return battery.organization ? (
    <BatteryPolicySourceView entry={battery.entry} focusLine={focusLine} />
  ) : (
    <NamedBatterySourceView name={battery.name} focusLine={focusLine} />
  );
}
