import type { IncomingHttpHeaders } from "node:http";
import { EXTERNAL_AGENT_ID_HEADER } from "@archestra/shared/consts";
import { isClaudeDesktopClientAgentId } from "@archestra/shared/interactions/client";
import { policyCallId } from "@/openappa/call-id";
import { DEFERRED_CHILD_REPLY } from "@/openappa/child-return";
import { verifyChildTrajectoryReceipt } from "@/openappa/child-trajectory-receipt";
import {
  type AppaSessionIdentity,
  declaredInputSchema,
  declaredToolEntries,
} from "@/openappa/wire";
import { parseClaudeMetadataSessionId } from "@/routes/proxy/utils/headers/session-id";
import { ApiError } from "@/types";
import type { CommonToolResult } from "@/types/common-llm-format";
import { asRecord } from "@/utils/as-record";
import type {
  AppaClientAdapter,
  AppaHostLaunchedSpawn,
  AppaMatchContext,
  AppaRelayArrival,
  AppaRelayMessage,
  AppaRelayRecipient,
  AppaSpawnPromptField,
  AppaTeammateLaunch,
  AskUserArguments,
  NativeQuestionResult,
} from "../types";
import { questionHeader, readHeader } from "../utils";
import {
  admitClaudeCodeRelayReport,
  claudeCodeRelayArrivals,
  isClaudeCodeRelayReceipt,
} from "./claude-code-relay";
import {
  claudeDesktopGroupedAnswer,
  claudeDesktopQuestion,
  claudeOversizedQuestion,
} from "./claude-question";
import { structuredQuestionRuling } from "./native-question-ruling";
import {
  bindMintedChildTrajectory,
  localToolName,
  namesChildrenFromArguments,
  nativeId,
  stringField,
  stripRecordFields,
} from "./trajectory";

/** Reads native identity signals without composing or binding a trajectory. */
export function claudeCodeNativeChildIds(context: AppaMatchContext): {
  parentNativeId: string | undefined;
  childNativeId: string | undefined;
} {
  return {
    parentNativeId: parentSessionId(context),
    childNativeId: childAgentId(context),
  };
}

/** Whether an adapter id belongs to the Claude Code / Claude Desktop family. */
export function isClaudeCodeFamilyAdapter(
  id: string | undefined,
): id is "claude-code" | "claude-desktop" {
  return id === "claude-code" || id === "claude-desktop";
}

/**
 * Whether this Claude Code request's `AskUserQuestion` tool supports
 * `option.preview`. Claude Code v2.1.337+ / v2.1.340 removed `preview` from
 * `options.items.properties` (`additionalProperties: false`) and rejects cards
 * that include it with `InputValidationError`.
 */
export function claudeAskUserQuestionSupportsOptionPreview(context?: {
  headers?: IncomingHttpHeaders;
  requestBody?: unknown;
}): boolean {
  for (const entry of declaredToolEntries(context?.requestBody)) {
    if (entry.namespace !== undefined || entry.name !== "AskUserQuestion") {
      continue;
    }
    const schema = declaredInputSchema(entry.tool);
    const questions = asRecord(asRecord(schema?.properties)?.questions);
    const questionItem = asRecord(questions?.items);
    const options = asRecord(asRecord(questionItem?.properties)?.options);
    const optionItem = asRecord(options?.items);
    if (!optionItem) continue;
    const optionProperties = asRecord(optionItem.properties);
    if (optionProperties && Object.hasOwn(optionProperties, "preview")) {
      return true;
    }
    if (
      (optionProperties && Object.keys(optionProperties).length > 0) ||
      optionItem.additionalProperties === false
    ) {
      return false;
    }
  }
  const userAgent = readHeader(context?.headers ?? {}, "user-agent") ?? "";
  const match = /\bclaude-(?:cli|code)\/(\d+)\.(\d+)\.(\d+)\b/i.exec(userAgent);
  if (match) {
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (
      major > 2 ||
      (major === 2 && (minor > 1 || (minor === 1 && patch >= 337)))
    ) {
      return false;
    }
  }
  return true;
}

/**
 * An agent opens a new child trajectory. A `Skill` call runs in the spawner's
 * trajectory; a forked skill's subagent binds when it starts (see
 * `hostLaunchedSpawn`).
 */
const CHILD_SPAWN_TOOLS = new Set(["Agent", "Task"]);
const FAN_OUT_SPAWN_TOOLS = new Set(["Workflow"]);
/** Runs a skill, in the caller's trajectory or a forked subagent of its own. */
const SKILL_TOOL = "Skill";
/** How Claude Code heads the history of a forked skill's subagent. */
const SKILL_LAUNCH_HEADER = "Base directory for this skill: ";
/** How Claude Code heads the reminder that lists the skills an agent can run. */
const SKILL_LISTING_HEADER =
  "The following skills are available for use with the Skill tool:";
const SYSTEM_REMINDER_OPEN = "<system-reminder>";
const STRUCTURED_OUTPUT_TOOL = "StructuredOutput";
const HANDBACK_TOOLS = new Set(["SubagentHandback", STRUCTURED_OUTPUT_TOOL]);
const HANDBACK_VALUE_KEYS = ["message", "result", "content", "output"] as const;
// A background Bash command's output (`tasks/b<8 base36>.output`) shares the
// directory with agent transcripts (`tasks/a<hex>.output`) and is the
// caller's own output. Any other id, or a glob, may name a child.
const CHILD_PATHS = [
  { prefix: "tasks/", suffix: ".output", ownOutputId: /^b[0-9a-z]{8}$/u },
  { prefix: "subagents/agent-", suffix: ".jsonl" },
  { prefix: "subagents/workflows/", suffix: ".jsonl" },
] as const;
const ASYNC_LAUNCH_STATUS = "Async agent launched successfully.";
// Claude returns this client status when its handback retries are exhausted.
// No child output crossed, and SendMessage can still resume the child.
const NO_HANDBACK_STATUS =
  "The subagent ended without delivering a report through SubagentHandback, so no report was delivered.";
/**
 * The Agent tool also acknowledges a teammate and a cloud agent when they
 * start. Like the background launch, these carry no child output: the child
 * reports later, so no retained return exists for them.
 */
const TEAMMATE_LAUNCH_STATUS = "Spawned successfully.";
const CLOUD_LAUNCH_STATUS = "Cloud agent launched.";
const LAUNCH_ACKNOWLEDGEMENTS = [
  { status: TEAMMATE_LAUNCH_STATUS, labels: ["agent_id", "name"] },
  { status: CLOUD_LAUNCH_STATUS, labels: ["taskId"] },
] as const;
/** The Agent tool's launch records: the status each reads as, and its id fields. */
const LAUNCH_RECORDS: Readonly<
  Record<string, { status: string; fields: readonly string[] }>
> = {
  async_launched: {
    status: ASYNC_LAUNCH_STATUS,
    fields: ["agent_id", "agentId", "task_id", "taskId"],
  },
  remote_launched: {
    status: CLOUD_LAUNCH_STATUS,
    fields: ["task_id", "taskId"],
  },
};
/** Claude Code's messages between a lead, its teammates, and other agents. */
const RELAY_TOOLS = new Set(["SendMessage"]);
/**
 * The names a child uses for the agent that started it: a teammate's lead,
 * and the main conversation a background subagent reports to.
 */
const PARENT_NAMES = new Set(["team-lead", "main"]);
/** Explicit addresses of another session: a socket, a bridge, or a listed name with its ref. */
const SESSION_ADDRESS =
  /^(?:uds:|bridge:|local_|\/|\\\\\.\\pipe\\)|\s\[[0-9a-f]{6,12}\]$/;
const MAX_CHILD_ID_LENGTH = 128;

/** Identifies Claude Code Messages requests and normalizes local tool names. */
export class AppaClaudeCodeAdapter implements AppaClientAdapter {
  readonly id: "claude-code" | "claude-desktop" = "claude-code";
  readonly trajectoryPrefix: string = "cc";
  readonly spawnErrorReporter = "Claude Code";
  protected readonly provenance: {
    header: NonNullable<AppaSessionIdentity["provenance"]>;
    metadata: NonNullable<AppaSessionIdentity["provenance"]>;
  } = {
    header: "claude-code-header",
    metadata: "claude-code-metadata",
  };
  readonly childTranscriptPaths = CHILD_PATHS;
  readonly resumesForBackgroundReturns = true;
  readonly nativeQuestion = {
    toolName: "AskUserQuestion",
    maxOptions: 4,
    // A review shows its call in each option's preview, inside the form, and
    // asks one line about it.
    fromAskUser: (
      args: AskUserArguments,
      context?: { headers?: IncomingHttpHeaders; requestBody?: unknown },
    ) => {
      const previews =
        claudeAskUserQuestionSupportsOptionPreview(context) &&
        showsCallPreview(args);
      return {
        questions: [
          {
            question: previews ? args.shortQuestion : args.question,
            // Claude Code's AskUserQuestion tab label is at most 12 characters.
            header: questionHeader(args.header, 12),
            options: args.options.map((option) => ({
              label: option.label,
              description: option.description ?? option.label,
              ...(previews
                ? { preview: option.preview ?? args.callPreview }
                : {}),
            })),
            multiSelect: args.allowMultiple === true,
          },
        ],
      };
    },
    rulingFromResult: (
      result: NativeQuestionResult,
      asked: AskUserArguments,
    ) => {
      const primary = structuredQuestionRuling(result, shownQuestion(asked));
      if (
        primary === "unrecognized" &&
        showsCallPreview(asked) &&
        asked.question !== asked.shortQuestion
      ) {
        return structuredQuestionRuling(result, asked.question);
      }
      return primary;
    },
    formFallback: true,
  };
  // Claude Code connects MCP servers in the background and declares this tool
  // in the requests it sends before they are ready.
  readonly pendingServersTool = "WaitForMcpServers";
  // When Claude Code defers MCP gateway remedy tools behind ToolSearch, load
  // them automatically on the first remediable block.
  gatewayToolsSearch(serverName: string) {
    return {
      name: "ToolSearch",
      arguments: JSON.stringify({
        query: `+${serverName} remedy`,
      }),
    };
  }
  // Observed on 2.1.310: "No such tool available" comes back as an error result.
  readonly answersUndeclaredCalls = true;
  // A gateway that needs a sign-in is not pending, so the wait tool is not
  // declared and never carries the denial: /mcp is where the person sees that.
  gatewayToolsHint(serverName: string): string {
    return `Run /mcp in Claude Code. If "${serverName}" is still connecting, wait for it. If it needs authentication, select it and sign in. If it is not listed, connect Claude Code again and start a new session. Then send your message again.`;
  }
  matches(context: AppaMatchContext): boolean {
    if (isClaudeDesktopSignal(context)) return false;
    const userAgent = (
      readHeader(context.headers, "user-agent") ?? ""
    ).toLowerCase();
    return (
      userAgent.includes("claude-code") ||
      userAgent.includes("claude-cli") ||
      readHeader(context.headers, "x-claude-code-session-id") !== undefined
    );
  }

  classifyToolName(name: string): "gateway" | "local" {
    return name.startsWith("mcp/") || name.startsWith("mcp__")
      ? "gateway"
      : "local";
  }

  normalizeLocalToolName(name: string): string {
    // Older receipts used this adapter's invalid host decoration. Normalize it
    // back to Claude's native spelling so the Archestra runtime can derive it.
    return name.startsWith("host/claude-code/")
      ? name.slice("host/claude-code/".length)
      : name;
  }

  /**
   * Extracts the native session ID from Claude Code headers or metadata.
   * Claude Code sends the same session ID across resumes and `/compact` continuations.
   * Forks use replayed trajectory stamps to continue on the parent root.
   */
  extractSessionIdentity(
    context: AppaMatchContext,
  ): AppaSessionIdentity | undefined {
    const sessionId = readHeader(context.headers, "x-claude-code-session-id");
    if (sessionId) return { sessionId, provenance: this.provenance.header };
    const userId = stringField(
      asRecord(asRecord(context.requestBody)?.metadata)?.user_id,
    );
    const metadataSession = parseClaudeMetadataSessionId(userId);
    return metadataSession
      ? { sessionId: metadataSession, provenance: this.provenance.metadata }
      : undefined;
  }

  isSpawnTool(name: string, namespace?: string): boolean {
    if (namespace !== undefined || this.classifyToolName(name) !== "local") {
      return false;
    }
    const local = localToolName(name);
    return CHILD_SPAWN_TOOLS.has(local) || FAN_OUT_SPAWN_TOOLS.has(local);
  }

  isFanOutSpawnTool(name: string, namespace?: string): boolean {
    if (namespace !== undefined || this.classifyToolName(name) !== "local") {
      return false;
    }
    return FAN_OUT_SPAWN_TOOLS.has(localToolName(name));
  }

  hostLaunchedSpawn(
    context: AppaMatchContext,
  ): AppaHostLaunchedSpawn | undefined {
    const skill = forkedSkillName(context.requestBody);
    if (!skill) return undefined;
    // A skill forked inside a subagent names that subagent; one the lead
    // forked names none.
    const header = readHeader(context.headers, "x-claude-code-parent-agent-id");
    const spawnerNativeId =
      header === undefined
        ? undefined
        : nativeId(header, "Claude Code parent agent id");
    return {
      tool: SKILL_TOOL,
      arguments: { skill },
      ...(spawnerNativeId ? { spawnerNativeId } : {}),
    };
  }

  isForegroundSpawn(call: { name: string; arguments: unknown }): boolean {
    if (!this.isSpawnTool(call.name)) return false;
    const args = argumentRecord(call.arguments) ?? {};
    // A named call starts a teammate, and a remote one a cloud agent: both
    // acknowledge the launch and report later, as a background child does.
    return (
      args.run_in_background !== true &&
      args.isolation !== "remote" &&
      !stringField(args.name)?.trim() &&
      !stringField(args.team_name)?.trim()
    );
  }

  relayMessage(call: {
    name: string;
    arguments: unknown;
  }): AppaRelayMessage | undefined {
    if (!RELAY_TOOLS.has(localToolName(call.name))) return undefined;
    const args = argumentRecord(call.arguments);
    const to = stringField(args?.to)?.trim();
    const message = args?.message;
    // An empty message carries nothing to cross. Claude Code refuses one
    // unless it only subscribes to an idle notice, and a crossing with no
    // output would end the sender's branch for good.
    if (!to || message === undefined || message === null || message === "")
      return undefined;
    return {
      to: relayRecipient(to),
      value: typeof message === "string" ? message : JSON.stringify(message),
      structured: typeof message !== "string",
    };
  }

  isRelayTool(name: string): boolean {
    return RELAY_TOOLS.has(localToolName(name));
  }

