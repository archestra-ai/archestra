import { stripChildTrajectoryReceipts } from "@/openappa/child-trajectory-receipt";
import { parseTrajectoryStamp } from "@/openappa/trajectory-stamp";
import { ApiError } from "@/types";
import { policyCallId } from "./call-id";
import { stripChildTrajectoryReferences } from "./child-trajectory-reference-format";
import { grokChildOutputs } from "./grok-child-return";
import { parseGrokDurableHistory } from "./grok-durable-history";

/**
 * What a client's subagent hands back when its answer waits for its parent's
 * decision. The parent's model reads the runtime's notice in its place, and
 * the answer reaches it only as the result of the call that accepts it, so
 * the answer's bytes never enter the parent's conversation on the client.
 */
export const DEFERRED_CHILD_REPLY =
  "The subagent finished. Its answer reaches the main conversation once it is accepted.";

export type AppaChildReturnCompletion = {
  value: string;
  childNativeId?: string;
  spawnCallId?: string;
  envelopeId?: string;
  assistantOrigin: boolean;
  /**
   * Client coordinates of a report that can occur in several read results.
   * These are constraints on replay, never proof that a return crossed.
   */
  replayIdentity?: { childId: string; turn: number };
  /**
   * 0-based ordinal among canonicalized deferred `<task_result>` blocks in this
   * request body, scoping per-child deferred rewrites after `<task id>` framing
   * is stripped.
   */
  deferredTaskResultSlot?: number;
  /** Replaces the wire text this return arrived in with the withheld notice. */
  withhold: () => void;
};

/** What the model reads in place of a child return the proxy does not admit. */
export const WITHHELD_CHILD_RETURN =
  "[appa] Subagent result withheld: it has no record of crossing into this session. Start the subagent again if you still need it.";

/** A carrier the collector could not read, already replaced by the notice. */
export type WithheldChildReturn = {
  /** Why, for the logs only: the model reads the one fixed notice. */
  reason: string;
  /** Puts the client's text back, for a request OpenAPPA does not govern. */
  restore: () => void;
};

export type CollectedChildReturns = {
  /** Every structured completed leaf. */
  completions: AppaChildReturnCompletion[];
  /**
   * Grok memory transcripts that frame tasks as background commands. The
   * framing is the client's word: each task still has to be no child of the
   * session, or the transcript is withheld.
   */
  transcripts: Array<{ commandTasks: string[]; withhold: () => void }>;
  withheld: WithheldChildReturn[];
};

/** Returns named by the ids policy knows their spawn calls by. */
export function underPolicyCallIds(
  childReturns: CollectedChildReturns,
): CollectedChildReturns {
  // One envelope can hold many returns: its policy id is worked out once.
  const policyIds = new Map<string, string>();
  const policyId = (wireId: string): string => {
    const known = policyIds.get(wireId);
    if (known !== undefined) return known;
    const id = policyCallId(wireId);
    policyIds.set(wireId, id);
    return id;
  };
  return {
    ...childReturns,
    completions: childReturns.completions.map((completion) => ({
      ...completion,
      ...(completion.spawnCallId
        ? { spawnCallId: policyId(completion.spawnCallId) }
        : {}),
      ...(completion.envelopeId
        ? { envelopeId: policyId(completion.envelopeId) }
        : {}),
    })),
  };
}

/**
 * The visual marker that announces a crossed child return. It is display
 * only: the durable ChildEnd the runtime retained is the authority the parent
 * side verifies the returned bytes against, so the marker proves nothing.
 */
export function childReturnMarker(format: "full" | "inline" = "full"): string {
  return format === "inline"
    ? "finished subagent"
    : `${MARK_TOP}  finished subagent`;
}

/**
 * Extracts and removes child-return markers before provider dispatch.
 * Records each structured completion leaf separately; every leaf is then
 * verified against the child returns the runtime durably crossed, so one
 * genuine return cannot cover a sibling return.
 *
 * A carrier this cannot read is replaced by `WITHHELD_CHILD_RETURN` where it
 * stood, and the rest of the body is still stripped: one bad return never
 * fails the request, which the client re-sends with every later turn.
 */
