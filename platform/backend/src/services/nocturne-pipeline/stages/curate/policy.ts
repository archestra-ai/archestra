import type * as Wire from "@archestra/nocturne-rs/wire";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import OpenAppaGithubSyncModel from "@/models/openappa-github-sync";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import {
  enforcedPolicy,
  replayAmendedPolicy,
} from "@/services/openappa-policy-tests";
import type { PolicyTestRunResult } from "@/types/openappa-policy-tests";
import { errorName } from "../../../nocturne-run-support";
import { nocturneCore } from "../../core";

/**
 * The policy the organization's agents run under, for the Curator to read:
 * the root as people write it, and that root with its batteries. None while
 * guardrails are off or no policy is in force.
 */
export async function policyFiles(
  organizationId: string,
): Promise<Wire.EvidenceFile[]> {
  if (!enterpriseTier.isOpenappaActive()) return [];
  try {
    const enforced = await enforcedPolicy(organizationId);
    if (enforced === null) return [];
    const root = await guardrailsPolicyService.get(organizationId);
    return [
      evidenceFile("policy/appa.toml", root.content),
      evidenceFile("policy/effective.toml", enforced),
    ];
  } catch (error) {
    // Its scope has more to curate than the policy.
    logger.warn(
      { organizationId, errorName: errorName(error) },
      "[nocturne] The curator could not read the guardrails policy",
    );
    return [];
  }
}

/** How a draft's traces go on the policy in force, and with the draft's rules. */
export async function replayDraft(
  organizationId: string,
  draft: Wire.PolicyDraft,
): Promise<Wire.Replay> {
  if (!enterpriseTier.isOpenappaActive()) return "no_policy";
  try {
    const replayed = await replayAmendedPolicy({
      organizationId,
      files: [
        { path: RISK, content: draft.risk },
        { path: ALLOWED, content: draft.allowed },
      ],
      amend: (policy) => nocturneCore.policyWithRules(policy, draft),
    });
    if (replayed === null) return "no_policy";
    const source = await OpenAppaGithubSyncModel.find(organizationId);
    return {
      ran: {
        current: verdicts(replayed.current),
        proposed: verdicts(replayed.proposed),
        repository: source?.interval ? source.repo : null,
      },
    };
  } catch (error) {
    // The Curator hands the risk off without rules rather than losing its scope.
    logger.warn(
      { organizationId, errorName: errorName(error) },
      "[nocturne] The curator could not replay a draft of policy rules",
    );
    const failed: Wire.Verdict = { cannot_run: "the replay failed to run" };
    const none = { risk: failed, allowed: failed };
    return { ran: { current: none, proposed: none, repository: null } };
  }
}

// === internal ===

const RISK = "risk.appa";
const ALLOWED = "allowed.appa";

type ReplayedFile = Omit<PolicyTestRunResult["files"][number], "contentHash">;

function evidenceFile(path: string, text: string): Wire.EvidenceFile {
  return { path, text, lines: text.split("\n").length };
}

function verdicts(files: ReplayedFile[]): Wire.Replayed {
  const of = (path: string): Wire.Verdict => {
    const file = files.find((each) => each.path === path);
    if (!file) return { cannot_run: "the replay gave no result" };
    if (file.status === "passed") return "passed";
    const said = [
      ...(file.error ? [file.error] : []),
      ...file.steps.map((step) =>
        [step.tool, step.actual, `(${step.status})`, step.error]
          .filter(Boolean)
          .join(" "),
      ),
    ].join("; ");
    return file.status === "failed" ? { failed: said } : { cannot_run: said };
  };
  return { risk: of(RISK), allowed: of(ALLOWED) };
}
