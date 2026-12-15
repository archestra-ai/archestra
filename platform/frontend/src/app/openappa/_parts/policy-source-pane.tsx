"use client";

import type { Monaco, OnMount } from "@monaco-editor/react";
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { WorkspaceEditor } from "@/components/file-workspace/workspace-editor";
import { QueryLoadError } from "@/components/query-load-error";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import {
  useGuardrailsEnvironmentPolicy,
  useGuardrailsEnvironmentPolicyFiles,
  useGuardrailsPolicy,
  useGuardrailsPolicyEnvironments,
} from "@/lib/guardrails-policy.query";
import {
  type PolicyDeclarations,
  useBatteryPolicySource,
  usePolicyDeclarations,
} from "@/lib/openappa-batteries.query";
import { cn } from "@/lib/utils/tailwind";
import { batteryDisplayName } from "./battery-display-name";
import {
  annotationDecorations,
  focusPolicyLine,
  policyAnnotations,
} from "./policy-decorations";
import { POLICY_EDITOR_OPTIONS } from "./policy-editor-options";
import {
  noOwnRulesText,
  type PolicyFile,
  policyIncludeLinks,
} from "./policy-files";

/**
 * The open file, read-only, in an editor that fills the box it is given. The
 * policy itself marks each include and unused alias in its gutter, and its
 * include paths open their file on Cmd/Ctrl+click. An environment with no
 * rules of its own says whose policy it follows in place of an empty editor.
 */
export function PolicySourcePane({
  file,
  files,
  focusLine,
  onOpenEntry,
  serverRules,
  builtIn = null,
  className,
}: {
  /**
   * The built-in environment, whose policy an environment with no rules of
   * its own follows: its name, and how its policy is opened. Null until it
   * is read.
   */
  builtIn?: { name: string; onOpen: () => void } | null;
  /** Read the file as an MCP server's rules, with no Guardrails permission. */
  serverRules?: boolean;
  file: PolicyFile;
  /** Every file of the policy: the include paths that can be opened. */
  files: PolicyFile[];
  focusLine?: number;
  onOpenEntry: (entry: string) => void;
  className?: string;
}) {
  if (file.kind === "root")
    return (
      <RootSource
        path={file.path}
        files={files}
        focusLine={focusLine}
        onOpenEntry={onOpenEntry}
        className={className}
      />
    );
  if (file.kind === "environment")
    return (
      <EnvironmentRulesSource
        // One query per environment: another's rules start from their own loading state.
        key={file.key}
        file={file}
        builtIn={builtIn}
        focusLine={focusLine}
        className={className}
      />
    );
  if (file.ownerEnvironmentId)
    return (
      <EnvironmentFileSource
        key={file.key}
        environmentId={file.ownerEnvironmentId}
        path={file.path}
        name={file.label}
        focusLine={focusLine}
        className={className}
      />
    );
  return (
    <IncludeSource
      // One query per entry: a new file starts from its own loading state.
      key={file.key}
      entry={file.entry ?? file.path}
      serverRules={serverRules}
      focusLine={focusLine}
      className={className}
    />
  );
}

/**
 * What the editor answers when someone types into a read-only file: where
 * the file is changed instead, as Markdown. Null leaves the editor's own words.
 */
export const PolicyReadOnlyMessage = createContext<string | null>(null);