export function collectAndStripChildReturns(
  body: unknown,
  options: {
    openCodeBackgroundReturns?: boolean;
    codexMailboxReturns?: boolean;
    /** Copilot CLI reads a finished background agent with `read_agent`. */
    copilotAgentReports?: boolean;
    grokSubagentReturns?: boolean;
    /** Internal recursion guard for the native memory extractor's transcript. */
    grokDurableHistory?: false;
  } = {},
): CollectedChildReturns {
  const collected: CollectedChildReturns = {
    completions: [],
    transcripts: [],
    withheld: [],
  };
  let nextDeferredTaskResultSlot = 0;
  const claimDeferredTaskResultSlot = (): number =>
    nextDeferredTaskResultSlot++;
  // A transcript's command tasks. The caller knows the transcript's leaf.
  const commandTasks: string[] = [];
  const nativeResultCallIds = collectNativeResultCallIds(
    body,
    options.grokSubagentReturns
      ? GROK_COMPLETION_TOOLS
      : options.copilotAgentReports
        ? COPILOT_REPORT_TOOLS
        : undefined,
  );
  // Conflicting reads leave no report attributable to its child: every
  // native result site is withheld instead.
  let copilotReadAgentIds = new Map<string, string>();
  let copilotReadsConflict = false;
  if (options.copilotAgentReports) {
    try {
      copilotReadAgentIds = collectCopilotReadAgentIds(body);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      copilotReadsConflict = true;
    }
  }
  if (options.codexMailboxReturns) {
    collectCodexMailboxReturns(body, collected);
  }

  // Rewrites one slot of the body in place. A carrier it cannot read becomes
  // the notice, and what the slot's subtree recorded goes with it.
  const visit = (
    parent: Record<string, unknown> | unknown[],
    key: string | number,
    context: WalkContext,
  ): void => {
    const container = parent as Record<string | number, unknown>;
    const original = container[key];
    const leaf: Leaf = {
      withhold: () => {
        container[key] = WITHHELD_CHILD_RETURN;
      },
      restore: () => {
        container[key] = original;
      },
    };
    const recorded = {
      completions: collected.completions.length,
      transcripts: commandTasks.length,
      withheld: collected.withheld.length,
      deferredSlots: nextDeferredTaskResultSlot,
    };
    try {
      container[key] = rewrite(original, { ...context, leaf });
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      collected.completions.length = recorded.completions;
      commandTasks.length = recorded.transcripts;
      collected.withheld.length = recorded.withheld;
      nextDeferredTaskResultSlot = recorded.deferredSlots;
      leaf.withhold();
      collected.withheld.push({ reason: error.message, restore: leaf.restore });
    }
  };
  const rewrite = (value: unknown, context: WalkContext): unknown => {
    if (typeof value === "string") {
      if (copilotReadsConflict && context.nativeResultSite)
        throw new ApiError(
          400,
          "OpenAPPA received conflicting Copilot agent reads",
        );
      if (options.grokSubagentReturns && !context.assistantOrigin) {
        const history = parseGrokDurableHistory(value);
        if (history) {
          if (options.grokDurableHistory === false)
            throw new ApiError(
              409,
              "OpenAPPA withheld a nested Grok memory transcript.",
            );
          // Decode before scanning: escaped examples are not live envelopes,
          // while actual child outputs still require the retained crossing.
          // The transcript is serialized back into this one leaf, so whatever
          // it carries is withheld or restored with this leaf.
          const nested = collectAndStripChildReturns(
            { messages: history.messages },
            { ...options, grokDurableHistory: false },
          );
          for (const completion of nested.completions)
            collected.completions.push({
              ...completion,
              withhold: context.leaf.withhold,
            });
          const tasks = nested.transcripts.flatMap(
            (transcript) => transcript.commandTasks,
          );
          if (tasks.length > 0)
            collected.transcripts.push({
              commandTasks: tasks,
              withhold: context.leaf.withhold,
            });
          for (const { reason } of nested.withheld)
            collected.withheld.push({ reason, restore: context.leaf.restore });
          return history.serialize();
        }
      }
      if (options.grokSubagentReturns && !context.assistantOrigin) {
        const convert = (text: string): string | undefined => {
          // A background command's output is no child's: alone it stays as the
          // client sent it, and beside a subagent's it is left out.
          const tasks = grokChildOutputs(text) ?? [];
          const outputs = tasks.flatMap((output) =>
            output.kind === "subagent" ? [output] : [],
          );
          // A live result's tasks are checked beside its call; a transcript's
          // results have no call to check them by.
          if (options.grokDurableHistory === false)
            for (const task of tasks)
              if (task.kind !== "subagent") commandTasks.push(task.id);
          if (outputs.length === 0) return undefined;
          return JSON.stringify({
            status: Object.fromEntries(
              outputs.map((output) => {
                if (output.status !== "completed")
                  return [output.id, { state: output.status }];
                const nested = { ...context, childNativeId: output.id };
                const parsed = stripMarker(output.value ?? "", nested);
                recordCompletion(parsed, nested, collected);
                return [output.id, { completed: parsed.value }];
              }),
            ),
          });
        };
        // Command and missing-task output is no child's, so a marker phrase
        // that external content printed in it is never read as a return.
        let commandOutput = false;
        if (context.nativeResultSite) {
          const converted = convert(value);
          if (converted !== undefined) return converted;
          commandOutput = (grokChildOutputs(value)?.length ?? 0) > 0;
        }
        // Native completions can also arrive beside an unrelated tool result,
        // or in an idle auto-wake prompt. Check those bytes at the same boundary.
        const rewritten = value.replace(
          /<system-reminder>\n?([\s\S]*?)<\/system-reminder>/g,
          (block, inside: string) => {
            if (
              !/^(?:Background subagent |While you were idle, \d+ background subagents? completed:)/.test(
                inside,
              )
            )
              return block;
            const start = inside.search(/=== (?:Task |Multi-wait \()/);
            if (start < 0)
              throw new ApiError(
                409,
                "OpenAPPA withheld an incomplete Grok child notification.",
              );
            const converted = convert(inside.slice(start).trimEnd());
            if (!converted)
              throw new ApiError(
                409,
                "OpenAPPA withheld an invalid Grok child notification.",
              );
            return `<system-reminder>\n${converted}\n</system-reminder>`;
          },
        );
        if (
          (context.toolResultEnvelope || value.includes("<system-reminder>")) &&
          (rewritten.includes("<subagent_result>") ||
            rewritten.includes("<subagent_meta>"))
        )
          throw new ApiError(
            409,
            "OpenAPPA withheld an unrecognized Grok child notification.",
          );
        if (rewritten !== value || commandOutput) return rewritten;
      }
      // OpenCode and Kilo Code acknowledge a background launch in the task's
      // own framing, and Kilo Code wraps the notice in <task_result>. The
      // acknowledgement returns nothing, so it stays as the client sent it
      // and its state still says so. One that carries a return marker is
      // read as a return.
      if (
        options.openCodeBackgroundReturns &&
        context.nativeResultSite &&
        isOpenCodeBackgroundLaunch(value) &&
        !hasMarker(value)
      ) {
        return value;
      }
      if (
        context.nativeResultSite &&
        isOpenCodeBackgroundCompletion(value) &&
        !isCompleteTaskResultFraming(value)
      ) {
        throw new ApiError(
          409,
          "OpenAPPA withheld a malformed child completion",
        );
      }
      const parsedJson = context.nativeResultSite
        ? jsonContainer(value)
        : undefined;
      if (parsedJson !== undefined) {
        const record = asRecord(parsedJson);
        const status = asRecord(record?.status);
        const canonical = status
          ? canonicalizeStatus(status, context, collected)
          : undefined;
        if (canonical) {
          return JSON.stringify({ status: canonical });
        }
      }

      let rewritten = value;
      if (
        isStandaloneEnvelope(value, TASK_NOTIFICATION) ||
        (context.nativeResultSite &&
          startsWithEnvelope(value, TASK_NOTIFICATION))
      ) {
        rewritten = replaceTaskNotifications(value, context, collected);
      } else if (
        !context.assistantOrigin &&
        hasSystemReminderTaskNotification(value)
      ) {
        rewritten = replaceSystemReminderTaskNotifications(
          value,
          context,
          collected,
        );
      } else if (
        isStandaloneEnvelope(value, SUBAGENT_NOTIFICATION) ||
        (context.nativeResultSite &&
          startsWithEnvelope(value, SUBAGENT_NOTIFICATION))
      ) {
        rewritten = replaceSubagentNotifications(value, context, collected);
      } else if (
        options.copilotAgentReports &&
        context.nativeResultSite &&
        COPILOT_AGENT_REPORT.test(value)
      ) {
        rewritten = replaceCopilotAgentReport(value, context, collected);
      } else if (
        context.nativeResultSite &&
        isCompleteTaskResultFraming(value)
      ) {
        rewritten = replaceTaskResults(
          value,
          context,
          collected,
          claimDeferredTaskResultSlot,
        );
      } else if (context.nativeResultSite && isKimiCodeAgentResult(value)) {
        rewritten = replaceKimiCodeAgentResult(value, context, collected);
      } else if (context.nativeResultSite) {
        rewritten = replaceAgentReport(value, context, collected);
      }
      if (rewritten !== value) return rewritten;
      if (!context.nativeResultSite && !context.assistantOrigin) return value;
      const parsed = stripMarker(value, context);
      if (!parsed.marker) return value;
      // An assistant-authored marker echoes this session's own return; it is
      // recorded so the verifier can check it against the retained crossing.
      recordCompletion(parsed, context, collected);
      return parsed.value;
    }
    if (Array.isArray(value)) {
      for (let index = 0; index < value.length; index += 1)
        visit(value, index, { ...context, topLevel: false });
      return value;
    }
    const record = asRecord(value);
    if (!record) return value;

    const assistantOrigin =
      context.assistantOrigin || record.role === "assistant";
    const currentIsToolResultEnvelope = isToolResultEnvelope(record);
    const toolResultEnvelope =
      context.toolResultEnvelope || currentIsToolResultEnvelope;
    const envelopeId =
      stringField(record.tool_use_id) ??
      stringField(record.tool_call_id) ??
      stringField(record.call_id) ??
      stringField(record.id) ??
      context.envelopeId;
    const nativeResultSite =
      context.nativeResultSite ||
      (toolResultEnvelope === true &&
        envelopeId !== undefined &&
        nativeResultCallIds.has(normalizeCallId(envelopeId) ?? envelopeId));
    const childNativeId =
      stringField(record["task-id"]) ??
      taskIdIn(record) ??
      context.childNativeId;
    const copilotReadAgentId = envelopeId
      ? copilotReadAgentIds.get(normalizeCallId(envelopeId) ?? envelopeId)
      : undefined;
    const nested: WalkContext = {
      ...context,
      topLevel: false,
      assistantOrigin,
      toolResultEnvelope,
      nativeResultSite,
      ...(envelopeId ? { envelopeId } : {}),
      ...(childNativeId ? { childNativeId } : {}),
      ...(copilotReadAgentId ? { copilotReadAgentId } : {}),
    };

    const status =
      nativeResultSite &&
      !context.syntheticUserReturn &&
      !isToolResultEnvelope(record)
        ? asRecord(record.status)
        : undefined;
    const canonicalStatus = status
      ? canonicalizeStatus(status, nested, collected)
      : undefined;
    if (canonicalStatus) {
      for (const key of Object.keys(record)) delete record[key];
      record.status = canonicalStatus;
      return record;
    }

    for (const [key, entry] of Object.entries(record)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        continue;
      }
      const entryContext: WalkContext = {
        ...nested,
        nativeResultSite:
          nativeResultSite &&
          (!currentIsToolResultEnvelope ||
            key === "content" ||
            key === "output"),
        // Responses API `output` holds assistant-authored history even though
        // its message objects do not always repeat a role.
        assistantOrigin:
          assistantOrigin || (context.topLevel === true && key === "output"),
      };
      if (
        key === "content" &&
        record.role === "user" &&
        options.openCodeBackgroundReturns
      ) {
        const visitPart = (
          parent: Record<string, unknown> | unknown[],
          slot: string | number,
        ) => {
          const part = (parent as Record<string | number, unknown>)[slot];
          visit(parent, slot, {
            ...entryContext,
            nativeResultSite: isOpenCodeBackgroundCompletion(
              typeof part === "string" ? part : asRecord(part)?.text,
            ),
            syntheticUserReturn: true,
          });
        };
        if (Array.isArray(entry))
          for (let index = 0; index < entry.length; index += 1)
            visitPart(entry, index);
        else visitPart(record, key);
      } else {
        visit(record, key, entryContext);
      }
    }
    return value;
  };

  rewrite(body, DEFAULT_CONTEXT);
  if (commandTasks.length > 0)
    collected.transcripts.push({ commandTasks, withhold: () => {} });
  return collected;
}