  isRelayReceipt(content: unknown): boolean {
    return isClaudeCodeRelayReceipt(content);
  }

  admitRelayReport(
    content: unknown,
    records: readonly string[],
  ): { content: unknown; withheld: boolean } {
    return admitClaudeCodeRelayReport(content, records);
  }

  rewriteRelayMessage(args: unknown, value: string): string {
    // The sender's summary previews the message it replaced. Without one,
    // Claude Code previews the first line of the message it sends.
    const { summary: _summary, ...rest } = argumentRecord(args) ?? {};
    return JSON.stringify({ ...rest, message: value });
  }

  relayArrivals(requestBody: unknown): AppaRelayArrival[] {
    return claudeCodeRelayArrivals(requestBody);
  }

  launchIdentity(
    text: string,
  ): { name?: string; childNativeId: string } | undefined {
    if (!text.startsWith(TEAMMATE_LAUNCH_STATUS)) {
      const identifier = childLaunchIdentifier(text);
      return identifier?.label === "agentId"
        ? { childNativeId: identifier.value }
        : undefined;
    }
    const id = /^agent_id:[ \t]*(\S+)[ \t]*$/m.exec(text)?.[1];
    const name = /^name:[ \t]*(\S+)[ \t]*$/m.exec(text)?.[1];
    if (!id || !name || !isChildId(id) || !isChildId(name)) return undefined;
    if (id !== name && !id.startsWith(`${name}@`)) return undefined;
    return { name, childNativeId: id };
  }

  teammateLaunches(requestBody: unknown): Map<string, AppaTeammateLaunch> {
    const launches = new Map<string, AppaTeammateLaunch>();
    for (const { text, content, callId, teammate } of spawnResultTexts(
      requestBody,
    )) {
      if (!text.startsWith(TEAMMATE_LAUNCH_STATUS)) {
        const identifier = childLaunchIdentifier(content);
        if (identifier?.label === "agentId" && isChildId(teammate)) {
          launches.set(teammate, {
            childNativeId: identifier.value,
            spawnCallId: policyCallId(callId),
          });
        }
        continue;
      }
      const id = /^agent_id:[ \t]*(\S+)[ \t]*$/m.exec(text)?.[1];
      const name = /^name:[ \t]*(\S+)[ \t]*$/m.exec(text)?.[1];
      if (id && name === teammate && isChildId(id) && isChildId(name))
        launches.set(name, {
          childNativeId: id,
          spawnCallId: policyCallId(callId),
        });
    }
    return launches;
  }

  /** Claude Code names a teammate `<name>@<team>`; a subagent's id has no `@`. */
  isTeammate(childNativeId: string): boolean {
    return childNativeId.includes("@");
  }

  teammateName(call: { name: string; arguments: unknown }): string | undefined {
    if (!CHILD_SPAWN_TOOLS.has(localToolName(call.name))) return undefined;
    const name = stringField(argumentRecord(call.arguments)?.name)?.trim();
    return name && isChildId(name) ? name : undefined;
  }

  isChildHandbackTool(name: string): boolean {
    return HANDBACK_TOOLS.has(localToolName(name));
  }

  childHandbackValue(args: unknown, toolName?: string): string | undefined {
    const raw = typeof args === "string" ? args : undefined;
    const parsed = raw ? parseJson(raw) : undefined;
    const record = asRecord(args) ?? asRecord(parsed);
    if (toolName && localToolName(toolName) === STRUCTURED_OUTPUT_TOOL) {
      return record ? JSON.stringify(record) : undefined;
    }
    if (!record) return raw;
    for (const key of HANDBACK_VALUE_KEYS) {
      const value = record[key];
      if (typeof value === "string") return value;
    }
    return undefined;
  }

  deferredChildHandbackValue(params: {
    toolName: string;
    requestBody: unknown;
  }): string | undefined {
    if (localToolName(params.toolName) !== STRUCTURED_OUTPUT_TOOL) {
      return DEFERRED_CHILD_REPLY;
    }
    const schema = declaredStructuredOutputSchema(params.requestBody);
    if (!schema) {
      return JSON.stringify({ deferred: true, message: DEFERRED_CHILD_REPLY });
    }
    const placeholder = synthesizeDeferredStructuredOutput(schema);
    return placeholder ? JSON.stringify(placeholder) : undefined;
  }

  rewriteChildHandback(
    args: unknown,
    admitted: string,
    toolName?: string,
  ): string | Record<string, unknown> | undefined {
    if (toolName && localToolName(toolName) === STRUCTURED_OUTPUT_TOOL) {
      const structured = asRecord(parseJson(admitted));
      if (!structured) return undefined;
      return typeof args === "string" ? JSON.stringify(structured) : structured;
    }
    const raw = typeof args === "string" ? args : undefined;
    const parsed = raw ? parseJson(raw) : undefined;
    const record = asRecord(args) ?? asRecord(parsed);
    if (!record) return admitted;
    const key =
      HANDBACK_VALUE_KEYS.find(
        (candidate) => typeof record[candidate] === "string",
      ) ?? "message";
    const rewritten = { [key]: admitted };
    return typeof args === "string" ? JSON.stringify(rewritten) : rewritten;
  }

  normalizeChildLaunchResult(result: CommonToolResult): string | undefined {
    if (!CHILD_SPAWN_TOOLS.has(localToolName(result.name)) || result.isError)
      return undefined;
    const identifier = childLaunchIdentifier(result.content);
    return identifier
      ? `${identifier.status}\n${identifier.label}: ${identifier.value}`
      : launchAcknowledgement(result.content);
  }

  isChildCompletionResult(result: CommonToolResult): boolean {
    if (!CHILD_SPAWN_TOOLS.has(localToolName(result.name)) || result.isError)
      return false;
    return this.normalizeChildLaunchResult(result) === undefined;
  }

  spawnPromptField(
    name: string,
    _args?: Record<string, unknown>,
  ): AppaSpawnPromptField | undefined {
    return CHILD_SPAWN_TOOLS.has(localToolName(name))
      ? { field: "prompt", kind: "text" }
      : undefined;
  }

  nativeConversationId(context: AppaMatchContext): string | undefined {
    // In-process children share the lead's conversation; split-pane teammates
    // have their own conversation and separately report parent_session_id.
    return (
      this.extractSessionIdentity(context)?.sessionId ??
      parentSessionId(context)
    );
  }

  /** Native parent signal used to keep delegated children out of fork tracing. */
  nativeSpawnParentId(
    context: AppaMatchContext,
    _sessionId: string,
  ): string | undefined {
    const parentNativeId = parentSessionId(context);
    const child = this.bindChildTrajectory(context);
    return child && child.sessionId !== parentNativeId
      ? parentNativeId
      : undefined;
  }

  namesChildren(params: { rootId: string; arguments: unknown }): string[] {
    const named = new Set(
      namesChildrenFromArguments({
        rootId: params.rootId,
        arguments: params.arguments,
        pathPatterns: CHILD_PATHS,
      }),
    );
    for (const agent of collectWorkflowAgentIds(params.arguments)) {
      const candidate = `${params.rootId}:${agent}`;
      if (
        candidate !== params.rootId &&
        !`:${params.rootId}:`.includes(`:${agent}:`)
      ) {
        named.add(candidate);
      }
    }
    return [...named].sort();
  }

  /**
   * A tool's own model call, like the one WebFetch reads its page with,
   * carries the headers of the agent that ran the tool but none of that
   * agent's conversation: it declares no tools, and no verified marker or
   * receipt binds it to a spawn. It is part of the tool's run, not a turn of
   * the child, so it stays out of the child's trajectory as the lead's own
   * tool-free requests do.
   */
  bindChildTrajectory(context: AppaMatchContext) {
    const parentNativeId = parentSessionId(context);
    const nativeMetadata = claudeUserMetadata(context);
    const childNativeId = childAgentId(context);
    const sessionOnlyMetadata =
      stringField(nativeMetadata?.session_id) &&
      !stringField(nativeMetadata?.parent_session_id) &&
      !childNativeId;
    // A shared session id cannot distinguish a root from a marker-only child.
    // Do not adopt a quoted receipt; a signed opening marker may still bind it.
    const bindingContext =
      sessionOnlyMetadata && context.trustedContext
        ? {
            ...context,
            trustedContext: {
              ...context.trustedContext,
              request: {
                ...context.trustedContext.request,
                childTrajectoryReceipts: [],
              },
            },
          }
        : context;
    const child = bindMintedChildTrajectory({
      context: bindingContext,
      parentNativeId,
      childNativeId,
    });
    const trusted = context.trustedContext;
    if (
      sessionOnlyMetadata &&
      !child &&
      trusted &&
      parentNativeId &&
      trusted.request.childTrajectoryReceipts?.some((receipt) =>
        verifyChildTrajectoryReceipt({
          receipt,
          organizationId: trusted.session.organization_id,
          callerId: trusted.session.caller_id,
          spawnerNativeId: parentNativeId,
          ...(receipt.nativeConversationId !== undefined
            ? { nativeConversationId: this.nativeConversationId(context) }
            : {}),
        }),
      )
    ) {
      const error = new ApiError(
        409,
        "OpenAPPA cannot distinguish this compacted subagent from its parent session. No inference or tool action was started. Resume the correct native child session, or start a new conversation without this ambiguous history.",
      );
      error.shouldRetry = false;
      throw error;
    }
    return child?.lineage?.source === "native" &&
      isToolModelCall(context.requestBody)
      ? undefined
      : child;
  }

  stripCarrierMetadata(request: unknown): void {
    const metadata = asRecord(asRecord(request)?.metadata);
    if (!metadata) return;
    stripRecordFields(metadata, ["agent_id", "parent_session_id"]);
    const userId = stringField(metadata.user_id);
    if (!userId?.trimStart().startsWith("{")) return;
    try {
      const parsed = asRecord(JSON.parse(userId));
      if (!parsed) return;
      stripRecordFields(parsed, ["agent_id", "parent_session_id"]);
      metadata.user_id = JSON.stringify(parsed);
    } catch {
      return;
    }
  }
}

/**
 * Identifies Claude Desktop requests. Claude Desktop's Code and Cowork tabs
 * share Claude Code's runtime, tool names (`Bash`, `Agent`, `SendMessage`,
 * `AskUserQuestion`, `WaitForMcpServers`), and session/subagent wire format.
 * Its differences are identity (`anthropic_claude_desktop` agent id header,
 * `claude-desktop` User-Agent, or a `cowork`/`claude-desktop` Anthropic billing
 * entrypoint in the system prompt), gateway setup instructions, and native
 * question rendering/answer matching.
 */
export class AppaClaudeDesktopAdapter extends AppaClaudeCodeAdapter {
  override readonly id = "claude-desktop" as const;
  override readonly trajectoryPrefix = "claude-desktop";
  protected override readonly provenance = {
    header: "claude-desktop-header",
    metadata: "claude-desktop-metadata",
  } as const;
  // Claude Desktop's Code tab omits `option.preview` entirely, and its Cowork
  // tab sanitizes HTML-like substrings inside `option.preview` via DOMPurify
  // and hides the preview pane on narrow widths. Asking the full question
  // without `option.preview` renders the call and policy scope as literal
  // `whitespace-pre-wrap` text across both tabs and keeps single-click choice
  // submission enabled.
  override readonly nativeQuestion = {
    toolName: "AskUserQuestion",
    requiresNativeForm: true,
    maxOptions: 4,
    maxConvertedOptions: 12,
    fromAskUser: claudeDesktopQuestion,
    fromNativeQuestion: claudeOversizedQuestion,
    ordinaryResultFromAskUser: claudeDesktopGroupedAnswer,
    rulingFromResult: (result: NativeQuestionResult, asked: AskUserArguments) =>
      structuredQuestionRuling(result, asked.question),
    formFallback: true,
  };

  override gatewayToolsHint(serverName: string): string {
    return `In Claude Desktop, open Settings → Connectors, select "${serverName}", and complete sign-in if needed. In your conversation, open + → Connectors and enable "${serverName}" if it is off. If it is not listed, connect Claude Desktop again and start a new session. Then send your message again.`;
  }

  override matches(context: AppaMatchContext): boolean {
    return (
      isClaudeDesktopSignal(context) &&
      (context.trustedContext !== undefined ||
        this.extractSessionIdentity(context) !== undefined ||
        isToolFreeDesktopRequest(context.requestBody))
    );
  }

  override extractSessionIdentity(
    context: AppaMatchContext,
  ): AppaSessionIdentity | undefined {
    const headerSession =
      readHeader(context.headers, "x-claude-code-session-id")?.trim() ??
      readHeader(context.headers, "x-claude-desktop-session-id")?.trim() ??
      readHeader(context.headers, "x-claude-desktop-conversation-id")?.trim();
    if (headerSession) {
      return { sessionId: headerSession, provenance: this.provenance.header };
    }
    const conversationId = extractDesktopConversationId(context);
    return conversationId
      ? { sessionId: conversationId, provenance: this.provenance.metadata }
      : undefined;
  }
}

const CLAUDE_DESKTOP_BILLING_ENTRYPOINT_RE =
  /cc_entrypoint=(?:cowork|claude-desktop(?:-3p)?|local[-_]agent|remote[-_](?:cowork(?:_trigger)?|desktop)|claude-coworker(?:-terminal)?)(?=[;\s]|$)/i;

function isClaudeDesktopSignal(context: AppaMatchContext): boolean {
  const userAgent = (
    readHeader(context.headers, "user-agent") ?? ""
  ).toLowerCase();
  return (
    isClaudeDesktopClientAgentId(
      readHeader(context.headers, EXTERNAL_AGENT_ID_HEADER),
    ) ||
    userAgent.includes("claude-desktop") ||
    userAgent.includes("claudedesktop") ||
    hasClaudeDesktopBillingEntrypoint(context.requestBody)
  );
}

/**
 * Claude Desktop's main process and older connection installers send one-shot
 * tool-free Messages requests (gateway probes, session title generation)
 * without a conversation or session identifier. Because they declare no tools
 * and carry no tool calls/results or provider thread state, OpenAPPA never
 * opens a governed session for them; matching them avoids blocking Desktop
 * startup or connection setup when unrecognized clients are blocked.
 */
function isToolFreeDesktopRequest(requestBody: unknown): boolean {
  const body = asRecord(requestBody);
  if (
    !body ||
    !Array.isArray(body.messages) ||
    body.thread !== undefined ||
    body.container !== undefined ||
    declaredToolEntries(requestBody).length > 0
  ) {
    return false;
  }
  for (const message of body.messages) {
    const content = asRecord(message)?.content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      const type = asRecord(part)?.type;
      if (type === "tool_use" || type === "tool_result") {
        return false;
      }
    }
  }
  return true;
}

