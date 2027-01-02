"use client";

import type { UIMessage } from "@ai-sdk/react";
import type { ArchestraToolShortName } from "@archestra/shared";
import { createContext, type ReactNode, useContext, useMemo } from "react";
import { OpenAppaPolicyChange } from "./openappa-policy-change";
import {
  isPolicySaveTool,
  parsePolicyChange,
  parsePolicyOutput,
  runToolArguments,
} from "./openappa-policy-change.utils";

/** A completed preview: its tool call id, result, arguments, and whether the call it belongs to still waits for approval. */
export type PreviewedChange = {
  previewToolCallId: string;
  output: unknown;
  input: unknown;
  pendingApproval: boolean;
};

const NONE: ReadonlyMap<string, PreviewedChange> = new Map();
const PreviewedChangesContext = createContext(NONE);

export function PreviewedChangesProvider({
  value,
  children,
}: {
  value: ReadonlyMap<string, PreviewedChange>;
  children: ReactNode;
}) {
  return (
    <PreviewedChangesContext.Provider value={value}>
      {children}
    </PreviewedChangesContext.Provider>
  );
}

/**
 * The preview of the very change a call saves or proposes, if the
 * conversation holds one: the same text, read at the same revision or commit.
 */
export function usePreviewedChange(
  toolCallId: string | undefined,
): PreviewedChange | null {
  const previews = useContext(PreviewedChangesContext);
  return (toolCallId && previews.get(toolCallId)) || null;
}

/**
 * Tool call IDs of previews whose change waits for approval. The approval card
 * shows their diff, so their own cards need not be open as well.
 */
export function usePreviewsAwaitingApproval(): ReadonlySet<string> {
  const previews = useContext(PreviewedChangesContext);
  return useMemo(() => {
    const awaiting = new Set<string>();
    for (const change of previews.values()) {
      if (change.pendingApproval) {
        awaiting.add(change.previewToolCallId);
      }
    }
    return awaiting;
  }, [previews]);
}

/**
 * For each call that saves the policy or proposes a server's rules, the
 * completed preview of the very same change, keyed by that call, when that
 * preview is the latest one before it. The person approving the call reads
 * the preview's diff on the approval card. A call whose change was never
 * previewed has no entry here and shows what it sends, so nothing is approved
 * unseen.
 */
export function collectPreviewedChanges(
  messages: UIMessage[],
  getToolShortName: (name: string) => ArchestraToolShortName | null,
): ReadonlyMap<string, PreviewedChange> {
  // Resolve each tool call's final state across split invocation/result parts
  // so a settled proposal never pins its preview as still awaiting approval.
  const finalStateByCallId = new Map<string, string | undefined>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts ?? []) {
      if ("toolCallId" in part && typeof part.toolCallId === "string") {
        finalStateByCallId.set(
          part.toolCallId,
          "state" in part && typeof part.state === "string"
            ? part.state
            : undefined,
        );
      }
    }
  }

  // The latest preview so far, if its card shows a diff.
  let latest: {
    key: string;
    change: Omit<PreviewedChange, "pendingApproval">;
  } | null = null;
  const result = new Map<string, PreviewedChange>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.parts ?? []) {
      if (!("toolCallId" in part)) continue;
      let name =
        part.type === "dynamic-tool" ? part.toolName : part.type.slice(5);
      let args: unknown = part.input;
      if (getToolShortName(name) === "run_tool") {
        const wrapped = part.input as
          | { tool_name?: unknown; tool_args?: unknown }
          | undefined;
        if (typeof wrapped?.tool_name !== "string") continue;
        name = wrapped.tool_name;
        args = runToolArguments(wrapped.tool_args);
      }
      // run_tool also takes a built-in tool's bare short name.
      const shortName = getToolShortName(name) ?? name;
      const changeKey = CHANGE_KEYS.get(shortName);
      if (!changeKey) continue;
      const key = changeKey(args);
      if (!key) continue;
      if (isPolicySaveTool(shortName)) {
        if (latest?.key === key) {
          result.set(part.toolCallId, {
            ...latest.change,
            pendingApproval:
              finalStateByCallId.get(part.toolCallId) === "approval-requested",
          });
        }
      } else if (part.state === "output-available") {
        latest = showsAsDiff(part.output, args)
          ? {
              key,
              change: {
                previewToolCallId: part.toolCallId,
                output: part.output,
                input: args,
              },
            }
          : null;
      }
    }
  }
  return result.size ? result : NONE;
}