/**
 * The text without the display marker that follows a crossed child return.
 * The marker carries no authority, so text that is not a well-formed carrier
 * comes back unchanged.
 */
export function withoutChildReturnMarker(value: string): string {
  try {
    return stripMarker(value, DEFAULT_CONTEXT).value;
  } catch {
    return value;
  }
}

// === Marker parsing ===

/** The body slot a walk is rewriting. */
type Leaf = { withhold: () => void; restore: () => void };

type WalkContext = {
  leaf: Leaf;
  childNativeId?: string;
  spawnCallId?: string;
  envelopeId?: string;
  assistantOrigin: boolean;
  toolResultEnvelope: boolean;
  nativeResultSite: boolean;
  syntheticUserReturn?: boolean;
  topLevel?: boolean;
  copilotReadAgentId?: string;
  replayIdentity?: AppaChildReturnCompletion["replayIdentity"];
  deferredTaskResultSlot?: number;
};

type ParsedMarkerValue = {
  value: string;
  marker?: { childNativeId?: string };
};

type NativeEnvelope = { open: string; close: string };

const DEFAULT_CONTEXT: WalkContext = {
  leaf: { withhold: () => {}, restore: () => {} },
  assistantOrigin: false,
  toolResultEnvelope: false,
  nativeResultSite: false,
  topLevel: true,
};
const TASK_NOTIFICATION: NativeEnvelope = {
  open: "<task-notification>",
  close: "</task-notification>",
};
const SUBAGENT_NOTIFICATION: NativeEnvelope = {
  open: "<subagent_notification>",
  close: "</subagent_notification>",
};
const MARK_TOP = "▄█▄▄▄█▄";
const MARK_BOTTOM = "██▄█▄██";
// Markers minted before the display code was dropped still carry one.
const MARKER_CODE = "[0-9A-HJKMNP-TV-Z]{3}-[0-9A-HJKMNP-TV-Z]{4}";
const MARKER_PHRASE =
  "(?:finished subagent|finished protected subagent|protected subagent session|protected subagent return|protected delegated return)";
// Inspects indentation only at line starts to keep text scanning linear.
const MARKER = new RegExp(
  `(?:^|(?<=\\n))[\\t ]*(?:${MARK_TOP}(?:(?:\\r?\\n|[\\t ]{1,8})${MARK_BOTTOM})?[\\t ]{1,8})?${MARKER_PHRASE}(?:[\\t ]+(?:([A-Za-z0-9_:-]{1,512})[\\t ]+)?${MARKER_CODE}(?![0-9A-HJKMNP-TV-Z]))?[\\t ]*(?=\\r?\\n|$)`,
  "gm",
);
const MAX_SCAN_BYTES = 8 * 1024 * 1024;
const GROK_COMPLETION_TOOLS = new Set([
  "spawn_subagent",
  "get_command_or_subagent_output",
]);