function hasClaudeDesktopBillingEntrypoint(requestBody: unknown): boolean {
  const system = asRecord(requestBody)?.system;
  const text =
    typeof system === "string"
      ? system
      : Array.isArray(system)
        ? system
            .map((block) => stringField(asRecord(block)?.text) ?? "")
            .join("\n")
        : "";
  return (
    text.toLowerCase().includes("x-anthropic-billing-header") &&
    CLAUDE_DESKTOP_BILLING_ENTRYPOINT_RE.test(text)
  );
}

/**
 * Extracts a client-supplied per-conversation or per-session identifier from
 * a Claude Desktop request body without deriving identity from prompt content.
 * Rejects contradictory conversation metadata claims.
 */
function extractDesktopConversationId(
  context: AppaMatchContext,
): string | undefined {
  const body = asRecord(context.requestBody);
  if (!body) return undefined;
  const metadata = asRecord(body.metadata);
  const userMetadata = claudeUserMetadata(context);
  const candidates = [
    parseClaudeMetadataSessionId(stringField(metadata?.user_id)) ?? undefined,
    stringField(userMetadata?.conversation_id)?.trim(),
    stringField(metadata?.session_id)?.trim(),
    stringField(metadata?.conversation_id)?.trim(),
    stringField(body.conversation_id)?.trim(),
    stringField(body.conversation)?.trim(),
  ].filter((value): value is string => Boolean(value));
  const [first] = candidates;
  if (!first) return undefined;
  if (candidates.some((candidate) => candidate !== first)) {
    throw new ApiError(
      400,
      "OpenAPPA cannot bind contradictory Claude Desktop conversation metadata",
    );
  }
  return first;
}

/**
 * A review whose call each option previews, so the form can ask in one line.
 * AskUserQuestion shows previews for single-select questions only, and the
 * terminal withholds a preview that is too long or has control characters.
 * If any preview would be withheld, the review asks the full question, which
 * carries the call itself.
 */
function showsCallPreview(
  args: AskUserArguments,
): args is AskUserArguments & { callPreview: string; shortQuestion: string } {
  return (
    args.allowMultiple !== true &&
    typeof args.callPreview === "string" &&
    showablePreview(args.callPreview) &&
    args.options.every(
      (option) =>
        option.preview === undefined || showablePreview(option.preview),
    ) &&
    typeof args.shortQuestion === "string"
  );
}

function showablePreview(preview: string): boolean {
  return (
    preview.length <= PREVIEW_MAX_LENGTH && !CONTROL_CHARACTERS.test(preview)
  );
}

/** The longest option preview Claude Code shows instead of withholding it. */
const PREVIEW_MAX_LENGTH = 2000;
/** Control characters other than tab and newline. */
// oxlint-disable-next-line no-control-regex -- the characters are what this matches
const CONTROL_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/;