/**
 * Whether a preview's card shows the change as a diff: a result that reads
 * as a valid preview, with a diff that fits the file. Anything else (an
 * error text, a diff that cannot be undone) has no diff to approve, so the
 * call shows what it sends instead.
 */
function showsAsDiff(output: unknown, args: unknown): boolean {
  const parsed = parsePolicyOutput(output);
  return (
    !!parsed &&
    parsed.valid !== false &&
    parsePolicyChange(output, false, args) !== null
  );
}

/**
 * A previewed change in the card of the call that saves or proposes it: the
 * pull request's title and summary, and the diff, in place of the raw request
 * while the person decides. Once they have, the diff is the preview's to show.
 */
export function PreviewedChangeReview({
  previewed,
  input,
}: {
  previewed: PreviewedChange;
  input: unknown;
}) {
  const title = textArgument(input, "title");
  const summary = textArgument(input, "summary");
  const path = parsePolicyOutput(previewed.output)?.path;
  return (
    <>
      <div className="space-y-1 px-3 pt-3 text-sm empty:hidden">
        {title ? <p className="font-medium">{title}</p> : null}
        {summary ? <p>{summary}</p> : null}
        {previewed.pendingApproval ? null : (
          <p className="pb-3 text-muted-foreground">
            <span>The change previewed above</span>
            {typeof path === "string" ? (
              <>
                <span>, to </span>
                <span className="font-mono text-xs">{path}</span>
              </>
            ) : null}
            <span>.</span>
          </p>
        )}
      </div>
      {previewed.pendingApproval ? (
        <OpenAppaPolicyChange
          output={previewed.output}
          input={previewed.input}
        />
      ) : null}
    </>
  );
}

/** What approving a change does, for the approval row. */
export function policyApprovalText(previewed: PreviewedChange): string {
  const change = parsePolicyOutput(previewed.output);
  if (change?.delivery === "revision")
    return change.turnsOnEnforcement === true
      ? "Approving saves this policy and turns Guardrails on."
      : "Approving saves this policy.";
  return change?.autoMerge === true
    ? "Approving opens a pull request with this change. It merges by itself once its checks pass."
    : "Approving opens a pull request with this change. Nothing applies until it is merged.";
}

/**
 * What a policy preview and its save both name: the revision read, and the
 * complete text or the edits. A model in strict function-calling mode fills
 * the field it does not use with "", [] or null, so those read as absent.
 */
function policyKey(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const { expectedRevision, content, edits } = args as Record<string, unknown>;
  if (typeof expectedRevision !== "number") return null;
  const replacements = (Array.isArray(edits) ? edits : []).map(
    (edit: Record<string, unknown> | null) => [
      edit?.oldText,
      edit?.newText,
      edit?.replaceAll === true,
    ],
  );
  const text = typeof content === "string" ? content : "";
  if (!text && replacements.length === 0) return null;
  return `policy\n${expectedRevision}\n${JSON.stringify([text, replacements])}`;
}

/**
 * What a preview and its proposal both name: the server, the commit read, and
 * the rules file or the battery change.
 */
function fileKey(args: unknown): string | null {
  if (!args || typeof args !== "object") return null;
  const { mcpServerId, expectedCommit, content, battery } = args as Record<
    string,
    unknown
  >;
  if (typeof mcpServerId !== "string" || typeof expectedCommit !== "string")
    return null;
  if (typeof content === "string")
    return `${mcpServerId}\n${expectedCommit}\n${content}`;
  const { name, change, others } = (battery ?? {}) as Record<string, unknown>;
  if (typeof name !== "string" || typeof change !== "string") return null;
  // The other servers of the same change, in any order.
  const more = (Array.isArray(others) ? others : [])
    .map((other: Record<string, unknown> | null) =>
      other ? `${other.change} ${other.mcpServerId}` : "",
    )
    .sort()
    .join(",");
  return `${mcpServerId}\n${expectedCommit}\nbattery ${change} ${name}\n${more}`;
}

function textArgument(input: unknown, name: string): string | null {
  if (!input || typeof input !== "object") return null;
  const args = input as Record<string, unknown>;
  const value = args[name];
  if (typeof value === "string") return value;
  return textArgument(runToolArguments(args.tool_args), name);
}

/** How each call that previews, saves or proposes a change names it. */
const CHANGE_KEYS: ReadonlyMap<string, (args: unknown) => string | null> =
  new Map([
    ["preview_guardrails_policy_change", policyKey],
    ["update_guardrails_policy", policyKey],
    ["preview_guardrails_server_rules_change", fileKey],
    ["propose_guardrails_server_rules_change", fileKey],
  ]);