/**
 * Strips the proxy's marker, the last one in the value: the proxy appends it
 * after the child's bytes. Marker-like text anywhere else is the child's own
 * and stays in the value, which the durable crossing check then verifies.
 */
function stripMarker(value: string, context: WalkContext): ParsedMarkerValue {
  if (Buffer.byteLength(value, "utf8") > MAX_SCAN_BYTES) {
    if (!hasMarker(value)) return { value };
    throw new ApiError(400, "OpenAPPA child-return carrier exceeds its limit");
  }

  // A complete child reply can carry its trajectory proof before the return
  // marker. That proof is transport metadata. It is not part of the admitted
  // value and is not lineage evidence for the parent.
  const returnValue = stripChildTrajectoryReferences(
    stripChildTrajectoryReceipts(value).text,
  ).text;
  const match = [...returnValue.matchAll(MARKER)].at(-1);
  if (!match) return { value: returnValue };
  const matchStart = match.index ?? 0;
  const markerStart = markerSeparatorStart(returnValue, matchStart);
  const markerEnd = matchStart + match[0].length;
  const stripped = `${returnValue.slice(0, markerStart)}${returnValue.slice(markerEnd)}`;
  const childNativeId = match[1] ?? context.childNativeId;
  return {
    value: stripped,
    marker: childNativeId ? { childNativeId } : {},
  };
}

const SYSTEM_REMINDER = {
  open: "<system-reminder>",
  close: "</system-reminder>",
} as const;

function hasSystemReminderTaskNotification(value: string): boolean {
  let cursor = 0;
  while (true) {
    const start = value.indexOf(SYSTEM_REMINDER.open, cursor);
    if (start === -1) return false;
    const contentStart = start + SYSTEM_REMINDER.open.length;
    const end = value.indexOf(SYSTEM_REMINDER.close, contentStart);
    if (end === -1) return false;
    const taskOpen = value.indexOf(TASK_NOTIFICATION.open, contentStart);
    if (taskOpen !== -1 && taskOpen < end) {
      const taskClose = value.indexOf(
        TASK_NOTIFICATION.close,
        taskOpen + TASK_NOTIFICATION.open.length,
      );
      if (taskClose !== -1 && taskClose < end) {
        return true;
      }
    }
    cursor = end + SYSTEM_REMINDER.close.length;
  }
}

function replaceSystemReminderTaskNotifications(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
): string {
  let cursor = 0;
  let changed = false;
  const parts: string[] = [];
  while (true) {
    const start = value.indexOf(SYSTEM_REMINDER.open, cursor);
    if (start === -1) break;
    const contentStart = start + SYSTEM_REMINDER.open.length;
    const end = value.indexOf(SYSTEM_REMINDER.close, contentStart);
    if (end === -1) break;
    const after = end + SYSTEM_REMINDER.close.length;
    const inside = value.slice(contentStart, end);
    if (!inside.includes(TASK_NOTIFICATION.open)) {
      parts.push(value.slice(cursor, after));
      cursor = after;
      continue;
    }
    const rewritten = replaceTaskNotifications(
      inside,
      context,
      collected,
      true,
    );
    if (rewritten === inside) {
      parts.push(value.slice(cursor, after));
    } else {
      changed = true;
      parts.push(
        value.slice(cursor, start),
        SYSTEM_REMINDER.open,
        rewritten,
        SYSTEM_REMINDER.close,
      );
    }
    cursor = after;
  }
  if (!changed) return value;
  parts.push(value.slice(cursor));
  return parts.join("");
}

function replaceTaskNotifications(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
  preserveSurrounding = false,
): string {
  const { open, close } = TASK_NOTIFICATION;
  let cursor = 0;
  let replaced = false;
  const canonical: string[] = [];
  const parts: string[] = [];
  while (true) {
    const start = value.indexOf(open, cursor);
    if (start === -1) break;
    const end = value.indexOf(close, start + open.length);
    if (end === -1) {
      throw new ApiError(
        400,
        "OpenAPPA received a malformed task notification",
      );
    }
    const after = end + close.length;
    const block = value.slice(start, after);
    if (preserveSurrounding) parts.push(value.slice(cursor, start));
    if (block.includes("<status>completed</status>")) {
      const resultOpen = "<result>";
      const resultClose = "</result>";
      const resultStart = block.indexOf(resultOpen);
      const resultEnd = block.indexOf(
        resultClose,
        resultStart + resultOpen.length,
      );
      const duplicate = block.indexOf(
        resultOpen,
        resultStart + resultOpen.length,
      );
      if (resultStart === -1 || resultEnd === -1 || duplicate !== -1) {
        throw new ApiError(
          400,
          "OpenAPPA received a malformed task notification",
        );
      }
      const taskId = tagValue(block, "task-id");
      const toolUseId = tagValue(block, "tool-use-id");
      if (
        !isBoundedNativeMetadata(taskId) ||
        (toolUseId !== undefined && !isWireCallId(toolUseId))
      ) {
        throw new ApiError(
          400,
          "OpenAPPA received invalid task notification metadata",
        );
      }
      const taskContext: WalkContext = {
        ...context,
        childNativeId: taskId,
        spawnCallId: toolUseId ?? context.spawnCallId,
        envelopeId: context.envelopeId ?? toolUseId,
      };
      const result = block.slice(resultStart + resultOpen.length, resultEnd);
      if (isSubagentHandbackPointerResult(result, taskId)) {
        const canonicalBlock = [
          open,
          `<task-id>${taskId}</task-id>`,
          ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
          "<status>completed</status>",
          `<result>${result.trim()}</result>`,
          close,
        ].join("\n");
        canonical.push(canonicalBlock);
        if (preserveSurrounding) parts.push(canonicalBlock);
        replaced = true;
        cursor = after;
        continue;
      }
      const parsed = stripMarker(result, taskContext);
      recordCompletion(parsed, taskContext, collected);
      const canonicalBlock = [
        open,
        `<task-id>${taskId}</task-id>`,
        ...(toolUseId ? [`<tool-use-id>${toolUseId}</tool-use-id>`] : []),
        "<status>completed</status>",
        `<result>${parsed.value}</result>`,
        close,
      ].join("\n");
      canonical.push(canonicalBlock);
      if (preserveSurrounding) parts.push(canonicalBlock);
      replaced = true;
    } else if (preserveSurrounding) {
      parts.push(block);
    }
    cursor = after;
  }
  if (cursor === 0 || !replaced) return value;
  if (preserveSurrounding) {
    parts.push(value.slice(cursor));
    return parts.join("");
  }
  return canonical.join("\n");
}