/** The question text Claude Code shows, and repeats before the answer. */
function shownQuestion(args: AskUserArguments): string {
  return showsCallPreview(args) ? args.shortQuestion : args.question;
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
/**
 * Claude Desktop's Code tab omits `option.preview` from AskUserQuestion cards,
 * and its Cowork tab sanitizes HTML-like substrings inside `option.preview` and
 * hides the preview pane on narrow widths. Combining the inspectable card's
 * title and bounded plain-text preview into `question` shows the call and
 * policy scope verbatim across both tabs.
 */
export function claudeDesktopReviewQuestion(card: AskUserArguments): string {
  const title = card.shortQuestion ?? card.question;
  const preview =
    card.options.find((option) => option.label === "Allow")?.preview ??
    card.callPreview;
  return preview ? `${title}\n\n${preview}` : title;
}
// SPDX-SnippetEnd

function parentSessionId(context: AppaMatchContext): string | undefined {
  const metadata = claudeUserMetadata(context);
  const description = "Claude Code parent session id";
  // A present invalid parent is a broken claim, not permission to fall back.
  if (metadata && "parent_session_id" in metadata) {
    return nativeId(metadata.parent_session_id, description);
  }
  const header = readHeader(context.headers, "x-claude-code-session-id");
  if (header !== undefined) return nativeId(header, description);
  if (metadata && "session_id" in metadata) {
    return nativeId(metadata.session_id, description);
  }
  const userId = asRecord(asRecord(context.requestBody)?.metadata)?.user_id;
  return nativeId(
    typeof userId === "string"
      ? (parseClaudeMetadataSessionId(userId) ?? userId)
      : userId,
    description,
  );
}

function childAgentId(context: AppaMatchContext): string | undefined {
  if (context.trustedContext?.claudeTeammateNativeId)
    return context.trustedContext.claudeTeammateNativeId;
  const description = "Claude Code child agent id";
  // A present invalid child id is a broken claim, not permission to fall back.
  const header = readHeader(context.headers, "x-claude-code-agent-id");
  if (header !== undefined) return nativeId(header, description);
  const metadata = asRecord(asRecord(context.requestBody)?.metadata);
  const fromMetadata = stringField(metadata?.agent_id);
  if (fromMetadata) return nativeId(fromMetadata, description);
  const userId = stringField(metadata?.user_id);
  if (userId?.trimStart().startsWith("{")) {
    let user: Record<string, unknown> | undefined;
    try {
      user = asRecord(JSON.parse(userId));
    } catch {
      // Ignore JSON parse errors
    }
    if (user) {
      const fromUser = stringField(user.agent_id);
      if (fromUser) return nativeId(fromUser, description);
      const parent = stringField(user.parent_session_id);
      const session = stringField(user.session_id);
      if (parent && session && parent !== session) {
        return nativeId(session, description);
      }
    }
  }
  return undefined;
}

function claudeUserMetadata(
  context: AppaMatchContext,
): Record<string, unknown> | undefined {
  const raw = stringField(
    asRecord(asRecord(context.requestBody)?.metadata)?.user_id,
  );
  if (!raw?.trimStart().startsWith("{")) return undefined;
  try {
    return asRecord(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

function childLaunchIdentifier(
  content: unknown,
): { status: string; label: "agentId" | "taskId"; value: string } | undefined {
  const text = launchText(content);
  const record =
    asRecord(content) ?? (text ? asRecord(parseJson(text)) : undefined);
  const launch =
    typeof record?.status === "string"
      ? LAUNCH_RECORDS[record.status]
      : undefined;
  if (record && launch) {
    const identifier = launchIdentifierFromRecord(record, launch.fields);
    return identifier && { status: launch.status, ...identifier };
  }
  if (!text) return undefined;
  const match =
    /^(agentId|agent_id|taskId|task_id):[ \t]*([^\s()]+)(?:[ \t]+\([^\r\n]*\))?[ \t]*$/im.exec(
      text,
    );
  if (!match?.[1] || !match[2]) return undefined;
  const identifier = launchIdentifier(match[1], match[2]);
  if (!identifier) return undefined;
  // A subagent without a handback ran, so its status counts only as the whole
  // result: a block after it may be the subagent's.
  const status = text.startsWith(ASYNC_LAUNCH_STATUS)
    ? ASYNC_LAUNCH_STATUS
    : text.startsWith(NO_HANDBACK_STATUS) && launchText(content, "none")
      ? NO_HANDBACK_STATUS
      : identifier.label === "agentId"
        ? handbackDeliveredStatus(text, identifier.value)
        : undefined;
  return status ? { status, ...identifier } : undefined;
}

function handbackDeliveredStatus(
  text: string,
  childId: string,
): string | undefined {
  const expected = `This agent's report was delivered to you as a message from "${childId}" (its SubagentHandback call). Read it there; it is not repeated here.`;
  return text.startsWith(expected) ? expected : undefined;
}

/**
 * Keeps only the status line and the validated ids of a teammate or cloud
 * agent acknowledgement, so no other text crosses as a launch.
 */
function launchAcknowledgement(content: unknown): string | undefined {
  const text = launchText(content);
  const acknowledgement = LAUNCH_ACKNOWLEDGEMENTS.find(({ status }) =>
    text?.startsWith(status),
  );
  if (!text || !acknowledgement) return undefined;
  const lines: string[] = [acknowledgement.status];
  for (const label of acknowledgement.labels) {
    const value = new RegExp(`^${label}:[ \\t]*(\\S+)[ \\t]*$`, "m").exec(
      text,
    )?.[1];
    if (!value || !isChildId(value)) return undefined;
    lines.push(`${label}: ${value}`);
  }
  return lines.join("\n");
}

function relayRecipient(to: string): AppaRelayRecipient {
  if (PARENT_NAMES.has(to)) return { kind: "lead" };
  if (to === "*") return { kind: "broadcast" };
  if (SESSION_ADDRESS.test(to)) return { kind: "session", id: to };
  return { kind: "teammate", name: to };
}

function argumentRecord(args: unknown): Record<string, unknown> | undefined {
  const raw = stringField(args);
  return asRecord(args) ?? (raw ? asRecord(parseJson(raw)) : undefined);
}

/** A spawn result's launch text, with the content it was read from. */
type SpawnResultText = {
  text: string;
  content: unknown;
  callId: string;
  teammate: string;
};

/**
 * The text of every successful result of a model's teammate spawn in a
 * Messages request, in order, with the call it answers and the teammate name
 * that call gave. Any other tool can return text that reads like a launch
 * receipt, so only the one result of such a call counts.
 */
function spawnResultTexts(requestBody: unknown): SpawnResultText[] {
  const results: SpawnResultText[] = [];
  const spawns = new Map<string, string>();
  const messages = asRecord(requestBody)?.messages;
  for (const message of Array.isArray(messages) ? messages : []) {
    const record = asRecord(message);
    const content = record?.content;
    for (const block of Array.isArray(content) ? content : []) {
      const part = asRecord(block);
      if (part?.type === "tool_use" && record?.role === "assistant") {
        const id = stringField(part.id);
        const name = stringField(part.name);
        const teammate = stringField(asRecord(part.input)?.name);
        if (
          id &&
          name &&
          teammate &&
          CHILD_SPAWN_TOOLS.has(localToolName(name))
        )
          spawns.set(id, teammate);
        continue;
      }
      if (part?.type !== "tool_result") continue;
      const callId = stringField(part.tool_use_id);
      const teammate = callId ? spawns.get(callId) : undefined;
      if (!callId || teammate === undefined) continue;
      spawns.delete(callId);
      if (part.is_error === true) continue;
      const text = launchText(part.content);
      if (text) results.push({ text, content: part.content, callId, teammate });
    }
  }
  return results;
}

/**
 * The skill a forked-skill subagent runs. Claude Code opens such a subagent's
 * history with the skill's body, headed by the folder it was loaded from,
 * after only its context reminders. The folder's name is the skill's; a
 * plugin's skill is listed to the subagent under its plugin's name too
 * (`plugin:skill`), which is the name its `Skill` calls give.
 */
function forkedSkillName(requestBody: unknown): string | undefined {
  const messages = asRecord(requestBody)?.messages;
  if (!Array.isArray(messages)) return undefined;
  const first = asRecord(messages[0]);
  if (first?.role !== "user") return undefined;
  const opening = messageTexts(first.content).find(
    (text) => !text.trimStart().startsWith(SYSTEM_REMINDER_OPEN),
  );
  if (!opening?.startsWith(SKILL_LAUNCH_HEADER)) return undefined;
  const lineEnd = opening.indexOf("\n");
  const folder = opening
    .slice(SKILL_LAUNCH_HEADER.length, lineEnd === -1 ? undefined : lineEnd)
    .trim()
    .replace(/[\\/]+$/u, "");
  const segments = folder.split(/[\\/]/u);
  const name = segments.at(-1) ?? "";
  if (name.length === 0 || name.length > MAX_CHILD_ID_LENGTH) return undefined;
  const listed = listedSkills(messages).filter(
    (skill) => skill === name || skill.endsWith(`:${name}`),
  );
  if (listed.length <= 1) return listed[0] ?? name;
  // Several skills share the folder's name: the one whose plugin's folder
  // holds it, or the unprefixed one of a `.claude/skills` folder.
  const inPlugin = listed.filter(
    (skill) =>
      skill !== name &&
      segments.includes(skill.slice(0, skill.length - name.length - 1)),
  );
  if (inPlugin.length === 1) return inPlugin[0];
  if (listed.includes(name) && segments.at(-2) === "skills") {
    const home = segments.at(-3);
    if (home === ".claude") return name;
  }
  const error = new ApiError(
    409,
    `Guardrails cannot tell which skill this subagent runs: ${listed.join(", ")} all load from a folder named "${name}". Rename one of them.`,
  );
  error.shouldRetry = false;
  throw error;
}

/** The text parts of a message's content, in order. */
function messageTexts(content: unknown): string[] {
  if (typeof content === "string") return [content];
  if (!Array.isArray(content)) return [];
  return content.flatMap((part) => {
    const record = asRecord(part);
    return record?.type === "text" && typeof record.text === "string"
      ? [record.text]
      : [];
  });
}

/**
 * The skill names Claude Code lists to the agent. It lists them in a system
 * message after the opening one; a user reminder is read as well.
 */
function listedSkills(messages: readonly unknown[]): string[] {
  for (const message of messages) {
    const record = asRecord(message);
    if (record?.role !== "system" && record?.role !== "user") continue;
    for (const text of messageTexts(record.content)) {
      const at = text.indexOf(SKILL_LISTING_HEADER);
      if (at === -1) continue;
      const names: string[] = [];
      for (const line of text
        .slice(at + SKILL_LISTING_HEADER.length)
        .split("\n")) {
        const match = /^- ([^\s:][^\s]*?): /u.exec(line);
        if (match) names.push(match[1]);
        else if (names.length > 0 && line.trim().length > 0) break;
      }
      return names;
    }
  }
  return [];
}

/** A conversation that declares no tools: an agent's own turns always do. */
function isToolModelCall(requestBody: unknown): boolean {
  const body = asRecord(requestBody);
  const messages = body?.messages;
  const tools = body?.tools;
  return (
    Array.isArray(messages) &&
    messages.length > 0 &&
    !(Array.isArray(tools) && tools.length > 0)
  );
}

/**
 * The text a launch reads as: the whole result, or its first text block when
 * every later block is text that Claude Code adds after a launch line. Those
 * later blocks never cross. A foreground child's completion is its own blocks
 * followed by Claude Code's trailer naming the agent and its usage, so a
 * result carrying that trailer is no launch, whatever its first block says.
 */
function launchText(
  content: unknown,
  trailing: "metadata" | "none" = "metadata",
): string | undefined {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content) || content.length === 0) return undefined;
  if (trailing === "none" && content.length > 1) return undefined;
  const texts = content.map((block) => {
    const part = asRecord(block);
    return part?.type === "text" ? stringField(part.text) : undefined;
  });
  if (texts.slice(1).some((text) => text === undefined || isAgentTrailer(text)))
    return undefined;
  return texts[0]?.trim();
}

function isAgentTrailer(text: string): boolean {
  return text.includes("<usage>") || /^\s*agent_?id:/im.test(text);
}

function launchIdentifierFromRecord(
  record: Record<string, unknown>,
  fields: readonly string[],
): { label: "agentId" | "taskId"; value: string } | undefined {
  for (const field of fields) {
    const value = stringField(record[field]);
    if (value) return launchIdentifier(field, value);
  }
  return undefined;
}

function launchIdentifier(
  field: string,
  value: string,
): { label: "agentId" | "taskId"; value: string } | undefined {
  if (!isChildId(value)) return undefined;
  return {
    label: field.toLowerCase().startsWith("task") ? "taskId" : "agentId",
    value,
  };
}

/** A teammate id names its team after an `@`. */
function isChildId(value: string): boolean {
  return (
    value.length <= MAX_CHILD_ID_LENGTH &&
    /^[A-Za-z0-9][A-Za-z0-9._:@-]*$/.test(value)
  );
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function collectWorkflowAgentIds(value: unknown): string[] {
  const agents: string[] = [];
  const isIdChar = (c: string) => c.length > 0 && /[A-Za-z0-9_-]/.test(c);
  const isNameChar = (c: string) => isIdChar(c) || c === ".";
  const visit = (current: unknown): void => {
    if (typeof current === "string") {
      const prefix = "subagents/workflows/wf_";
      let from = 0;
      while (from < current.length) {
        const at = current.indexOf(prefix, from);
        if (at === -1) break;
        const prev = at === 0 ? "" : current.charAt(at - 1);
        if (!isNameChar(prev)) {
          const rest = current.slice(at + prefix.length);
          let runLen = 0;
          while (runLen < rest.length && isIdChar(rest.charAt(runLen))) {
            runLen++;
          }
          const afterRun = rest.slice(runLen);
          if (runLen > 0 && afterRun.startsWith("/agent-")) {
            const file = afterRun.slice("/agent-".length);
            let idLen = 0;
            while (idLen < file.length && isIdChar(file.charAt(idLen))) {
              idLen++;
            }
            const id = file.slice(0, idLen);
            const tail = file.slice(idLen);
            if (
              id.length > 0 &&
              tail.startsWith(".jsonl") &&
              !isNameChar(tail.charAt(".jsonl".length))
            ) {
              agents.push(id);
            }
          }
        }
        from = at + prefix.length;
      }
      return;
    }
    if (Array.isArray(current)) {
      for (const item of current) visit(item);
      return;
    }
    const record = asRecord(current);
    if (record) {
      for (const field of Object.values(record)) visit(field);
    }
  };
  visit(value);
  return agents;
}

const MAX_STRUCTURED_PLACEHOLDER_DEPTH = 16;
const MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES = 32;
const MAX_STRUCTURED_PLACEHOLDER_NODES = 256;
const MAX_STRUCTURED_PLACEHOLDER_VALIDATION_STEPS = 1024;
const MAX_STRUCTURED_PLACEHOLDER_REF_LENGTH = 1024;

type PlaceholderSynthesisBudget = {
  remainingNodes: number;
  remainingValidationSteps: number;
  validationExhausted: boolean;
};

function createPlaceholderSynthesisBudget(): PlaceholderSynthesisBudget {
  return {
    remainingNodes: MAX_STRUCTURED_PLACEHOLDER_NODES,
    remainingValidationSteps: MAX_STRUCTURED_PLACEHOLDER_VALIDATION_STEPS,
    validationExhausted: false,
  };
}

function consumeValidationStep(budget: PlaceholderSynthesisBudget): boolean {
  if (budget.validationExhausted) return false;
  if (budget.remainingValidationSteps <= 0) {
    budget.validationExhausted = true;
    return false;
  }
  budget.remainingValidationSteps -= 1;
  return true;
}

function cloneBoundedJsonValue(
  value: unknown,
  budget: PlaceholderSynthesisBudget,
  depth = 0,
): { ok: true; value: unknown } | { ok: false } {
  if (depth > MAX_STRUCTURED_PLACEHOLDER_DEPTH + 4) return { ok: false };
  if (!consumeValidationStep(budget)) return { ok: false };
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return { ok: true, value };
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const elem of value) {
      const cloned = cloneBoundedJsonValue(elem, budget, depth + 1);
      if (!cloned.ok) return { ok: false };
      out.push(cloned.value);
    }
    return { ok: true, value: out };
  }
  const record = asRecord(value);
  if (record) {
    const out: Record<string, unknown> = {};
    for (const key in record) {
      if (!Object.hasOwn(record, key)) continue;
      const cloned = cloneBoundedJsonValue(record[key], budget, depth + 1);
      if (!cloned.ok) return { ok: false };
      out[key] = cloned.value;
    }
    return { ok: true, value: out };
  }
  return { ok: false };
}

function readNonNegativeIntBound(
  raw: unknown,
  mode: "min" | "max",
): number | undefined {
  if (raw === undefined) {
    return mode === "min" ? 0 : Number.POSITIVE_INFINITY;
  }
  if (
    typeof raw !== "number" ||
    !Number.isFinite(raw) ||
    raw < 0 ||
    raw > Number.MAX_SAFE_INTEGER
  ) {
    return undefined;
  }
  return mode === "min" ? Math.ceil(raw) : Math.floor(raw);
}

function declaredStructuredOutputSchema(
  requestBody: unknown,
): Record<string, unknown> | undefined {
  for (const entry of declaredToolEntries(requestBody)) {
    if (
      !entry.name ||
      entry.namespace !== undefined ||
      localToolName(entry.name) !== STRUCTURED_OUTPUT_TOOL
    ) {
      continue;
    }
    const schema = declaredInputSchema(entry.tool);
    if (schema) return schema;
  }
  return undefined;
}

type JsonSchemaDialect =
  | "draft-04"
  | "draft-06"
  | "draft-07"
  | "2019-09"
  | "2020-12";

type SeenSchemaRefs = ReadonlyMap<Record<string, unknown>, ReadonlySet<string>>;

type SchemaResourceScope = {
  readonly rootSchema: Record<string, unknown>;
  readonly dialect: JsonSchemaDialect;
};

type SchemaScopeResolution =
  | {
      readonly kind: "ok";
      readonly scope: SchemaResourceScope;
      readonly ignoresRefSiblingsHere: boolean;
    }
  | { readonly kind: "indeterminate" };

function parseJsonSchemaDialect(raw: unknown): JsonSchemaDialect | undefined {
  if (
    typeof raw !== "string" ||
    raw.length === 0 ||
    raw.length > MAX_STRUCTURED_PLACEHOLDER_REF_LENGTH ||
    /\s/u.test(raw)
  ) {
    return undefined;
  }
  const withoutFragment = raw.endsWith("#") ? raw.slice(0, -1) : raw;
  if (withoutFragment.includes("#")) return undefined;
  const normalized = withoutFragment.startsWith("http://")
    ? `https://${withoutFragment.slice("http://".length)}`
    : withoutFragment;
  switch (normalized) {
    case "https://json-schema.org/draft/2020-12/schema":
      return "2020-12";
    case "https://json-schema.org/draft/2019-09/schema":
      return "2019-09";
    case "https://json-schema.org/draft-07/schema":
      return "draft-07";
    case "https://json-schema.org/draft-06/schema":
      return "draft-06";
    case "https://json-schema.org/draft-04/schema":
      return "draft-04";
    default:
      return undefined;
  }
}

function dialectIgnoresRefSiblings(dialect: JsonSchemaDialect): boolean {
  return (
    dialect === "draft-04" || dialect === "draft-06" || dialect === "draft-07"
  );
}

function hasSeenSchemaRef(
  seenRefs: SeenSchemaRefs,
  resourceRoot: Record<string, unknown>,
  ref: string,
): boolean {
  return seenRefs.get(resourceRoot)?.has(ref) === true;
}

function addSeenSchemaRef(
  seenRefs: SeenSchemaRefs,
  resourceRoot: Record<string, unknown>,
  ref: string,
): SeenSchemaRefs {
  const next = new Map(seenRefs);
  const forResource = new Set(seenRefs.get(resourceRoot));
  forResource.add(ref);
  next.set(resourceRoot, forResource);
  return next;
}

function resolveSchemaScope(params: {
  schema: Record<string, unknown>;
  enclosingScope: SchemaResourceScope;
  isDocumentRoot: boolean;
}): SchemaScopeResolution {
  const { schema, enclosingScope, isDocumentRoot } = params;
  const hasRef = "$ref" in schema && schema.$ref !== undefined;
  const hasDollarId = "$id" in schema && schema.$id !== undefined;
  const hasLegacyId = "id" in schema && schema.id !== undefined;
  const hasDollarSchema = "$schema" in schema && schema.$schema !== undefined;

  if (
    !isDocumentRoot &&
    dialectIgnoresRefSiblings(enclosingScope.dialect) &&
    hasRef
  ) {
    if (hasDollarId || hasLegacyId || hasDollarSchema) {
      return { kind: "indeterminate" };
    }
    return {
      kind: "ok",
      scope: enclosingScope,
      ignoresRefSiblingsHere: true,
    };
  }

  let dialect = enclosingScope.dialect;
  if (hasDollarSchema) {
    const parsed = parseJsonSchemaDialect(schema.$schema);
    if (!parsed) return { kind: "indeterminate" };
    if (!isDocumentRoot && !hasDollarId && parsed !== enclosingScope.dialect) {
      return { kind: "indeterminate" };
    }
    dialect = parsed;
  }

  if (dialectIgnoresRefSiblings(dialect) && hasRef) {
    if (hasDollarId || hasLegacyId) {
      return { kind: "indeterminate" };
    }
    return {
      kind: "ok",
      scope: { rootSchema: enclosingScope.rootSchema, dialect },
      ignoresRefSiblingsHere: true,
    };
  }

  if (!hasDollarId) {
    return {
      kind: "ok",
      scope: { rootSchema: enclosingScope.rootSchema, dialect },
      ignoresRefSiblingsHere: false,
    };
  }
  if (dialect === "draft-04" || hasRef) {
    return { kind: "indeterminate" };
  }
  if (
    typeof schema.$id !== "string" ||
    schema.$id.length === 0 ||
    schema.$id.length > MAX_STRUCTURED_PLACEHOLDER_REF_LENGTH ||
    schema.$id.includes("#") ||
    /\s/u.test(schema.$id)
  ) {
    return { kind: "indeterminate" };
  }
  return {
    kind: "ok",
    scope: { rootSchema: schema, dialect },
    ignoresRefSiblingsHere: false,
  };
}

function synthesizeDeferredStructuredOutput(
  rootSchema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  const budget = createPlaceholderSynthesisBudget();
  const emptyRefs: SeenSchemaRefs = new Map();
  const initialScope: SchemaResourceScope = {
    rootSchema,
    dialect: "2020-12",
  };
  const value = synthesizeSchemaValue(
    rootSchema,
    initialScope,
    0,
    emptyRefs,
    budget,
    true,
  );
  if (budget.validationExhausted) return undefined;
  const record = asRecord(value);
  if (!record) return undefined;
  return matchesStructuredOutputSchema(
    record,
    rootSchema,
    initialScope,
    0,
    emptyRefs,
    budget,
    true,
  ) && !budget.validationExhausted
    ? record
    : undefined;
}

function resolveLocalSchemaRef(
  ref: string,
  rootSchema: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (ref.length > MAX_STRUCTURED_PLACEHOLDER_REF_LENGTH) return undefined;
  if (ref === "#") return rootSchema;
  if (!ref.startsWith("#/")) return undefined;
  const rawParts = ref.slice(2).split("/");
  if (rawParts.length > MAX_STRUCTURED_PLACEHOLDER_DEPTH + 4) {
    return undefined;
  }
  let current: unknown = rootSchema;
  for (let index = 0; index < rawParts.length; index++) {
    const rawPart = rawParts[index];
    if (rawPart === undefined) return undefined;
    const part = rawPart.replaceAll("~1", "/").replaceAll("~0", "~");
    current = asRecord(current)?.[part];
    if (current === undefined) return undefined;
    if (index < rawParts.length - 1) {
      const intermediate = asRecord(current);
      if (
        intermediate &&
        (("$id" in intermediate && intermediate.$id !== undefined) ||
          typeof intermediate.id === "string")
      ) {
        return undefined;
      }
    }
  }
  return asRecord(current);
}

function expandCombinatorBranchVariants(params: {
  outerSchema: Record<string, unknown>;
  branchRecord: Record<string, unknown>;
  scope: SchemaResourceScope;
  seenRefs: SeenSchemaRefs;
}): Array<{
  readonly variant: Record<string, unknown>;
  readonly variantSeenRefs: SeenSchemaRefs;
}> {
  const { outerSchema, branchRecord, scope, seenRefs } = params;
  let effectiveBranch = branchRecord;
  let effectiveSeenRefs = seenRefs;
  if (
    dialectIgnoresRefSiblings(scope.dialect) &&
    "$ref" in branchRecord &&
    branchRecord.$ref !== undefined
  ) {
    if (
      typeof branchRecord.$ref === "string" &&
      !("$id" in branchRecord && branchRecord.$id !== undefined) &&
      !("id" in branchRecord && branchRecord.id !== undefined) &&
      !("$schema" in branchRecord && branchRecord.$schema !== undefined) &&
      !hasSeenSchemaRef(seenRefs, scope.rootSchema, branchRecord.$ref)
    ) {
      const resolved = resolveLocalSchemaRef(
        branchRecord.$ref,
        scope.rootSchema,
      );
      if (
        resolved &&
        !("$id" in resolved && resolved.$id !== undefined) &&
        !("id" in resolved && resolved.id !== undefined)
      ) {
        effectiveBranch = resolved;
        effectiveSeenRefs = addSeenSchemaRef(
          seenRefs,
          scope.rootSchema,
          branchRecord.$ref,
        );
      }
    }
  }
  const mergedBranch = mergeOuterConstraintsIntoBranch(
    outerSchema,
    effectiveBranch,
    scope.dialect,
  );
  const baseVariants: Array<{
    readonly variant: Record<string, unknown>;
    readonly variantSeenRefs: SeenSchemaRefs;
  }> = mergedBranch
    ? [
        { variant: mergedBranch, variantSeenRefs: effectiveSeenRefs },
        { variant: branchRecord, variantSeenRefs: seenRefs },
      ]
    : [{ variant: branchRecord, variantSeenRefs: seenRefs }];

  const expanded: Array<{
    readonly variant: Record<string, unknown>;
    readonly variantSeenRefs: SeenSchemaRefs;
  }> = [];
  for (const entry of baseVariants) {
    expanded.push(entry);
    const { variant, variantSeenRefs } = entry;
    if (
      !(
        "$ref" in variant &&
        variant.$ref !== undefined &&
        dialectIgnoresRefSiblings(scope.dialect)
      ) &&
      Array.isArray(variant.type) &&
      variant.type.length > 1 &&
      variant.type.length <= MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    ) {
      const validTypes = variant.type.filter(
        (item): item is string =>
          typeof item === "string" && KNOWN_JSON_SCHEMA_TYPES.has(item),
      );
      if (validTypes.length === variant.type.length) {
        const orderedTypes = [
          ...validTypes.filter((item) => item !== "null"),
          ...validTypes.filter((item) => item === "null"),
        ];
        for (const singleType of orderedTypes) {
          expanded.push({
            variant: { ...variant, type: singleType },
            variantSeenRefs,
          });
        }
      }
    }
  }
  return expanded;
}

function synthesizeSchemaValue(
  schema: Record<string, unknown>,
  enclosingScope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
  isDocumentRoot = false,
): unknown {
  if (depth > MAX_STRUCTURED_PLACEHOLDER_DEPTH) return undefined;
  if (budget.validationExhausted || budget.remainingNodes <= 0) {
    return undefined;
  }
  budget.remainingNodes -= 1;
  const resolution = resolveSchemaScope({
    schema,
    enclosingScope,
    isDocumentRoot,
  });
  if (resolution.kind === "indeterminate") return undefined;
  const { scope } = resolution;
  if ("$ref" in schema && schema.$ref !== undefined) {
    if (typeof schema.$ref !== "string") return undefined;
    if (hasSeenSchemaRef(seenRefs, scope.rootSchema, schema.$ref)) {
      return undefined;
    }
    const target = resolveLocalSchemaRef(schema.$ref, scope.rootSchema);
    if (!target) return undefined;
    const nextRefs = addSeenSchemaRef(seenRefs, scope.rootSchema, schema.$ref);
    if (resolution.ignoresRefSiblingsHere) {
      return synthesizeSchemaValue(target, scope, depth + 1, nextRefs, budget);
    }
    const {
      $ref: _ignoredRef,
      $schema: _ignoredSchema,
      $id: _ignoredId,
      $defs: _ignoredDefs,
      definitions: _ignoredDefinitions,
      ...siblings
    } = schema;
    const hasSiblings = Object.keys(siblings).length > 0;
    if (hasSiblings && "$id" in target && target.$id !== undefined) {
      return undefined;
    }
    const effectiveTarget = hasSiblings ? { ...target, ...siblings } : target;
    const candidate = synthesizeSchemaValue(
      effectiveTarget,
      scope,
      depth + 1,
      nextRefs,
      budget,
    );
    if (budget.validationExhausted || candidate === undefined) return undefined;
    if (
      hasSiblings &&
      !matchesStructuredOutputSchema(
        candidate,
        schema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      return undefined;
    }
    return budget.validationExhausted ? undefined : candidate;
  }
  if ("not" in schema) return undefined;
  if ("const" in schema) {
    if (scope.dialect === "draft-04") return undefined;
    if (
      !matchesStructuredOutputSchema(
        schema.const,
        schema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      return undefined;
    }
    const cloned = cloneBoundedJsonValue(schema.const, budget);
    return cloned.ok ? cloned.value : undefined;
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    if (schema.enum.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES) {
      return undefined;
    }
    for (const member of schema.enum) {
      if (budget.validationExhausted) return undefined;
      if (
        matchesStructuredOutputSchema(
          member,
          schema,
          scope,
          depth + 1,
          seenRefs,
          budget,
        )
      ) {
        const cloned = cloneBoundedJsonValue(member, budget);
        return cloned.ok ? cloned.value : undefined;
      }
    }
    return undefined;
  }
  if ("default" in schema && schema.default !== undefined) {
    if (
      matchesStructuredOutputSchema(
        schema.default,
        schema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      const cloned = cloneBoundedJsonValue(schema.default, budget);
      return cloned.ok ? cloned.value : undefined;
    }
    if (budget.validationExhausted) return undefined;
  }
  if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
    if (schema.allOf.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES) {
      return undefined;
    }
    const merged = mergeAllOfObjectSchemas(schema, scope, seenRefs);
    if (!merged) return undefined;
    const candidate = synthesizeSchemaValue(
      merged,
      scope,
      depth + 1,
      seenRefs,
      budget,
    );
    if (budget.validationExhausted || candidate === undefined) return undefined;
    return matchesStructuredOutputSchema(
      candidate,
      schema,
      scope,
      depth + 1,
      seenRefs,
      budget,
    ) && !budget.validationExhausted
      ? candidate
      : undefined;
  }
  for (const combinator of [schema.oneOf, schema.anyOf]) {
    if (!Array.isArray(combinator) || combinator.length === 0) continue;
    if (combinator.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES) {
      return undefined;
    }
    for (const branch of combinator) {
      if (budget.validationExhausted || budget.remainingNodes <= 0) {
        return undefined;
      }
      const branchRecord = asRecord(branch);
      if (!branchRecord) continue;
      const variants = expandCombinatorBranchVariants({
        outerSchema: schema,
        branchRecord,
        scope,
        seenRefs,
      });
      for (const { variant, variantSeenRefs } of variants) {
        if (budget.validationExhausted || budget.remainingNodes <= 0) {
          return undefined;
        }
        const candidate = synthesizeSchemaValue(
          variant,
          scope,
          depth + 1,
          variantSeenRefs,
          budget,
        );
        if (budget.validationExhausted) return undefined;
        if (
          candidate !== undefined &&
          matchesStructuredOutputSchema(
            candidate,
            schema,
            scope,
            depth + 1,
            seenRefs,
            budget,
          )
        ) {
          return candidate;
        }
        if (budget.validationExhausted) return undefined;
      }
    }
    return undefined;
  }

  const types = Array.isArray(schema.type)
    ? schema.type.filter(
        (item): item is string =>
          typeof item === "string" && KNOWN_JSON_SCHEMA_TYPES.has(item),
      )
    : typeof schema.type === "string" &&
        KNOWN_JSON_SCHEMA_TYPES.has(schema.type)
      ? [schema.type]
      : [];
  if (
    schema.type !== undefined &&
    (types.length === 0 ||
      (Array.isArray(schema.type) && types.length !== schema.type.length))
  ) {
    return undefined;
  }
  const candidateTypes =
    types.length > 0
      ? depth === 0
        ? types.filter((item) => item === "object")
        : [
            ...types.filter((item) => item !== "null"),
            ...types.filter((item) => item === "null"),
          ]
      : [
          schema.properties !== undefined ||
          schema.required !== undefined ||
          schema.additionalProperties !== undefined
            ? "object"
            : schema.items !== undefined || schema.prefixItems !== undefined
              ? "array"
              : depth === 0
                ? "object"
                : "string",
        ];

  for (const candidateType of candidateTypes) {
    if (budget.validationExhausted) return undefined;
    let synthesized: unknown;
    switch (candidateType) {
      case "object":
        synthesized = synthesizeObjectValue(
          schema,
          scope,
          depth,
          seenRefs,
          budget,
        );
        break;
      case "array":
        synthesized = synthesizeArrayValue(
          schema,
          scope,
          depth,
          seenRefs,
          budget,
        );
        break;
      case "integer":
        synthesized = synthesizeNumberValue(schema, true, scope.dialect);
        break;
      case "number":
        synthesized = synthesizeNumberValue(schema, false, scope.dialect);
        break;
      case "string":
        synthesized = synthesizeStringValue(schema);
        break;
      case "boolean":
        synthesized = false;
        break;
      case "null":
        synthesized = null;
        break;
      default:
        synthesized = undefined;
        break;
    }
    if (synthesized !== undefined) {
      return synthesized;
    }
  }
  return undefined;
}

function mergeAllOfObjectSchemas(
  schema: Record<string, unknown>,
  scope: SchemaResourceScope,
  seenRefs: SeenSchemaRefs,
): Record<string, unknown> | undefined {
  const properties: Record<string, unknown> = {
    ...(asRecord(schema.properties) ?? {}),
  };
  const required = new Set<string>(
    Array.isArray(schema.required)
      ? schema.required.filter(
          (item): item is string => typeof item === "string",
        )
      : [],
  );
  let additionalProperties: unknown = schema.additionalProperties;
  for (const item of Array.isArray(schema.allOf) ? schema.allOf : []) {
    let branch = asRecord(item);
    if (!branch) return undefined;
    if ("$id" in branch && branch.$id !== undefined) return undefined;
    if ("id" in branch && branch.id !== undefined) return undefined;
    if ("$schema" in branch && branch.$schema !== undefined) return undefined;
    if ("$ref" in branch && branch.$ref !== undefined) {
      if (typeof branch.$ref !== "string") return undefined;
      if (hasSeenSchemaRef(seenRefs, scope.rootSchema, branch.$ref)) {
        return undefined;
      }
      const resolved = resolveLocalSchemaRef(branch.$ref, scope.rootSchema);
      if (!resolved) return undefined;
      if ("$id" in resolved && resolved.$id !== undefined) return undefined;
      if ("id" in resolved && resolved.id !== undefined) return undefined;
      if (dialectIgnoresRefSiblings(scope.dialect)) {
        branch = resolved;
      } else {
        const { $ref: _ignoredRef, ...branchSiblings } = branch;
        branch =
          Object.keys(branchSiblings).length > 0
            ? {
                ...resolved,
                ...branchSiblings,
                properties: {
                  ...(asRecord(resolved.properties) ?? {}),
                  ...(asRecord(branchSiblings.properties) ?? {}),
                },
                required: [
                  ...(Array.isArray(resolved.required)
                    ? resolved.required
                    : []),
                  ...(Array.isArray(branchSiblings.required)
                    ? branchSiblings.required
                    : []),
                ],
              }
            : resolved;
      }
    }
    if (
      branch.type !== undefined &&
      branch.type !== "object" &&
      !(Array.isArray(branch.type) && branch.type.includes("object"))
    ) {
      return undefined;
    }
    Object.assign(properties, asRecord(branch.properties) ?? {});
    for (const key of Array.isArray(branch.required) ? branch.required : []) {
      if (typeof key === "string") required.add(key);
    }
    if (branch.additionalProperties === false) {
      additionalProperties = false;
    } else if (
      additionalProperties === undefined &&
      branch.additionalProperties !== undefined
    ) {
      additionalProperties = branch.additionalProperties;
    }
  }
  const {
    allOf: _allOf,
    $id: _ignoredId,
    $schema: _ignoredSchema,
    ...rest
  } = schema;
  return {
    ...rest,
    type: "object",
    properties,
    required: [...required],
    ...(additionalProperties !== undefined ? { additionalProperties } : {}),
  };
}

function synthesizeObjectValue(
  schema: Record<string, unknown>,
  scope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
): Record<string, unknown> | undefined {
  if (
    scope.dialect === "draft-04" &&
    Array.isArray(schema.required) &&
    schema.required.length === 0
  ) {
    return undefined;
  }
  const properties = asRecord(schema.properties);
  const required = [
    ...new Set(
      Array.isArray(schema.required)
        ? schema.required.filter(
            (key): key is string => typeof key === "string",
          )
        : [],
    ),
  ];
  const minProperties = readNonNegativeIntBound(schema.minProperties, "min");
  const maxProperties = readNonNegativeIntBound(schema.maxProperties, "max");
  if (
    minProperties === undefined ||
    maxProperties === undefined ||
    minProperties > maxProperties ||
    minProperties > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES ||
    required.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES ||
    required.length > maxProperties
  ) {
    return undefined;
  }

  const result: Record<string, unknown> = {};
  let propertyCount = 0;
  for (const key of required) {
    const propSchema = asRecord(properties?.[key]);
    if (!propSchema) {
      if (schema.additionalProperties === false) return undefined;
      const additionalSchema = asRecord(schema.additionalProperties);
      const value = additionalSchema
        ? synthesizeSchemaValue(
            additionalSchema,
            scope,
            depth + 1,
            seenRefs,
            budget,
          )
        : DEFERRED_CHILD_REPLY;
      if (value === undefined) return undefined;
      result[key] = value;
      propertyCount += 1;
      continue;
    }
    const value = synthesizeSchemaValue(
      propSchema,
      scope,
      depth + 1,
      seenRefs,
      budget,
    );
    if (value === undefined) return undefined;
    result[key] = value;
    propertyCount += 1;
  }

  if (properties && propertyCount < minProperties) {
    for (const key in properties) {
      if (!Object.hasOwn(properties, key)) continue;
      if (propertyCount >= minProperties) break;
      if (!consumeValidationStep(budget)) return undefined;
      if (Object.hasOwn(result, key)) continue;
      const propSchema = asRecord(properties[key]);
      if (!propSchema) continue;
      const value = synthesizeSchemaValue(
        propSchema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      );
      if (budget.validationExhausted) return undefined;
      if (value === undefined) continue;
      result[key] = value;
      propertyCount += 1;
    }
  }

  let extraIndex = 0;
  while (
    propertyCount < minProperties &&
    schema.additionalProperties !== false
  ) {
    const key = `deferred_${extraIndex++}`;
    if (Object.hasOwn(result, key)) continue;
    const additionalSchema = asRecord(schema.additionalProperties);
    const value = additionalSchema
      ? synthesizeSchemaValue(
          additionalSchema,
          scope,
          depth + 1,
          seenRefs,
          budget,
        )
      : DEFERRED_CHILD_REPLY;
    if (value === undefined) return undefined;
    result[key] = value;
    propertyCount += 1;
  }

  if (propertyCount < minProperties) return undefined;

  if (
    depth === 0 &&
    propertyCount === 0 &&
    (!properties || Object.keys(properties).length === 0) &&
    schema.additionalProperties !== false &&
    maxProperties >= 2
  ) {
    const openDefault = { deferred: true, message: DEFERRED_CHILD_REPLY };
    if (
      matchesStructuredOutputSchema(
        openDefault,
        schema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      return openDefault;
    }
    if (budget.validationExhausted) return undefined;
  }
  return result;
}

const INHERITABLE_BRANCH_CONSTRAINTS = [
  "uniqueItems",
  "minItems",
  "maxItems",
  "contains",
  "minContains",
  "maxContains",
  "minLength",
  "maxLength",
  "pattern",
  "format",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minProperties",
  "maxProperties",
  "additionalProperties",
] as const;

function mergeOuterConstraintsIntoBranch(
  outer: Record<string, unknown>,
  branch: Record<string, unknown>,
  dialect: JsonSchemaDialect,
): Record<string, unknown> | undefined {
  if ("$id" in branch && branch.$id !== undefined) return undefined;
  if ("id" in branch && branch.id !== undefined) return undefined;
  if ("$schema" in branch && branch.$schema !== undefined) return undefined;
  if (
    dialectIgnoresRefSiblings(dialect) &&
    "$ref" in branch &&
    branch.$ref !== undefined
  ) {
    return undefined;
  }
  let added = false;
  const merged: Record<string, unknown> = { ...branch };
  for (const key of INHERITABLE_BRANCH_CONSTRAINTS) {
    if (key in outer && !(key in branch)) {
      merged[key] = outer[key];
      added = true;
    }
  }
  return added ? merged : undefined;
}

function synthesizeArrayValue(
  schema: Record<string, unknown>,
  scope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
): unknown[] | undefined {
  if (scope.dialect === "draft-04" && "contains" in schema) {
    return undefined;
  }
  if (
    (scope.dialect === "draft-04" ||
      scope.dialect === "draft-06" ||
      scope.dialect === "draft-07") &&
    ("minContains" in schema || "maxContains" in schema)
  ) {
    return undefined;
  }
  if (scope.dialect !== "2020-12" && "prefixItems" in schema) {
    return undefined;
  }
  if (
    scope.dialect === "2020-12" &&
    (Array.isArray(schema.items) || "additionalItems" in schema)
  ) {
    return undefined;
  }
  const minItems = readNonNegativeIntBound(schema.minItems, "min");
  const maxItems = readNonNegativeIntBound(schema.maxItems, "max");
  if (
    minItems === undefined ||
    maxItems === undefined ||
    minItems > maxItems ||
    minItems > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
  ) {
    return undefined;
  }
  const hasContains = "contains" in schema && schema.contains !== undefined;
  const minContains = !hasContains
    ? 0
    : schema.minContains === undefined
      ? 1
      : readNonNegativeIntBound(schema.minContains, "min");
  const maxContains = !hasContains
    ? MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    : schema.maxContains === undefined
      ? MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
      : readNonNegativeIntBound(schema.maxContains, "max");
  if (
    minContains === undefined ||
    maxContains === undefined ||
    minContains > maxContains ||
    minContains > maxItems ||
    minContains > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
  ) {
    return undefined;
  }
  const targetLength = Math.max(minItems, minContains);
  if (
    targetLength > maxItems ||
    targetLength > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
  ) {
    return undefined;
  }
  if (targetLength === 0) {
    return [];
  }
  if (hasContains) {
    if (schema.contains === false) return undefined;
    if (schema.uniqueItems === true && targetLength > 1) return undefined;
    const containsSchema =
      schema.contains === true ? {} : asRecord(schema.contains);
    if (!containsSchema || minContains !== targetLength) return undefined;
    const result: unknown[] = [];
    for (let index = 0; index < targetLength; index++) {
      const elem = synthesizeSchemaValue(
        containsSchema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      );
      if (elem === undefined || budget.validationExhausted) return undefined;
      result.push(elem);
    }
    return matchesStructuredOutputSchema(
      result,
      schema,
      scope,
      depth + 1,
      seenRefs,
      budget,
    ) && !budget.validationExhausted
      ? result
      : undefined;
  }
  const draft7Tuple = Array.isArray(schema.items);
  if (draft7Tuple && Array.isArray(schema.prefixItems)) {
    return undefined;
  }
  const prefixItems = Array.isArray(schema.prefixItems)
    ? schema.prefixItems
    : draft7Tuple
      ? (schema.items as unknown[])
      : [];
  const rawTail = draft7Tuple ? schema.additionalItems : schema.items;
  const itemsSchema = asRecord(rawTail);
  const requireUnique = schema.uniqueItems === true;
  const result: unknown[] = [];
  for (let index = 0; index < targetLength; index++) {
    const isTupleSlot = index < prefixItems.length;
    const rawElemSchema = isTupleSlot ? prefixItems[index] : rawTail;
    if (rawElemSchema === false) return undefined;
    if (
      typeof rawElemSchema === "boolean" &&
      scope.dialect === "draft-04" &&
      !(draft7Tuple && !isTupleSlot)
    ) {
      return undefined;
    }
    const elemSchema = isTupleSlot ? asRecord(prefixItems[index]) : itemsSchema;
    if (!elemSchema) {
      if (rawElemSchema !== undefined && rawElemSchema !== true) {
        return undefined;
      }
      result.push(
        requireUnique && index > 0
          ? `${DEFERRED_CHILD_REPLY} (${index + 1})`
          : DEFERRED_CHILD_REPLY,
      );
      continue;
    }
    const elem = requireUnique
      ? synthesizeDistinctElement(
          elemSchema,
          scope,
          depth + 1,
          seenRefs,
          budget,
          result,
          index,
        )
      : synthesizeSchemaValue(elemSchema, scope, depth + 1, seenRefs, budget);
    if (elem === undefined || budget.validationExhausted) return undefined;
    result.push(elem);
  }
  return !requireUnique ||
    (matchesStructuredOutputSchema(
      result,
      schema,
      scope,
      depth + 1,
      seenRefs,
      budget,
    ) &&
      !budget.validationExhausted)
    ? result
    : undefined;
}

function synthesizeDistinctElement(
  elemSchema: Record<string, unknown>,
  scope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
  existing: readonly unknown[],
  index: number,
): unknown {
  const isUnused = (candidate: unknown): boolean => {
    for (const prior of existing) {
      if (
        jsonDeepEqual(prior, candidate, budget) ||
        budget.validationExhausted
      ) {
        return false;
      }
    }
    return !budget.validationExhausted;
  };

  if (Array.isArray(elemSchema.enum)) {
    if (elemSchema.enum.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES) {
      return undefined;
    }
    for (const member of elemSchema.enum) {
      if (budget.validationExhausted) return undefined;
      if (
        isUnused(member) &&
        matchesStructuredOutputSchema(
          member,
          elemSchema,
          scope,
          depth + 1,
          seenRefs,
          budget,
        )
      ) {
        const cloned = cloneBoundedJsonValue(member, budget);
        return cloned.ok ? cloned.value : undefined;
      }
    }
    return undefined;
  }

  const base = synthesizeSchemaValue(
    elemSchema,
    scope,
    depth,
    seenRefs,
    budget,
  );
  if (base === undefined || budget.validationExhausted) return undefined;
  if (isUnused(base)) return base;

  if (typeof base === "number") {
    const step =
      typeof elemSchema.multipleOf === "number" && elemSchema.multipleOf > 0
        ? elemSchema.multipleOf
        : 1;
    for (const delta of [index * step, -index * step]) {
      const candidate = base + delta;
      if (
        Number.isFinite(candidate) &&
        isUnused(candidate) &&
        matchesStructuredOutputSchema(
          candidate,
          elemSchema,
          scope,
          depth + 1,
          seenRefs,
          budget,
        )
      ) {
        return candidate;
      }
      if (budget.validationExhausted) return undefined;
    }
    return undefined;
  }

  if (typeof base === "string") {
    const baseCodePoints = unicodeCodePointLength(base);
    if (baseCodePoints === undefined) return undefined;
    const suffix = `_${index}`;
    const minLen =
      typeof elemSchema.minLength === "number" && elemSchema.minLength > 0
        ? Math.ceil(elemSchema.minLength)
        : 0;
    const maxLen =
      typeof elemSchema.maxLength === "number" && elemSchema.maxLength >= 0
        ? Math.floor(elemSchema.maxLength)
        : Number.POSITIVE_INFINITY;
    const rawCandidate =
      baseCodePoints + suffix.length <= maxLen
        ? `${base}${suffix}`
        : suffix.length <= maxLen
          ? `${sliceUnicodeCodePoints(base, Math.max(0, maxLen - suffix.length))}${suffix}`
          : String(index);
    const rawCodePoints = unicodeCodePointLength(rawCandidate);
    if (rawCodePoints === undefined) return undefined;
    const padded =
      rawCodePoints < minLen
        ? `${"x".repeat(minLen - rawCodePoints)}${rawCandidate}`
        : rawCandidate;
    if (
      padded.length <= 4096 &&
      isUnused(padded) &&
      matchesStructuredOutputSchema(
        padded,
        elemSchema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      return padded;
    }
    return undefined;
  }

  if (typeof base === "boolean" && index === 1) {
    const flipped = !base;
    if (
      isUnused(flipped) &&
      matchesStructuredOutputSchema(
        flipped,
        elemSchema,
        scope,
        depth + 1,
        seenRefs,
        budget,
      )
    ) {
      return flipped;
    }
  }

  return undefined;
}

type ParsedDecimal = {
  mantissa: bigint;
  exponent: number;
};

const FINITE_DECIMAL_PATTERN = /^([+-]?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d+))?$/;
const MAX_DECIMAL_SCALE_EXPONENT = 700;

function parseFiniteDecimal(value: number): ParsedDecimal | undefined {
  if (!Number.isFinite(value)) return undefined;
  if (value === 0) return { mantissa: 0n, exponent: 0 };
  const match = FINITE_DECIMAL_PATTERN.exec(value.toString());
  if (!match) return undefined;
  const [, sign, intPart, fracPart, expPart] = match;
  let mantissa = BigInt(
    `${sign === "-" ? "-" : ""}${intPart}${fracPart ?? ""}`,
  );
  let exponent =
    (expPart !== undefined ? Number.parseInt(expPart, 10) : 0) -
    (fracPart?.length ?? 0);
  if (!Number.isSafeInteger(exponent)) return undefined;
  while (mantissa !== 0n && mantissa % 10n === 0n) {
    mantissa /= 10n;
    exponent += 1;
  }
  return { mantissa, exponent };
}

function alignDecimals(
  left: ParsedDecimal,
  right: ParsedDecimal,
): { num: bigint; den: bigint } | undefined {
  const minExp = Math.min(left.exponent, right.exponent);
  const leftScale = left.exponent - minExp;
  const rightScale = right.exponent - minExp;
  if (
    leftScale > MAX_DECIMAL_SCALE_EXPONENT ||
    rightScale > MAX_DECIMAL_SCALE_EXPONENT
  ) {
    return undefined;
  }
  return {
    num: left.mantissa * 10n ** BigInt(leftScale),
    den: right.mantissa * 10n ** BigInt(rightScale),
  };
}

function bigIntGcd(left: bigint, right: bigint): bigint {
  let a = left < 0n ? -left : left;
  let b = right < 0n ? -right : right;
  while (b !== 0n) {
    const rem = a % b;
    a = b;
    b = rem;
  }
  return a;
}

function multiplyDecimalStep(
  k: bigint,
  parsedStep: ParsedDecimal,
): number | undefined {
  if (k === 0n) return 0;
  const product = k * parsedStep.mantissa;
  const text = `${product.toString()}e${parsedStep.exponent}`;
  if (text.length > MAX_DECIMAL_SCALE_EXPONENT + 32) return undefined;
  const candidate = Number(text);
  return Number.isFinite(candidate) ? candidate : undefined;
}

function evaluateMultipleOf(value: number, step: number): SchemaMatchResult {
  if (!Number.isFinite(value) || !Number.isFinite(step) || step <= 0) {
    return "indeterminate";
  }
  if (value === 0) return "match";
  const parsedValue = parseFiniteDecimal(value);
  const parsedStep = parseFiniteDecimal(step);
  if (!parsedValue || !parsedStep || parsedStep.mantissa <= 0n) {
    return "indeterminate";
  }
  const aligned = alignDecimals(parsedValue, parsedStep);
  if (!aligned || aligned.den <= 0n) return "indeterminate";
  const ratio = value / step;
  if (!Number.isFinite(ratio)) return "indeterminate";
  const floatTolerance = 4 * Number.EPSILON * Math.max(Math.abs(ratio), 1);
  if (aligned.num % aligned.den === 0n) {
    const exactQuotient = Number(aligned.num / aligned.den);
    if (
      !Number.isFinite(exactQuotient) ||
      exactQuotient === 0 ||
      Math.abs(ratio - exactQuotient) > floatTolerance
    ) {
      return "indeterminate";
    }
    return "match";
  }
  const nearestInteger = Math.round(ratio);
  if (Math.abs(ratio - nearestInteger) <= floatTolerance) {
    return "indeterminate";
  }
  return "mismatch";
}

function synthesizeNumberValue(
  schema: Record<string, unknown>,
  integer: boolean,
  dialect: JsonSchemaDialect,
): number | undefined {
  if (
    schema.multipleOf !== undefined &&
    (typeof schema.multipleOf !== "number" ||
      !Number.isFinite(schema.multipleOf) ||
      schema.multipleOf <= 0)
  ) {
    return undefined;
  }
  const step =
    typeof schema.multipleOf === "number"
      ? schema.multipleOf
      : integer
        ? 1
        : undefined;
  let effectiveStep: ParsedDecimal | undefined;
  if (step !== undefined) {
    const parsedStep = parseFiniteDecimal(step);
    if (!parsedStep || parsedStep.mantissa <= 0n) return undefined;
    if (integer && parsedStep.exponent < 0) {
      const scalePower = -parsedStep.exponent;
      if (scalePower > MAX_DECIMAL_SCALE_EXPONENT) return undefined;
      const scale = 10n ** BigInt(scalePower);
      const divisor = bigIntGcd(parsedStep.mantissa, scale);
      effectiveStep = {
        mantissa: parsedStep.mantissa / divisor,
        exponent: 0,
      };
    } else {
      effectiveStep = parsedStep;
    }
  }
  let lower = Number.NEGATIVE_INFINITY;
  let lowerExclusive = false;
  if (typeof schema.minimum === "number") lower = schema.minimum;
  if (schema.exclusiveMinimum !== undefined) {
    if (dialect === "draft-04") {
      if (typeof schema.exclusiveMinimum !== "boolean") return undefined;
      if (schema.exclusiveMinimum === true) {
        if (typeof schema.minimum !== "number") return undefined;
        lowerExclusive = true;
      }
    } else {
      if (
        typeof schema.exclusiveMinimum !== "number" ||
        !Number.isFinite(schema.exclusiveMinimum)
      ) {
        return undefined;
      }
      if (schema.exclusiveMinimum >= lower) {
        lower = schema.exclusiveMinimum;
        lowerExclusive = true;
      }
    }
  }
  let upper = Number.POSITIVE_INFINITY;
  let upperExclusive = false;
  if (typeof schema.maximum === "number") upper = schema.maximum;
  if (schema.exclusiveMaximum !== undefined) {
    if (dialect === "draft-04") {
      if (typeof schema.exclusiveMaximum !== "boolean") return undefined;
      if (schema.exclusiveMaximum === true) {
        if (typeof schema.maximum !== "number") return undefined;
        upperExclusive = true;
      }
    } else {
      if (
        typeof schema.exclusiveMaximum !== "number" ||
        !Number.isFinite(schema.exclusiveMaximum)
      ) {
        return undefined;
      }
      if (schema.exclusiveMaximum <= upper) {
        upper = schema.exclusiveMaximum;
        upperExclusive = true;
      }
    }
  }

  const satisfiesBounds = (candidate: number): boolean => {
    if (!Number.isFinite(candidate)) return false;
    if (integer && !Number.isInteger(candidate)) return false;
    if (lowerExclusive ? candidate <= lower : candidate < lower) return false;
    if (upperExclusive ? candidate >= upper : candidate > upper) return false;
    if (step !== undefined && evaluateMultipleOf(candidate, step) !== "match") {
      return false;
    }
    return true;
  };

  if (satisfiesBounds(0)) return 0;
  if (Number.isFinite(lower)) {
    if (effectiveStep !== undefined) {
      const parsedLower = parseFiniteDecimal(lower);
      const aligned = parsedLower
        ? alignDecimals(parsedLower, effectiveStep)
        : undefined;
      if (!aligned || aligned.den <= 0n) return undefined;
      const truncQ = aligned.num / aligned.den;
      const rem = aligned.num % aligned.den;
      let k = rem > 0n ? truncQ + 1n : truncQ;
      let candidate = multiplyDecimalStep(k, effectiveStep);
      if (candidate !== undefined && lowerExclusive && candidate <= lower) {
        k += 1n;
        candidate = multiplyDecimalStep(k, effectiveStep);
      }
      return candidate !== undefined && satisfiesBounds(candidate)
        ? candidate
        : undefined;
    }
    const candidate = lowerExclusive
      ? lower === 0
        ? 1
        : lower + Math.min(1, Math.abs(lower) * 0.5 || 1)
      : lower;
    if (satisfiesBounds(candidate)) return candidate;
    if (Number.isFinite(upper)) {
      const mid = (lower + upper) / 2;
      if (satisfiesBounds(mid)) return mid;
    }
    return undefined;
  }
  if (Number.isFinite(upper)) {
    if (effectiveStep !== undefined) {
      const parsedUpper = parseFiniteDecimal(upper);
      const aligned = parsedUpper
        ? alignDecimals(parsedUpper, effectiveStep)
        : undefined;
      if (!aligned || aligned.den <= 0n) return undefined;
      const truncQ = aligned.num / aligned.den;
      const rem = aligned.num % aligned.den;
      let k = rem < 0n ? truncQ - 1n : truncQ;
      let candidate = multiplyDecimalStep(k, effectiveStep);
      if (candidate !== undefined && upperExclusive && candidate >= upper) {
        k -= 1n;
        candidate = multiplyDecimalStep(k, effectiveStep);
      }
      return candidate !== undefined && satisfiesBounds(candidate)
        ? candidate
        : undefined;
    }
    const candidate = upperExclusive ? upper - 1 : upper;
    return satisfiesBounds(candidate) ? candidate : undefined;
  }
  return undefined;
}

function synthesizeStringValue(
  schema: Record<string, unknown>,
): string | undefined {
  if (typeof schema.pattern === "string" || typeof schema.format === "string") {
    return undefined;
  }
  const minLength =
    typeof schema.minLength === "number" && schema.minLength > 0
      ? Math.ceil(schema.minLength)
      : 0;
  const maxLength =
    typeof schema.maxLength === "number" && schema.maxLength >= 0
      ? Math.floor(schema.maxLength)
      : Number.POSITIVE_INFINITY;
  if (minLength > maxLength || minLength > 4096) return undefined;
  if (
    DEFERRED_CHILD_REPLY.length >= minLength &&
    DEFERRED_CHILD_REPLY.length <= maxLength
  ) {
    return DEFERRED_CHILD_REPLY;
  }
  if (maxLength === 0) return "";
  if (minLength <= "deferred".length && "deferred".length <= maxLength) {
    return "deferred";
  }
  return "x".repeat(minLength);
}

type SchemaMatchResult = "match" | "mismatch" | "indeterminate";

function evaluateSubschema(
  value: unknown,
  rawSubschema: unknown,
  scope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
  allowDraft04Boolean = false,
): SchemaMatchResult {
  if (typeof rawSubschema === "boolean") {
    if (!consumeValidationStep(budget)) return "indeterminate";
    if (scope.dialect === "draft-04" && !allowDraft04Boolean) {
      return "indeterminate";
    }
    return rawSubschema ? "match" : "mismatch";
  }
  const record = asRecord(rawSubschema);
  if (!record) {
    consumeValidationStep(budget);
    return "indeterminate";
  }
  return evaluateStructuredOutputSchema(
    value,
    record,
    scope,
    depth,
    seenRefs,
    budget,
  );
}

const SUPPORTED_STRUCTURED_OUTPUT_SCHEMA_KEYS = new Set([
  // Annotation and metadata keywords with no runtime instance-validation constraint
  // (`$schema` and `$id` scoping are resolved explicitly by resolveSchemaScope):
  "$schema",
  "$id",
  "$comment",
  "$defs",
  "definitions",
  "title",
  "description",
  "default",
  "examples",
  "readOnly",
  "writeOnly",
  "deprecated",
  // Validation keywords enforced by evaluateStructuredOutputSchema:
  "$ref",
  "not",
  "const",
  "enum",
  "allOf",
  "anyOf",
  "oneOf",
  "type",
  "minLength",
  "maxLength",
  "minimum",
  "maximum",
  "exclusiveMinimum",
  "exclusiveMaximum",
  "multipleOf",
  "minItems",
  "maxItems",
  "uniqueItems",
  "contains",
  "minContains",
  "maxContains",
  "items",
  "prefixItems",
  "additionalItems",
  "minProperties",
  "maxProperties",
  "required",
  "properties",
  "additionalProperties",
]);

const KNOWN_JSON_SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "null",
  "array",
  "object",
]);

function matchesStructuredOutputSchema(
  value: unknown,
  schema: Record<string, unknown>,
  scope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
  isDocumentRoot = false,
): boolean {
  return (
    evaluateStructuredOutputSchema(
      value,
      schema,
      scope,
      depth,
      seenRefs,
      budget,
      isDocumentRoot,
    ) === "match" && !budget.validationExhausted
  );
}

function evaluateStructuredOutputSchema(
  value: unknown,
  schema: Record<string, unknown>,
  enclosingScope: SchemaResourceScope,
  depth: number,
  seenRefs: SeenSchemaRefs,
  budget: PlaceholderSynthesisBudget,
  isDocumentRoot = false,
): SchemaMatchResult {
  if (depth > MAX_STRUCTURED_PLACEHOLDER_DEPTH + 4) return "indeterminate";
  if (!consumeValidationStep(budget)) return "indeterminate";
  const resolution = resolveSchemaScope({
    schema,
    enclosingScope,
    isDocumentRoot,
  });
  if (resolution.kind === "indeterminate") return "indeterminate";
  const { scope } = resolution;
  if (resolution.ignoresRefSiblingsHere) {
    if (
      typeof schema.$ref !== "string" ||
      hasSeenSchemaRef(seenRefs, scope.rootSchema, schema.$ref)
    ) {
      return "indeterminate";
    }
    const target = resolveLocalSchemaRef(schema.$ref, scope.rootSchema);
    if (!target) return "indeterminate";
    const nextRefs = addSeenSchemaRef(seenRefs, scope.rootSchema, schema.$ref);
    return evaluateStructuredOutputSchema(
      value,
      target,
      scope,
      depth + 1,
      nextRefs,
      budget,
    );
  }
  let hasIndeterminate = false;
  for (const key of Object.keys(schema)) {
    if (!SUPPORTED_STRUCTURED_OUTPUT_SCHEMA_KEYS.has(key)) {
      hasIndeterminate = true;
    }
  }
  if (
    scope.dialect === "draft-04" &&
    ("const" in schema ||
      "contains" in schema ||
      "minContains" in schema ||
      "maxContains" in schema ||
      "prefixItems" in schema ||
      (schema.exclusiveMinimum !== undefined &&
        typeof schema.exclusiveMinimum !== "boolean") ||
      (schema.exclusiveMaximum !== undefined &&
        typeof schema.exclusiveMaximum !== "boolean") ||
      (Array.isArray(schema.required) && schema.required.length === 0))
  ) {
    hasIndeterminate = true;
  }
  if (
    (scope.dialect === "draft-06" || scope.dialect === "draft-07") &&
    ("minContains" in schema ||
      "maxContains" in schema ||
      "prefixItems" in schema ||
      (schema.exclusiveMinimum !== undefined &&
        typeof schema.exclusiveMinimum !== "number") ||
      (schema.exclusiveMaximum !== undefined &&
        typeof schema.exclusiveMaximum !== "number"))
  ) {
    hasIndeterminate = true;
  }
  if (
    scope.dialect === "2019-09" &&
    ("prefixItems" in schema ||
      (schema.exclusiveMinimum !== undefined &&
        typeof schema.exclusiveMinimum !== "number") ||
      (schema.exclusiveMaximum !== undefined &&
        typeof schema.exclusiveMaximum !== "number"))
  ) {
    hasIndeterminate = true;
  }
  if (
    scope.dialect === "2020-12" &&
    (Array.isArray(schema.items) ||
      "additionalItems" in schema ||
      (schema.exclusiveMinimum !== undefined &&
        typeof schema.exclusiveMinimum !== "number") ||
      (schema.exclusiveMaximum !== undefined &&
        typeof schema.exclusiveMaximum !== "number"))
  ) {
    hasIndeterminate = true;
  }
  if ("$ref" in schema && schema.$ref !== undefined) {
    if (
      typeof schema.$ref !== "string" ||
      hasSeenSchemaRef(seenRefs, scope.rootSchema, schema.$ref)
    ) {
      hasIndeterminate = true;
    } else {
      const target = resolveLocalSchemaRef(schema.$ref, scope.rootSchema);
      if (!target) {
        hasIndeterminate = true;
      } else {
        const nextRefs = addSeenSchemaRef(
          seenRefs,
          scope.rootSchema,
          schema.$ref,
        );
        const refOutcome = evaluateStructuredOutputSchema(
          value,
          target,
          scope,
          depth + 1,
          nextRefs,
          budget,
        );
        if (refOutcome === "mismatch") return "mismatch";
        if (refOutcome === "indeterminate") hasIndeterminate = true;
      }
    }
  }
  if ("not" in schema) {
    if (typeof schema.not !== "boolean" && !asRecord(schema.not)) {
      hasIndeterminate = true;
    } else {
      const negated = evaluateSubschema(
        value,
        schema.not,
        scope,
        depth + 1,
        seenRefs,
        budget,
      );
      if (budget.validationExhausted || negated === "indeterminate") {
        hasIndeterminate = true;
      } else if (negated === "match") {
        return "mismatch";
      }
    }
  }
  if ("const" in schema && scope.dialect !== "draft-04") {
    const eq = jsonDeepEqual(value, schema.const, budget);
    if (eq === false) return "mismatch";
    if (eq === undefined) hasIndeterminate = true;
  }
  if ("enum" in schema && schema.enum !== undefined) {
    if (
      !Array.isArray(schema.enum) ||
      schema.enum.length === 0 ||
      schema.enum.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    ) {
      hasIndeterminate = true;
    } else {
      let matchedEnum = false;
      let enumIndeterminate = false;
      for (const member of schema.enum) {
        const eq = jsonDeepEqual(value, member, budget);
        if (eq === true) {
          matchedEnum = true;
          break;
        }
        if (eq === undefined || budget.validationExhausted) {
          enumIndeterminate = true;
          if (budget.validationExhausted) break;
        }
      }
      if (!matchedEnum) {
        if (enumIndeterminate) {
          hasIndeterminate = true;
        } else {
          return "mismatch";
        }
      }
    }
  }
  if ("allOf" in schema && schema.allOf !== undefined) {
    if (
      !Array.isArray(schema.allOf) ||
      schema.allOf.length === 0 ||
      schema.allOf.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    ) {
      hasIndeterminate = true;
    } else {
      for (const branch of schema.allOf) {
        if (typeof branch !== "boolean" && !asRecord(branch)) {
          hasIndeterminate = true;
          continue;
        }
        const branchOutcome = evaluateSubschema(
          value,
          branch,
          scope,
          depth + 1,
          seenRefs,
          budget,
        );
        if (branchOutcome === "mismatch") return "mismatch";
        if (branchOutcome === "indeterminate" || budget.validationExhausted) {
          hasIndeterminate = true;
          if (budget.validationExhausted) break;
        }
      }
    }
  }
  if ("anyOf" in schema && schema.anyOf !== undefined) {
    if (
      !Array.isArray(schema.anyOf) ||
      schema.anyOf.length === 0 ||
      schema.anyOf.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    ) {
      hasIndeterminate = true;
    } else {
      let anyMatched = false;
      let anyIndeterminate = false;
      for (const branch of schema.anyOf) {
        if (typeof branch !== "boolean" && !asRecord(branch)) {
          anyIndeterminate = true;
          continue;
        }
        const branchOutcome = evaluateSubschema(
          value,
          branch,
          scope,
          depth + 1,
          seenRefs,
          budget,
        );
        if (branchOutcome === "match") {
          anyMatched = true;
          break;
        }
        if (branchOutcome === "indeterminate" || budget.validationExhausted) {
          anyIndeterminate = true;
          if (budget.validationExhausted) break;
        }
      }
      if (!anyMatched) {
        if (anyIndeterminate) {
          hasIndeterminate = true;
        } else {
          return "mismatch";
        }
      }
    }
  }
  if ("oneOf" in schema && schema.oneOf !== undefined) {
    if (
      !Array.isArray(schema.oneOf) ||
      schema.oneOf.length === 0 ||
      schema.oneOf.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
    ) {
      hasIndeterminate = true;
    } else {
      let definiteMatches = 0;
      let indeterminateBranches = 0;
      for (const branch of schema.oneOf) {
        if (typeof branch !== "boolean" && !asRecord(branch)) {
          indeterminateBranches += 1;
          continue;
        }
        const branchOutcome = evaluateSubschema(
          value,
          branch,
          scope,
          depth + 1,
          seenRefs,
          budget,
        );
        if (branchOutcome === "match") {
          definiteMatches += 1;
          if (definiteMatches > 1) return "mismatch";
        } else if (
          branchOutcome === "indeterminate" ||
          budget.validationExhausted
        ) {
          indeterminateBranches += 1;
          if (budget.validationExhausted) break;
        }
      }
      if (definiteMatches > 1) return "mismatch";
      if (definiteMatches === 0 && indeterminateBranches === 0) {
        return "mismatch";
      }
      if (definiteMatches !== 1 || indeterminateBranches > 0) {
        hasIndeterminate = true;
      }
    }
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type)
      ? schema.type.every(
          (item): item is string =>
            typeof item === "string" && KNOWN_JSON_SCHEMA_TYPES.has(item),
        )
        ? schema.type
        : undefined
      : typeof schema.type === "string" &&
          KNOWN_JSON_SCHEMA_TYPES.has(schema.type)
        ? [schema.type]
        : undefined;
    if (!types || types.length === 0) {
      hasIndeterminate = true;
    } else if (!types.some((item) => matchesJsonType(value, item))) {
      return "mismatch";
    }
  }
  if (typeof value === "string") {
    const codePointLength = unicodeCodePointLength(value);
    if (codePointLength === undefined) return "indeterminate";
    if (schema.minLength !== undefined) {
      if (
        typeof schema.minLength !== "number" ||
        !Number.isFinite(schema.minLength)
      ) {
        hasIndeterminate = true;
      } else if (codePointLength < schema.minLength) {
        return "mismatch";
      }
    }
    if (schema.maxLength !== undefined) {
      if (
        typeof schema.maxLength !== "number" ||
        !Number.isFinite(schema.maxLength)
      ) {
        hasIndeterminate = true;
      } else if (codePointLength > schema.maxLength) {
        return "mismatch";
      }
    }
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "indeterminate";
    if (schema.minimum !== undefined) {
      if (
        typeof schema.minimum !== "number" ||
        !Number.isFinite(schema.minimum)
      ) {
        hasIndeterminate = true;
      } else if (value < schema.minimum) {
        return "mismatch";
      }
    }
    if (schema.maximum !== undefined) {
      if (
        typeof schema.maximum !== "number" ||
        !Number.isFinite(schema.maximum)
      ) {
        hasIndeterminate = true;
      } else if (value > schema.maximum) {
        return "mismatch";
      }
    }
    if (schema.exclusiveMinimum !== undefined) {
      if (scope.dialect === "draft-04") {
        if (schema.exclusiveMinimum === true) {
          if (
            typeof schema.minimum !== "number" ||
            !Number.isFinite(schema.minimum)
          ) {
            hasIndeterminate = true;
          } else if (value <= schema.minimum) {
            return "mismatch";
          }
        } else if (schema.exclusiveMinimum !== false) {
          hasIndeterminate = true;
        }
      } else if (typeof schema.exclusiveMinimum === "number") {
        if (!Number.isFinite(schema.exclusiveMinimum)) {
          hasIndeterminate = true;
        } else if (value <= schema.exclusiveMinimum) {
          return "mismatch";
        }
      } else {
        hasIndeterminate = true;
      }
    }
    if (schema.exclusiveMaximum !== undefined) {
      if (scope.dialect === "draft-04") {
        if (schema.exclusiveMaximum === true) {
          if (
            typeof schema.maximum !== "number" ||
            !Number.isFinite(schema.maximum)
          ) {
            hasIndeterminate = true;
          } else if (value >= schema.maximum) {
            return "mismatch";
          }
        } else if (schema.exclusiveMaximum !== false) {
          hasIndeterminate = true;
        }
      } else if (typeof schema.exclusiveMaximum === "number") {
        if (!Number.isFinite(schema.exclusiveMaximum)) {
          hasIndeterminate = true;
        } else if (value >= schema.exclusiveMaximum) {
          return "mismatch";
        }
      } else {
        hasIndeterminate = true;
      }
    }
    if (schema.multipleOf !== undefined) {
      if (
        typeof schema.multipleOf !== "number" ||
        !Number.isFinite(schema.multipleOf) ||
        schema.multipleOf <= 0
      ) {
        hasIndeterminate = true;
      } else {
        const multipleOutcome = evaluateMultipleOf(value, schema.multipleOf);
        if (multipleOutcome === "mismatch") return "mismatch";
        if (multipleOutcome === "indeterminate") hasIndeterminate = true;
      }
    }
  }
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined) {
      if (
        typeof schema.minItems !== "number" ||
        !Number.isFinite(schema.minItems)
      ) {
        hasIndeterminate = true;
      } else if (value.length < schema.minItems) {
        return "mismatch";
      }
    }
    if (schema.maxItems !== undefined) {
      if (
        typeof schema.maxItems !== "number" ||
        !Number.isFinite(schema.maxItems)
      ) {
        hasIndeterminate = true;
      } else if (value.length > schema.maxItems) {
        return "mismatch";
      }
    }
    if (
      schema.uniqueItems !== undefined &&
      typeof schema.uniqueItems !== "boolean"
    ) {
      hasIndeterminate = true;
    } else if (schema.uniqueItems === true) {
      if (value.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES) {
        hasIndeterminate = true;
      } else {
        for (let i = 0; i < value.length; i++) {
          for (let j = i + 1; j < value.length; j++) {
            const eq = jsonDeepEqual(value[i], value[j], budget);
            if (eq === true) return "mismatch";
            if (eq === undefined || budget.validationExhausted) {
              hasIndeterminate = true;
              break;
            }
          }
          if (budget.validationExhausted) break;
        }
      }
    }
    const supportsMinMaxContains =
      scope.dialect === "2019-09" || scope.dialect === "2020-12";
    if (
      scope.dialect !== "draft-04" &&
      "contains" in schema &&
      schema.contains !== undefined
    ) {
      if (
        !supportsMinMaxContains &&
        ("minContains" in schema || "maxContains" in schema)
      ) {
        hasIndeterminate = true;
      } else {
        const minContains =
          schema.minContains === undefined
            ? 1
            : typeof schema.minContains === "number" &&
                Number.isInteger(schema.minContains) &&
                schema.minContains >= 0
              ? schema.minContains
              : undefined;
        const maxContains =
          schema.maxContains === undefined
            ? Number.POSITIVE_INFINITY
            : typeof schema.maxContains === "number" &&
                Number.isInteger(schema.maxContains) &&
                schema.maxContains >= 0
              ? schema.maxContains
              : undefined;
        if (
          minContains === undefined ||
          maxContains === undefined ||
          minContains > maxContains ||
          (typeof schema.contains !== "boolean" && !asRecord(schema.contains))
        ) {
          hasIndeterminate = true;
        } else {
          let definiteContains = 0;
          let indeterminateContains = 0;
          for (const elem of value) {
            const elemOutcome = evaluateSubschema(
              elem,
              schema.contains,
              scope,
              depth + 1,
              seenRefs,
              budget,
            );
            if (elemOutcome === "match") {
              definiteContains += 1;
              if (definiteContains > maxContains) return "mismatch";
            } else if (
              elemOutcome === "indeterminate" ||
              budget.validationExhausted
            ) {
              indeterminateContains += 1;
              if (budget.validationExhausted) break;
            }
          }
          const possibleContains = definiteContains + indeterminateContains;
          if (
            !budget.validationExhausted &&
            (possibleContains < minContains || definiteContains > maxContains)
          ) {
            return "mismatch";
          }
          if (
            budget.validationExhausted ||
            definiteContains < minContains ||
            possibleContains > maxContains
          ) {
            hasIndeterminate = true;
          }
        }
      }
    } else if (
      schema.minContains !== undefined ||
      schema.maxContains !== undefined
    ) {
      hasIndeterminate = true;
    }
    const draft7Tuple = Array.isArray(schema.items);
    const hasDialectIncompatibleArrayKeywords =
      (scope.dialect === "2020-12" &&
        (draft7Tuple || "additionalItems" in schema)) ||
      (scope.dialect !== "2020-12" && "prefixItems" in schema);
    if (
      hasDialectIncompatibleArrayKeywords ||
      (draft7Tuple && schema.prefixItems !== undefined) ||
      (!draft7Tuple && schema.additionalItems !== undefined) ||
      (schema.prefixItems !== undefined && !Array.isArray(schema.prefixItems))
    ) {
      hasIndeterminate = true;
    } else {
      const tupleItems = Array.isArray(schema.prefixItems)
        ? schema.prefixItems
        : draft7Tuple
          ? (schema.items as unknown[])
          : [];
      const tailSchema = draft7Tuple ? schema.additionalItems : schema.items;
      for (const [index, elem] of value.entries()) {
        if (index < tupleItems.length) {
          const tupleItem = tupleItems[index];
          if (typeof tupleItem !== "boolean" && !asRecord(tupleItem)) {
            hasIndeterminate = true;
            continue;
          }
          const itemOutcome = evaluateSubschema(
            elem,
            tupleItem,
            scope,
            depth + 1,
            seenRefs,
            budget,
          );
          if (itemOutcome === "mismatch") return "mismatch";
          if (itemOutcome === "indeterminate" || budget.validationExhausted) {
            hasIndeterminate = true;
            if (budget.validationExhausted) break;
          }
        } else if (tailSchema !== undefined) {
          if (typeof tailSchema !== "boolean" && !asRecord(tailSchema)) {
            hasIndeterminate = true;
            continue;
          }
          const tailOutcome = evaluateSubschema(
            elem,
            tailSchema,
            scope,
            depth + 1,
            seenRefs,
            budget,
            draft7Tuple,
          );
          if (tailOutcome === "mismatch") return "mismatch";
          if (tailOutcome === "indeterminate" || budget.validationExhausted) {
            hasIndeterminate = true;
            if (budget.validationExhausted) break;
          }
        } else if (!consumeValidationStep(budget)) {
          return "indeterminate";
        }
      }
    }
  }
  const record = asRecord(value);
  if (record) {
    const keys = Object.keys(record);
    if (schema.minProperties !== undefined) {
      if (
        typeof schema.minProperties !== "number" ||
        !Number.isFinite(schema.minProperties)
      ) {
        hasIndeterminate = true;
      } else if (keys.length < schema.minProperties) {
        return "mismatch";
      }
    }
    if (schema.maxProperties !== undefined) {
      if (
        typeof schema.maxProperties !== "number" ||
        !Number.isFinite(schema.maxProperties)
      ) {
        hasIndeterminate = true;
      } else if (keys.length > schema.maxProperties) {
        return "mismatch";
      }
    }
    if (schema.required !== undefined) {
      if (
        !Array.isArray(schema.required) ||
        (scope.dialect === "draft-04" && schema.required.length === 0) ||
        schema.required.length > MAX_STRUCTURED_PLACEHOLDER_CONTAINER_ENTRIES
      ) {
        hasIndeterminate = true;
      } else {
        for (const req of schema.required) {
          if (typeof req !== "string") {
            hasIndeterminate = true;
          } else if (!Object.hasOwn(record, req)) {
            return "mismatch";
          }
        }
      }
    }
    if (schema.properties !== undefined && !asRecord(schema.properties)) {
      hasIndeterminate = true;
    }
    const properties = asRecord(schema.properties);
    for (const key of keys) {
      const propVal = record[key];
      if (properties && Object.hasOwn(properties, key)) {
        const propEntry = properties[key];
        if (typeof propEntry !== "boolean" && !asRecord(propEntry)) {
          hasIndeterminate = true;
          continue;
        }
        const propOutcome = evaluateSubschema(
          propVal,
          propEntry,
          scope,
          depth + 1,
          seenRefs,
          budget,
        );
        if (propOutcome === "mismatch") return "mismatch";
        if (propOutcome === "indeterminate" || budget.validationExhausted) {
          hasIndeterminate = true;
          if (budget.validationExhausted) break;
        }
      } else if (schema.additionalProperties !== undefined) {
        if (
          typeof schema.additionalProperties !== "boolean" &&
          !asRecord(schema.additionalProperties)
        ) {
          hasIndeterminate = true;
          continue;
        }
        const addlOutcome = evaluateSubschema(
          propVal,
          schema.additionalProperties,
          scope,
          depth + 1,
          seenRefs,
          budget,
          true,
        );
        if (addlOutcome === "mismatch") return "mismatch";
        if (addlOutcome === "indeterminate" || budget.validationExhausted) {
          hasIndeterminate = true;
          if (budget.validationExhausted) break;
        }
      } else if (!consumeValidationStep(budget)) {
        return "indeterminate";
      }
    }
  }
  return budget.validationExhausted || hasIndeterminate
    ? "indeterminate"
    : "match";
}

