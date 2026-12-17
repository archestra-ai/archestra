import { McpToolCallModel, OpenappaLabelChangeModel } from "@/models";
import { recordedCallId } from "@/openappa/call-id";
import { openappaCoverageService } from "@/openappa/coverage";
import { DEFAULT_ENVIRONMENT_KEY } from "@/openappa/environment-key";
import { withoutTrajectoryStamp } from "@/openappa/trajectory-stamp";
import { levelAccess } from "@/services/guardrails-policy";
import type { CoverageRule } from "@/types/openappa-coverage";
import type { LabelChange } from "@/types/openappa-label-changes";

/** A recorded label change, with the tool and the policy rule behind it. */
type LabelChangeView = LabelChange & {
  /** The full tool name, from the record or the logged tool call. */
  tool: string | null;
  /**
   * The rule the current policy applies to that tool, with its TOML. The
   * engine does not record which rule matched a call, so this is the rule
   * that names the tool now (or the catch-all), not a stored fact.
   */
  rule: {
    source: CoverageRule["source"];
    battery: string | null;
    batteryEntry: string | null;
    line: number | null;
    text: string | null;
  } | null;
};

/**
 * Every recorded label change of an LLM session, oldest first. A viewer
 * without `callerId` access to everyone's sessions reads only their own.
 */
export async function listSessionLabelChanges(params: {
  organizationId: string;
  llmSessionId: string;
  callerId: string | undefined;
  /** Who reads them: a rule of an environment's own policy is quoted only to who may read that policy. */
  viewerId: string;
}): Promise<LabelChangeView[]> {
  const { organizationId, llmSessionId } = params;
  const changes = await OpenappaLabelChangeModel.findByLlmSession({
    organizationId,
    llmSessionId,
    callerId: params.callerId,
  });
  if (changes.length === 0) return [];

  // A result's dispatch carries no tool name; the logged call it was for does.
  const needsTool = changes.some((change) => !change.tool && change.callId);
  const toolByCallId = new Map<string, string>();
  if (needsTool) {
    const calls = await McpToolCallModel.findModelCallIdsBySession({
      organizationId,
      sessionId: llmSessionId,
    });
    for (const call of calls) {
      if (!call.toolName) continue;
      // Under both ids a change may name the call by: a release that knew
      // no bounded id recorded the provider's whole.
      toolByCallId.set(
        withoutTrajectoryStamp(call.llmToolCallId),
        call.toolName,
      );
      toolByCallId.set(recordedCallId(call.llmToolCallId), call.toolName);
    }
  }
  const withTools = changes.map((change) => ({
    ...change,
    tool:
      change.tool ??
      (change.callId
        ? (toolByCallId.get(change.callId.replace(/^call:/, "")) ?? null)
        : null),
  }));

  const rules = await openappaCoverageService.rulesForTools({
    organizationId,
    toolNames: withTools.flatMap((change) =>
      change.tool && change.event !== "session_start" ? [change.tool] : [],
    ),
  });
  const environments = [
    ...new Set(
      [...rules.values()].flatMap((matched) =>
        matched?.rule.environment &&
        matched.rule.environment !== DEFAULT_ENVIRONMENT_KEY
          ? [matched.rule.environment]
          : [],
      ),
    ),
  ];
  const access =
    environments.length > 0
      ? await levelAccess({
          organizationId,
          userId: params.viewerId,
          environmentIds: environments,
        })
      : null;
  return withTools.map((change) => {
    const matched = change.tool ? rules.get(change.tool) : null;
    return {
      ...change,
      rule: matched
        ? {
            source: matched.rule.source,
            battery: matched.rule.battery,
            batteryEntry: matched.rule.batteryEntry,
            line: matched.rule.line,
            text:
              matched.rule.environment &&
              access &&
              !access.readable(matched.rule.environment)
                ? null
                : matched.text,
          }
        : null,
    };
  });
}