function replaceTaskResults(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
  claimDeferredTaskResultSlot: () => number,
): string {
  const open = "<task_result>";
  const close = "</task_result>";
  let cursor = 0;
  const canonical: string[] = [];
  while (true) {
    const start = value.indexOf(open, cursor);
    if (start === -1) break;
    const end = value.indexOf(close, start + open.length);
    if (end === -1) {
      throw new ApiError(400, "OpenAPPA received a malformed task result");
    }
    const taskId = taskElementId(value.slice(cursor, start));
    if (taskId !== undefined && !isBoundedNativeMetadata(taskId)) {
      throw new ApiError(400, "OpenAPPA received invalid task result metadata");
    }
    const taskContext: WalkContext = {
      ...context,
      childNativeId: taskId ?? context.childNativeId,
    };
    // OpenCode adds one newline on either side of the child's actual text.
    const framed = /^<task\b[^>]*>/.test(value.slice(0, start).trim());
    const result = framed
      ? value
          .slice(start + open.length, end)
          .replace(/^\r?\n/, "")
          .replace(/\r?\n$/, "")
      : value.slice(start + open.length, end);
    const parsed = stripMarker(result, taskContext);
    const slotContext: WalkContext =
      !taskContext.assistantOrigin &&
      parsed.value.trim() === DEFERRED_CHILD_REPLY
        ? {
            ...taskContext,
            deferredTaskResultSlot: claimDeferredTaskResultSlot(),
          }
        : taskContext;
    recordCompletion(parsed, slotContext, collected);
    canonical.push(`${open}${parsed.value}${close}`);
    cursor = end + close.length;
  }
  if (cursor === 0) return value;
  return canonical.join("\n");
}

function replaceSubagentNotifications(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
): string {
  const { open, close } = SUBAGENT_NOTIFICATION;
  let cursor = 0;
  const canonical: string[] = [];
  while (true) {
    const start = value.indexOf(open, cursor);
    if (start === -1) break;
    const end = value.indexOf(close, start + open.length);
    if (end === -1) {
      throw new ApiError(
        400,
        "OpenAPPA received a malformed subagent notification",
      );
    }
    const inside = value.slice(start + open.length, end);
    const parsedJson = tryParseJson(inside.trim());
    const object = asRecord(parsedJson);
    const status = asRecord(object?.status);
    const completed =
      status && typeof status.completed === "string"
        ? status.completed
        : undefined;
    if (object && status && completed !== undefined) {
      const agentPath = optionalBoundedMetadata(object.agent_path);
      const agentId = optionalBoundedMetadata(object.agent_id);
      const echoedCallId =
        object.tool_use_id ?? object["tool-use-id"] ?? object.call_id;
      const toolUseId = isWireCallId(echoedCallId) ? echoedCallId : undefined;
      if (
        hasInvalidMetadata(object.agent_path, agentPath) ||
        hasInvalidMetadata(object.agent_id, agentId) ||
        hasInvalidMetadata(echoedCallId, toolUseId)
      ) {
        throw new ApiError(
          400,
          "OpenAPPA received invalid subagent notification metadata",
        );
      }
      const childContext: WalkContext = {
        ...context,
        childNativeId: agentPath ?? agentId ?? context.childNativeId,
        spawnCallId: toolUseId ?? context.spawnCallId,
        envelopeId: context.envelopeId ?? toolUseId,
      };
      const parsed = stripMarker(completed, childContext);
      recordCompletion(parsed, childContext, collected);
      const admitted: Record<string, unknown> = {};
      if (agentPath) admitted.agent_path = agentPath;
      else if (agentId) admitted.agent_id = agentId;
      if (toolUseId) admitted.tool_use_id = toolUseId;
      admitted.status = { completed: parsed.value };
      canonical.push(`${open}\n${JSON.stringify(admitted)}\n${close}`);
    } else if (hasMarker(inside)) {
      throw new ApiError(
        400,
        "OpenAPPA received a malformed subagent notification",
      );
    }
    cursor = end + close.length;
  }
  if (cursor === 0 || canonical.length === 0) return value;
  return canonical.join("\n");
}

/**
 * Copilot CLI's report of a finished background agent, as its `read_agent`
 * returns it: a status line, then each turn the agent finished, as
 * `[Turn <n>]` and the text that turn returned. A turn that crossed through
 * this proxy ends with the return marker; each is read as its own return,
 * and the status line stays as it came. Copilot's subagents report no id of
 * their own, so the agent id in the status line names nothing the runtime
 * knows and is not read as the child's id.
 */
function replaceCopilotAgentReport(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
): string {
  if (!hasMarker(value) && !value.includes(DEFERRED_CHILD_REPLY)) return value;
  const turns = [...value.matchAll(COPILOT_REPORT_TURN)];
  if (turns.length === 0) {
    throw new ApiError(400, "OpenAPPA received a malformed agent report");
  }
  // A read's arguments and its report must name the same child. Copilot's
  // child requests carry no native id, so this is only a replay coordinate;
  // the verifier still resolves it against a unique retained crossing.
  const childId = context.copilotReadAgentId;
  const reportChildId = value
    .slice(0, turns[0].index)
    .match(/\bagent_id: ([^,\s]+)(?:,|$)/)?.[1];
  if (childId && reportChildId !== childId) {
    throw new ApiError(
      400,
      "OpenAPPA received a Copilot agent report for a different child",
    );
  }
  const seenTurns = new Set<number>();
  const parts = [value.slice(0, turns[0].index)];
  turns.forEach((turn, index) => {
    const turnNumber = Number(turn[1]);
    if (!Number.isSafeInteger(turnNumber) || seenTurns.has(turnNumber)) {
      throw new ApiError(400, "OpenAPPA received a malformed agent report");
    }
    seenTurns.add(turnNumber);
    const start = (turn.index ?? 0) + turn[0].length;
    const end = turns[index + 1]?.index ?? value.length;
    const turnContext = {
      ...context,
      ...(childId ? { replayIdentity: { childId, turn: turnNumber } } : {}),
    };
    const parsed = stripMarker(value.slice(start, end), turnContext);
    if (parsed.marker || parsed.value.trim() === DEFERRED_CHILD_REPLY) {
      recordCompletion(
        parsed.marker ? parsed : { value: parsed.value.trim() },
        turnContext,
        collected,
      );
    }
    parts.push(turn[0], parsed.value);
  });
  return parts.join("");
}

/**
 * Kimi Code's result of a foreground Agent call: an optional `Wall time` line,
 * the subagent's id, type and stop, then the subagent's last message under
 * `[summary]`, then a resume hint and an optional next step.
 */