/** A read-only policy document in an editor that fills its container. */
export function PolicyPaneEditor({
  path,
  content,
  ariaLabel,
  focusLine,
  declarations = null,
  includeLinks,
  className,
}: {
  /** Names the editor's model, so each file keeps its own scroll position. */
  path: string;
  content: string;
  ariaLabel: string;
  focusLine?: number;
  /** The root's declarations, to mark its lines; null marks none. */
  declarations?: PolicyDeclarations | null;
  includeLinks?: { files: PolicyFile[]; onOpenEntry: (entry: string) => void };
  className?: string;
}) {
  const readOnlyMessage = useContext(PolicyReadOnlyMessage);
  const [mounted, setMounted] = useState<{
    editor: Parameters<OnMount>[0];
    monaco: Monaco;
  } | null>(null);
  const editor = mounted?.editor ?? null;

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
  }, [editor, decorations, path]);
  useEffect(() => {
    if (!editor) return;
    return focusPolicyLine(editor, focusLine);
  }, [editor, focusLine, path]);

  const links = useRef(includeLinks);
  links.current = includeLinks;
  useEffect(() => {
    if (!mounted) return;
    const { editor: codeEditor, monaco } = mounted;
    const provider = monaco.languages.registerLinkProvider(POLICY_LANGUAGE, {
      provideLinks(model: TextModel) {
        const target = links.current;
        if (!target || model !== codeEditor.getModel()) return { links: [] };
        const entries = new Set(
          target.files.flatMap((file) =>
            file.entry && !file.disabled ? [file.entry] : [],
          ),
        );
        return {
          links: policyIncludeLinks(model.getValue(), entries).map((link) => ({
            range: new monaco.Range(
              link.line,
              link.startColumn,
              link.line,
              link.endColumn,
            ),
            url: monaco.Uri.from({
              scheme: INCLUDE_LINK_SCHEME,
              path: `/${link.entry}`,
            }),
            tooltip: "Open file",
          })),
        };
      },
    });
    const opener = monaco.editor.registerLinkOpener({
      open(resource: { scheme: string; path: string }) {
        if (resource.scheme !== INCLUDE_LINK_SCHEME) return false;
        links.current?.onOpenEntry(resource.path.replace(/^\//, ""));
        return true;
      },
    });
    return () => {
      provider.dispose();
      opener.dispose();
    };
  }, [mounted]);

  return (
    <WorkspaceEditor
      className={className}
      language={POLICY_LANGUAGE}
      path={path}
      value={content}
      onMount={(nextEditor, monaco) =>
        setMounted({ editor: nextEditor, monaco })
      }
      options={{
        ...POLICY_EDITOR_OPTIONS,
        // These files run to thousands of lines.
        minimap: { enabled: true },
        fontSize: 13,
        padding: { top: 8, bottom: 8 },
        readOnly: true,
        readOnlyMessage: readOnlyMessage
          ? { value: readOnlyMessage }
          : undefined,
        ariaLabel,
        glyphMargin: declarations !== null,
      }}
    />
  );
}

export function PolicyPaneSkeleton({ className }: { className?: string }) {
  return (
    <div className={cn("p-3", className)}>
      <Skeleton className="h-full min-h-40 w-full" />
    </div>
  );
}

function RootSource({
  path,
  files,
  focusLine,
  onOpenEntry,
  className,
}: {
  path: string;
  files: PolicyFile[];
  focusLine?: number;
  onOpenEntry: (entry: string) => void;
  className?: string;
}) {
  const policy = useGuardrailsPolicy();
  const declarations = usePolicyDeclarations();
  if (policy.isLoading) return <PolicyPaneSkeleton className={className} />;
  if (policy.isError || !policy.data)
    return (
      <div className={cn("p-3", className)}>
        <QueryLoadError
          title="Could not load policy"
          error={policy.error}
          onRetry={() => policy.refetch()}
        />
      </div>
    );
  return (
    <PolicyPaneEditor
      path={path}
      content={policy.data.content}
      ariaLabel="Guardrails policy"
      focusLine={focusLine}
      // The annotations are line numbers into the revision they were read at.
      declarations={
        declarations.data?.rootRevision === policy.data.revision
          ? declarations.data
          : null
      }
      includeLinks={{ files, onOpenEntry }}
      className={className}
    />
  );
}

/**
 * The rules of an environment other than the built-in one. With none, the
 * pane says whose policy the environment follows instead of opening an
 * editor on nothing.
 */
function EnvironmentRulesSource({
  file,
  builtIn,
  focusLine,
  className,
}: {
  file: PolicyFile;
  builtIn: { name: string; onOpen: () => void } | null;
  focusLine?: number;
  className?: string;
}) {
  const environments = useGuardrailsPolicyEnvironments();
  const rules = useGuardrailsEnvironmentPolicy(file.environmentId ?? null);
  // A link opened this file before the environments were read: which
  // environment it is comes with them.
  if (file.environmentId === undefined)
    return environments.isLoading ? (
      <PolicyPaneSkeleton className={className} />
    ) : (
      <div className={cn("p-3", className)}>
        <QueryLoadError
          title="Could not load environments"
          error={environments.error}
          onRetry={() => environments.refetch()}
        />
      </div>
    );
  if (rules.isPending) return <PolicyPaneSkeleton className={className} />;
  if (rules.isError || !rules.data)
    return (
      <div className={cn("p-3", className)}>
        <QueryLoadError
          title="Could not load the environment's rules"
          error={rules.error}
          onRetry={() => rules.refetch()}
        />
      </div>
    );
  if (rules.data.content.trim() === "")
    return (
      <div
        className={cn(
          "flex flex-col items-center justify-center gap-3 bg-muted/30 px-4 text-center text-sm text-muted-foreground",
          className,
        )}
      >
        <span className="max-w-sm">
          {noOwnRulesText(file.label, builtIn?.name)}
        </span>
        {builtIn && (
          <Button size="sm" variant="outline" onClick={builtIn.onOpen}>
            {`View ${builtIn.name}'s policy`}
          </Button>
        )}
      </div>
    );
  return (
    <PolicyPaneEditor
      path={file.path}
      content={rules.data.content}
      ariaLabel={`${file.label} environment rules`}
      focusLine={focusLine}
      className={className}
    />
  );
}

/** One file another environment's own rules include from its folder. */
function EnvironmentFileSource({
  environmentId,
  path,
  name,
  focusLine,
  className,
}: {
  environmentId: string;
  path: string;
  name: string;
  focusLine?: number;
  className?: string;
}) {
  const files = useGuardrailsEnvironmentPolicyFiles(environmentId);
  if (files.isPending) return <PolicyPaneSkeleton className={className} />;
  const file = files.data?.find((candidate) => candidate.path === path);
  if (files.isError || !file)
    return (
      <div className={cn("p-3", className)}>
        <QueryLoadError
          title="Could not load the file"
          error={files.error}
          onRetry={() => files.refetch()}
        />
      </div>
    );
  return (
    <PolicyPaneEditor
      path={path}
      content={file.content}
      ariaLabel={`${name} TOML`}
      focusLine={focusLine}
      className={className}
    />
  );
}

/** One include: the exact battery a tool rule links to, or a repository file. */
function IncludeSource({
  entry,
  serverRules,
  focusLine,
  className,
}: {
  entry: string;
  serverRules?: boolean;
  focusLine?: number;
  className?: string;
}) {
  const source = useBatteryPolicySource(entry, { serverRules });
  if (source.isPending) return <PolicyPaneSkeleton className={className} />;
  if (source.isError || !source.data)
    return (
      <div className={cn("p-3", className)}>
        <QueryLoadError
          title="Could not load battery policy source"
          error={source.error}
          onRetry={() => source.refetch()}
        />
      </div>
    );
  const file = source.data.kind === "repository";
  const name = file ? source.data.name : batteryDisplayName(source.data.name);
  return (
    <PolicyPaneEditor
      path={entry}
      content={source.data.content}
      ariaLabel={file ? `${name} TOML` : `${name} battery policy TOML`}
      focusLine={focusLine}
      className={className}
    />
  );
}

type TextModel = NonNullable<ReturnType<Parameters<OnMount>[0]["getModel"]>>;

const POLICY_LANGUAGE = "ini";
const INCLUDE_LINK_SCHEME = "policy-file";