function matchesJsonType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "object":
      return asRecord(value) !== undefined;
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return false;
  }
}

function isPlainJsonValueKind(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "string" ||
    (typeof value === "number" && Number.isFinite(value)) ||
    Array.isArray(value) ||
    asRecord(value) !== undefined
  );
}

function jsonDeepEqual(
  left: unknown,
  right: unknown,
  budget: PlaceholderSynthesisBudget,
  depth = 0,
): boolean | undefined {
  if (depth > MAX_STRUCTURED_PLACEHOLDER_DEPTH + 4) return undefined;
  if (!consumeValidationStep(budget)) return undefined;
  if (!isPlainJsonValueKind(left) || !isPlainJsonValueKind(right)) {
    return undefined;
  }
  if (typeof left === "number" && typeof right === "number") {
    return left === right;
  }
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    let sawIndeterminate = false;
    for (let i = 0; i < left.length; i += 1) {
      const itemEq = jsonDeepEqual(left[i], right[i], budget, depth + 1);
      if (itemEq === false) return false;
      if (itemEq === undefined || budget.validationExhausted) {
        sawIndeterminate = true;
        if (budget.validationExhausted) break;
      }
    }
    return sawIndeterminate ? undefined : true;
  }
  const leftRecord = asRecord(left);
  const rightRecord = asRecord(right);
  if (leftRecord && rightRecord) {
    const leftKeys = Object.keys(leftRecord);
    const rightKeys = Object.keys(rightRecord);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(rightRecord, key)) return false;
    }
    let sawIndeterminate = false;
    for (const key of leftKeys) {
      const propEq = jsonDeepEqual(
        leftRecord[key],
        rightRecord[key],
        budget,
        depth + 1,
      );
      if (propEq === false) return false;
      if (propEq === undefined || budget.validationExhausted) {
        sawIndeterminate = true;
        if (budget.validationExhausted) break;
      }
    }
    return sawIndeterminate ? undefined : true;
  }
  return false;
}

function unicodeCodePointLength(text: string): number | undefined {
  let count = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 >= text.length) return undefined;
      const low = text.charCodeAt(i + 1);
      if (low < 0xdc00 || low > 0xdfff) return undefined;
      i += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return undefined;
    }
    count += 1;
  }
  return count;
}

function sliceUnicodeCodePoints(text: string, maxCodePoints: number): string {
  if (maxCodePoints <= 0) return "";
  let count = 0;
  let endUnit = 0;
  while (endUnit < text.length && count < maxCodePoints) {
    const code = text.charCodeAt(endUnit);
    endUnit += code >= 0xd800 && code <= 0xdbff ? 2 : 1;
    count += 1;
  }
  return text.slice(0, endUnit);
}