function isKimiCodeAgentResult(value: string): boolean {
  return KIMI_CODE_AGENT_RESULT.test(value) && value.includes(KIMI_SUMMARY);
}

/**
 * Reads the returned message out of Kimi Code's Agent result. The parent
 * receives only the admitted message; Kimi Code's framing names a subagent the
 * parent cannot resume under Guardrails.
 */
function replaceKimiCodeAgentResult(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
): string {
  if (!hasMarker(value) && !value.includes(DEFERRED_CHILD_REPLY)) return value;
  // Stripping the child's trajectory receipt can take the line break after
  // the heading with it.
  let start = value.indexOf(KIMI_SUMMARY) + KIMI_SUMMARY.length;
  if (value[start] === "\n") start += 1;
  const end = value.lastIndexOf(KIMI_RESUME_HINT);
  const report = value.slice(start, end > start ? end : value.length);
  const parsed = stripMarker(report, context);
  const normalized = parsed.marker ? parsed : { value: parsed.value.trim() };
  recordCompletion(normalized, context, collected);
  return normalized.value;
}

function replaceAgentReport(
  value: string,
  context: WalkContext,
  collected: CollectedChildReturns,
): string {
  if (!hasMarker(value) && !value.includes(DEFERRED_CHILD_REPLY)) return value;
  const marker = value.includes("The report follows:\r\n")
    ? "The report follows:\r\n"
    : value.includes("The report follows:\n")
      ? "The report follows:\n"
      : undefined;
  if (!marker) return value;
  const markerAt = value.indexOf(marker);
  const contentAt = markerAt + marker.length;
  const agentMessageEnd = value.indexOf("</agent-message>", contentAt);
  const contentEnd = agentMessageEnd === -1 ? value.length : agentMessageEnd;
  const content = value.slice(contentAt, contentEnd);
  const lines = content.split("\n");
  const metadataAt = lines.findIndex(
    (line) =>
      /^\s*agentId:\s*[a-zA-Z0-9_:-]+/.test(line) || line.startsWith("<usage>"),
  );
  const reportLines = metadataAt === -1 ? lines : lines.slice(0, metadataAt);
  const report = reportLines
    .map((line) => (line.startsWith("  ") ? line.slice(2) : line))
    .join("\n");
  const childNativeId =
    agentMessageSender(value) ??
    value.match(/agentId:\s*([a-zA-Z0-9_:-]+)/)?.[1] ??
    context.childNativeId;
  if (childNativeId && !isBoundedNativeMetadata(childNativeId)) {
    throw new ApiError(400, "OpenAPPA received invalid agent report metadata");
  }
  const childContext: WalkContext = {
    ...context,
    ...(childNativeId ? { childNativeId } : {}),
  };
  const parsed = stripMarker(report, childContext);
  recordCompletion(parsed, childContext, collected);
  return parsed.value;
}

function canonicalizeStatus(
  status: Record<string, unknown>,
  context: WalkContext,
  collected: CollectedChildReturns,
): Record<string, unknown> | undefined {
  if (typeof status.completed === "string") {
    const parsed = stripMarker(status.completed, context);
    recordCompletion(parsed, context, collected);
    return { completed: parsed.value };
  }

  const canonical: Record<string, unknown> = {};
  for (const [childNativeId, entry] of Object.entries(status)) {
    const child = asRecord(entry);
    if (!child || typeof child.completed !== "string") continue;
    if (!isBoundedNativeMetadata(childNativeId)) {
      throw new ApiError(
        400,
        "OpenAPPA received invalid completed child metadata",
      );
    }
    const childContext = { ...context, childNativeId };
    const parsed = stripMarker(child.completed, childContext);
    recordCompletion(parsed, childContext, collected);
    canonical[childNativeId] = { completed: parsed.value };
  }
  return Object.keys(canonical).length > 0 ? canonical : undefined;
}

function recordCompletion(
  parsed: ParsedMarkerValue,
  context: WalkContext,
  collected: CollectedChildReturns,
): void {
  collected.completions.push({
    value: parsed.value,
    ...((parsed.marker?.childNativeId ?? context.childNativeId)
      ? { childNativeId: parsed.marker?.childNativeId ?? context.childNativeId }
      : {}),
    ...(context.spawnCallId ? { spawnCallId: context.spawnCallId } : {}),
    ...(context.envelopeId ? { envelopeId: context.envelopeId } : {}),
    assistantOrigin: context.assistantOrigin,
    ...(context.replayIdentity
      ? { replayIdentity: context.replayIdentity }
      : {}),
    ...(context.deferredTaskResultSlot !== undefined
      ? { deferredTaskResultSlot: context.deferredTaskResultSlot }
      : {}),
    withhold: context.leaf.withhold,
  });
}

function markerSeparatorStart(value: string, matchStart: number): number {
  let start = matchStart;
  while (start > 0 && isHorizontalWhitespace(value[start - 1])) start -= 1;
  for (let count = 0; count < 2; count += 1) {
    if (start === 0 || value[start - 1] !== "\n") break;
    start -= 1;
    if (start > 0 && value[start - 1] === "\r") start -= 1;
  }
  return start;
}

function hasMarker(value: string): boolean {
  if (value.includes(MARK_TOP) || value.includes(MARK_BOTTOM)) {
    return true;
  }
  const intro = new RegExp(
    `(?:^|\\r?\\n)[\\t ]*${MARKER_PHRASE}(?:[\\t ]|$)`,
    "m",
  );
  return intro.test(value);
}

function isHorizontalWhitespace(value: string | undefined): boolean {
  return value === " " || value === "\t";
}

function jsonContainer(value: string): unknown | undefined {
  const first = value.trimStart()[0];
  return first === "{" || first === "[" ? tryParseJson(value) : undefined;
}

function normalizeCallId(value: string | null | undefined): string | undefined {
  if (!value) return undefined;
  return parseTrajectoryStamp(value)?.callId ?? value;
}

// === Shape helpers ===

function collectCodexMailboxReturns(
  body: unknown,
  collected: CollectedChildReturns,
): void {
  const input = asRecord(body)?.input;
  if (!Array.isArray(input)) return;
  const spawnIds = new Set<string>();
  for (const value of input) {
    const item = asRecord(value);
    const id = normalizeCallId(stringField(item?.call_id));
    if (
      item?.type === "function_call" &&
      item.name === "spawn_agent" &&
      item.namespace === "collaboration" &&
      id
    )
      spawnIds.add(id);
  }
  const taskCalls = new Map<string, string | null>();
  for (const value of input) {
    const item = asRecord(value);
    const id = normalizeCallId(stringField(item?.call_id));
    if (item?.type !== "function_call_output" || !id || !spawnIds.has(id))
      continue;
    const output =
      typeof item.output === "string"
        ? asRecord(tryParseJson(item.output))
        : asRecord(item.output);
    const task = output?.task_name;
    if (!isBoundedNativeMetadata(task)) continue;
    taskCalls.set(
      task,
      taskCalls.has(task) && taskCalls.get(task) !== id ? null : id,
    );
  }
  for (const value of input) {
    const item = asRecord(value);
    if (item?.type !== "agent_message") continue;
    const content = item.content;
    const leaf: Leaf = {
      withhold: () => {
        item.content = [{ type: "input_text", text: WITHHELD_CHILD_RETURN }];
      },
      restore: () => {
        item.content = content;
      },
    };
    try {
      collectCodexMailboxMessage(item, taskCalls, collected, leaf);
    } catch (error) {
      if (!(error instanceof ApiError)) throw error;
      leaf.withhold();
      collected.withheld.push({ reason: error.message, restore: leaf.restore });
    }
  }
}

/** Reads one mailbox message. A message it refuses is not changed. */
function collectCodexMailboxMessage(
  item: Record<string, unknown>,
  taskCalls: Map<string, string | null>,
  collected: CollectedChildReturns,
  leaf: Leaf,
): void {
  const { author, recipient } = item;
  const parts = Array.isArray(item.content) ? item.content : [];
  const first = asRecord(parts[0]);
  const text =
    first?.type === "input_text" ? stringField(first.text) : undefined;
  const kind = text?.match(/^Message Type: ([A-Z_]+)\r?\n/)?.[1];
  // A message between agents is not a return. In a governed session the
  // proxy admits it against the runtime's record of its sender's send, and
  // hides it when there is none; elsewhere it is not read.
  if (kind === "MESSAGE") return;
  if (
    !text ||
    !isBoundedNativeMetadata(author) ||
    !isBoundedNativeMetadata(recipient) ||
    (kind !== "NEW_TASK" && kind !== "FINAL_ANSWER")
  ) {
    throw new ApiError(
      409,
      "OpenAPPA withheld an unsupported Codex mailbox message",
    );
  }
  const header = ["\n", "\r\n"]
    .map((newline) =>
      [
        `Message Type: ${kind}`,
        `Task name: ${recipient}`,
        `Sender: ${author}`,
        "Payload:",
        "",
      ].join(newline),
    )
    .find((prefix) => text.startsWith(prefix));
  if (!header)
    throw new ApiError(
      409,
      "OpenAPPA withheld a malformed Codex mailbox message",
    );
  // NEW_TASK input is governed by the prepared fork and its delegation marker.
  if (kind === "NEW_TASK") {
    const payload = asRecord(parts[1]);
    if (
      text !== header ||
      parts.length !== 2 ||
      payload?.type !== "encrypted_content" ||
      typeof payload.encrypted_content !== "string" ||
      !payload.encrypted_content
    ) {
      throw new ApiError(
        409,
        "OpenAPPA withheld an unsupported Codex task payload",
      );
    }
    return;
  }
  if (
    parts.some(
      (part) =>
        asRecord(part)?.type !== "input_text" ||
        typeof asRecord(part)?.text !== "string",
    )
  ) {
    throw new ApiError(
      409,
      "OpenAPPA withheld an unsupported child completion payload",
    );
  }
  const spawnCallId = taskCalls.get(author);
  if (spawnCallId === null)
    throw new ApiError(409, "OpenAPPA withheld an ambiguous child completion");
  const id = stringField(item.id);
  if (id && !isBoundedNativeMetadata(id))
    throw new ApiError(
      409,
      "OpenAPPA withheld a malformed child completion id",
    );
  const context: WalkContext = {
    ...DEFAULT_CONTEXT,
    leaf,
    nativeResultSite: true,
    ...(spawnCallId ? { spawnCallId } : {}),
    ...(id ? { envelopeId: id } : {}),
  };
  const payload = parts
    .map((part) => String(asRecord(part)?.text))
    .join("")
    .slice(header.length);
  const parsed = stripMarker(payload, context);
  recordCompletion(parsed, context, collected);
  // Paths are display/correlation hints, not child IDs or return authority.
  // The plugin must match these exact bytes against a retained ChildEnd.
  for (const key of Object.keys(item)) delete item[key];
  Object.assign(item, {
    type: "agent_message",
    ...(id ? { id } : {}),
    author,
    recipient,
    content: [{ type: "input_text", text: header + parsed.value }],
  });
}

const KIMI_CODE_AGENT_RESULT =
  /^(?:Wall time: \d+(?:\.\d+)? seconds\n)?agent_id: agent-[A-Za-z0-9_-]{1,64}\nactual_subagent_type: [^\n]{1,128}\nstatus: completed\nstop_reason: [a-z_]{1,64}\n/;
const KIMI_SUMMARY = "\n\n[summary]";
const KIMI_RESUME_HINT = "\n\nresume_hint: ";
const NATIVE_COMPLETION_TOOLS = new Set([
  "Agent",
  "Task",
  "task",
  "wait_agent",
]);
const NATIVE_METADATA = /^[A-Za-z0-9_.:@/-]{1,512}$/;
/**
 * A tool-call id a client echoes in a notification: the characters of other
 * native metadata, with room for a trajectory stamp around an id that carries
 * a thought signature. Policy knows the call by its policy id.
 */
const WIRE_CALL_ID = /^[A-Za-z0-9_.:@/-]{1,16384}$/;
/** Copilot CLI's tool that reads what a background agent returned. */
const COPILOT_REPORT_TOOLS: ReadonlySet<string> = new Set(["read_agent"]);
/**
 * `read_agent`'s report of an agent that finished: idle, or completed. A
 * `running` or `cancelled` report carries no return. The Copilot CLI adapter
 * reads its results by the same pattern.
 */
export const COPILOT_AGENT_REPORT =
  /^Agent (?:is idle|completed|has completed)\b/;
const COPILOT_REPORT_TURN = /(?:^|\r?\n\r?\n)\[Turn (\d+)\]\r?\n/g;

/** Reads only native Responses read_agent calls, the wire Copilot supports. */
function collectCopilotReadAgentIds(body: unknown): Map<string, string> {
  const ids = new Map<string, string>();
  const input = asRecord(body)?.input;
  for (const value of Array.isArray(input) ? input : []) {
    const call = asRecord(value);
    if (
      call?.type !== "function_call" ||
      call.namespace !== undefined ||
      call.name !== "read_agent"
    )
      continue;
    const id = normalizeCallId(stringField(call.call_id));
    const args =
      typeof call.arguments === "string"
        ? asRecord(tryParseJson(call.arguments))
        : asRecord(call.arguments);
    const childId = args?.agent_id;
    if (!id || !isBoundedNativeMetadata(childId)) continue;
    if (ids.has(id) && ids.get(id) !== childId) {
      throw new ApiError(
        400,
        "OpenAPPA received conflicting Copilot agent reads",
      );
    }
    ids.set(id, childId);
  }
  return ids;
}

function collectNativeResultCallIds(
  body: unknown,
  moreTools?: ReadonlySet<string>,
): Set<string> {
  const ids = new Set<string>();
  const root = asRecord(body);
  for (const message of Array.isArray(root?.messages) ? root.messages : []) {
    const record = asRecord(message);
    if (record?.role !== "assistant") continue;
    for (const call of Array.isArray(record.tool_calls)
      ? record.tool_calls
      : []) {
      const toolCall = asRecord(call);
      const fn = asRecord(toolCall?.function);
      addNativeResultCallId(
        ids,
        stringField(toolCall?.id),
        stringField(fn?.name) ?? stringField(toolCall?.name),
        stringField(fn?.namespace) ?? stringField(toolCall?.namespace),
        moreTools,
      );
    }
    for (const block of Array.isArray(record.content) ? record.content : []) {
      const toolUse = asRecord(block);
      if (toolUse?.type !== "tool_use") continue;
      addNativeResultCallId(
        ids,
        stringField(toolUse.id),
        stringField(toolUse.name),
        stringField(toolUse.namespace),
        moreTools,
      );
    }
  }
  for (const key of ["input", "output"] as const) {
    for (const item of Array.isArray(root?.[key]) ? root[key] : []) {
      const call = asRecord(item);
      if (call?.type !== "function_call" && call?.type !== "custom_tool_call") {
        continue;
      }
      addNativeResultCallId(
        ids,
        stringField(call.call_id) ?? stringField(call.id),
        stringField(call.name),
        stringField(call.namespace),
        moreTools,
      );
    }
  }
  return ids;
}

function addNativeResultCallId(
  ids: Set<string>,
  callId: string | undefined,
  name: string | undefined,
  namespace: string | undefined,
  moreTools?: ReadonlySet<string>,
): void {
  if (!callId || !name || !isNativeToolNamespace(namespace)) return;
  const local = localNativeToolName(name);
  if (!NATIVE_COMPLETION_TOOLS.has(local) && moreTools?.has(local) !== true)
    return;
  ids.add(normalizeCallId(callId) ?? callId);
}

function isNativeToolNamespace(namespace: string | undefined): boolean {
  return (
    namespace === undefined ||
    namespace === "functions" ||
    namespace === "multi_agent_v1"
  );
}

function localNativeToolName(name: string): string {
  const withoutFunctions = name.startsWith("functions.")
    ? name.slice("functions.".length)
    : name;
  for (const prefix of [
    "host/claude-code/",
    "host/archestra/",
    "builtin:",
    "host/",
  ]) {
    if (withoutFunctions.startsWith(prefix)) {
      return withoutFunctions.slice(prefix.length);
    }
  }
  return withoutFunctions;
}

function isStandaloneEnvelope(
  value: string,
  envelope: NativeEnvelope,
): boolean {
  const trimmed = value.trim();
  return trimmed.startsWith(envelope.open) && trimmed.endsWith(envelope.close);
}

function startsWithEnvelope(value: string, envelope: NativeEnvelope): boolean {
  return value.trimStart().startsWith(envelope.open);
}

function isCompleteTaskResultFraming(value: string): boolean {
  const open = "<task_result>";
  const close = "</task_result>";
  const start = value.indexOf(open);
  const end = value.lastIndexOf(close);
  if (start === -1 || end < start) return false;
  const prefix = value.slice(0, start).trim();
  const suffix = value.slice(end + close.length).trim();
  const validPrefix =
    prefix === "" ||
    /^<task\b[^>]*>(?:\s*<summary>[\s\S]*?<\/summary>)?$/.test(prefix);
  return validPrefix && (suffix === "" || suffix === "</task>");
}

function isOpenCodeBackgroundLaunch(value: string): boolean {
  return /^\s*<task\b[^>]*\bstate\s*=\s*(["'])(?:running|pending|queued)\1[^>]*>/.test(
    value,
  );
}

function isOpenCodeBackgroundCompletion(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\s*<task\b[^>]*\bstate\s*=\s*(["'])completed\1[^>]*>/.test(value)
  );
}

function isWireCallId(value: unknown): value is string {
  return typeof value === "string" && WIRE_CALL_ID.test(value);
}

function isBoundedNativeMetadata(value: unknown): value is string {
  return typeof value === "string" && NATIVE_METADATA.test(value);
}

function optionalBoundedMetadata(value: unknown): string | undefined {
  return isBoundedNativeMetadata(value) ? value : undefined;
}

function hasInvalidMetadata(
  original: unknown,
  bounded: string | undefined,
): boolean {
  return original !== undefined && original !== null && bounded === undefined;
}

function stringField(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function taskIdIn(record: Record<string, unknown>): string | undefined {
  return stringField(record.task_id) ?? stringField(record.taskId);
}

function isToolResultEnvelope(record: Record<string, unknown>): boolean {
  return (
    record.role === "tool" ||
    record.type === "tool_result" ||
    record.type === "function_call_output" ||
    record.type === "custom_tool_call_output"
  );
}

function tagValue(value: string, tag: string): string | undefined {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = value.indexOf(open);
  if (start === -1) return undefined;
  const end = value.indexOf(close, start + open.length);
  return end === -1 ? undefined : value.slice(start + open.length, end);
}

function taskElementId(value: string): string | undefined {
  const task = value.lastIndexOf("<task");
  if (task === -1) return undefined;
  const end = value.indexOf(">", task);
  if (end === -1) return undefined;
  return value.slice(task, end + 1).match(/\bid="([^"]+)"/)?.[1];
}

function agentMessageSender(value: string): string | undefined {
  const start = value.indexOf("<agent-message");
  if (start === -1) return undefined;
  const end = value.indexOf(">", start);
  if (end === -1) return undefined;
  return value.slice(start, end + 1).match(/\bfrom="([^"]+)"/)?.[1];
}

function isSubagentHandbackPointerResult(
  result: string,
  taskId: string,
): boolean {
  return (
    result.trim() ===
    `This agent's report was delivered to you as a message from "${taskId}" (its SubagentHandback call). Read it there; it is not repeated here.`
  );
}

function tryParseJson(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}
