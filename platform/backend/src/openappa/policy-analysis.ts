import { z } from "zod";
import { openappaBatteriesService } from "@/openappa/batteries";
import { getGuardrailsDeployment } from "@/services/guardrails-deployment";
import type { GuardrailsMode, PersonApproval } from "@/types/guardrails-policy";

/**
 * What `content` shadows, changes and auto-approves next to `previous` (null: a
 * first policy), each composed as this deployment would compose it, with the
 * deployment's mode and person approval. With `level`, both are one
 * environment's own policy, composed under the root. Advisory: no call is checked. A side
 * that does not compose, or an analysis that fails, gives `error` instead.
 * An `existing` shadowing is kept only on a tool the change touches, and never
 * between one battery's own rules; at most MAX_SHADOWING findings, new first.
 */
export async function analyzePolicyChange(params: {
  organizationId: string;
  content: string;
  previous: string | null;
  /**
   * The root both texts are composed under, when they are one environment's
   * own policy: its key, and the root as it is saved.
   */
  level?: { key: string; root: string };
}): Promise<PolicyChangeAnalysis> {
  try {
    const composed = (content: string) =>
      composedInput({
        organizationId: params.organizationId,
        content,
        ...(params.level ? { level: params.level } : {}),
      });
    const [{ mode, personApproval }, current, proposed] = await Promise.all([
      getGuardrailsDeployment(),
      params.previous === null ? null : composed(params.previous),
      composed(params.content),
    ]);
    const { analyzeOpenappaPolicy } = await import("@archestra/openappa-rs");
    const analysis = PolicyAnalysisSchema.parse(
      JSON.parse(await analyzeOpenappaPolicy(current, proposed)),
    );
    const touched = touchedTools(analysis);
    const shadowing = analysis.shadowing
      .filter(
        (finding) =>
          finding.status !== "existing" ||
          (!withinOneBattery(finding.earlier.source, finding.later.source) &&
            (touched.has(toolOf(finding.earlier)) ||
              touched.has(toolOf(finding.later)))),
      )
      .sort(
        (a, b) =>
          Number(a.status === "existing") - Number(b.status === "existing"),
      );
    const found = {
      ...analysis,
      shadowing: shadowing.slice(0, MAX_SHADOWING),
    };
    return {
      deployment: { mode, personApproval },
      ...(params.level ? underPlainNames(found, params.level.key) : found),
      ...(shadowing.length > MAX_SHADOWING && {
        shadowingOmitted: shadowing.length - MAX_SHADOWING,
      }),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

type PolicyChangeAnalysis =
  | ({
      deployment: { mode: GuardrailsMode; personApproval: PersonApproval };
      shadowingOmitted?: number;
    } & PolicyAnalysis)
  | { error: string };

// === Internal helpers

const MAX_SHADOWING = 50;

/** Tools named by the change's own findings: new or resolved shadowing, changed rules, routing. */
function touchedTools(analysis: PolicyAnalysis): Set<string> {
  const refs: RuleRef[] = [
    ...analysis.shadowing.flatMap((finding) =>
      finding.status === "existing" ? [] : [finding.earlier, finding.later],
    ),
    ...analysis.changes.flatMap((change) =>
      "changed" in change
        ? [change.changed.current, change.changed.proposed]
        : [
            change.removed.rule,
            ...(change.removed.now === "refused"
              ? []
              : [change.removed.now.rule]),
          ],
    ),
    ...analysis.autoApproval.flatMap((entry) => [
      ...entry.routedAdded,
      ...entry.routedRemoved,
    ]),
  ];
  return new Set(refs.map(toolOf));
}

/** The tool a rule decides, without its argument selector. */
function toolOf(rule: RuleRef): string {
  return rule.tool.split("(", 1)[0] ?? rule.tool;
}

/**
 * An analysis as one environment's policy names its tools. The composition
 * rules that environment's servers as `<server>.<key>`; every `tool` it names
 * that way reads as the policy writes it, `<server>__<tool>`. A witness's
 * arguments are left as they are.
 */
function underPlainNames<T>(value: T, key: string): T {
  if (Array.isArray(value))
    return value.map((entry) => underPlainNames(entry, key)) as T;
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [
      name,
      name === "arguments"
        ? entry
        : name === "tool" && typeof entry === "string"
          ? entry
              .replace(`.${key}__`, "__")
              .replace(new RegExp(`^(mcp/[^/]+)\\.${key}/`), "$1/")
          : underPlainNames(entry, key),
    ]),
  ) as T;
}

async function composedInput(params: {
  organizationId: string;
  content: string;
  level?: { key: string; root: string };
}) {
  const { organizationId, content, level } = params;
  const composed = await openappaBatteriesService.composeInDeployment(
    level
      ? {
          organizationId,
          content: level.root,
          level: { key: level.key, content },
        }
      : { organizationId, content },
  );
  if (composed.input === null)
    throw new Error(
      `the policy does not compose: ${composed.refusal.join("; ")}`,
    );
  return composed.input;
}

function withinOneBattery(earlier: RuleSource, later: RuleSource): boolean {
  return (
    earlier !== "root" &&
    later !== "root" &&
    earlier.included === later.included
  );
}

// OpenAPPA's `appa_engine::analysis::PolicyAnalysis` as serde writes it.
const StatusSchema = z.enum(["new", "existing", "resolved"]);
const BasisSchema = z.enum(["static", "annotatorFloor"]);
const RuleSourceSchema = z.union([
  z.literal("root"),
  z.strictObject({ included: z.string() }),
]);
type RuleSource = z.infer<typeof RuleSourceSchema>;
const RuleRefSchema = z.object({
  source: RuleSourceSchema,
  tool: z.string(),
  index: z.number().int(),
});
type RuleRef = z.infer<typeof RuleRefSchema>;
const CallSchema = z.object({ tool: z.string(), arguments: z.unknown() });
const RequirementSchema = z.union([
  z.strictObject({ trustFloor: z.string() }),
  z.strictObject({ deltaTrust: z.string() }),
  z.strictObject({ attention: z.string() }),
  z.strictObject({ includes: z.unknown() }),
  z.strictObject({ history: z.unknown() }),
  z.strictObject({ deltaAudience: z.unknown() }),
]);
const ApproverSchema = z.object({
  mandate: z.record(z.string(), z.unknown()),
  scope: z.object({ tags: z.array(z.string()) }),
  except: z.array(z.string()),
  routed: z.number().int(),
});
const PolicyAnalysisSchema = z.object({
  shadowing: z.array(
    z.object({
      status: StatusSchema,
      earlier: RuleRefSchema,
      later: RuleRefSchema,
      overlap: z.union([
        z.literal("full"),
        z.strictObject({ partial: z.object({ witness: CallSchema }) }),
      ]),
      dropped: z.array(RequirementSchema),
      basis: BasisSchema,
    }),
  ),
  changes: z.array(
    z.union([
      z.strictObject({
        changed: z.object({
          current: RuleRefSchema,
          proposed: RuleRefSchema,
          weakened: z.array(RequirementSchema),
          strengthened: z.array(RequirementSchema),
          basis: BasisSchema,
        }),
      }),
      z.strictObject({
        removed: z.object({
          rule: RuleRefSchema,
          witness: CallSchema,
          now: z.union([
            z.literal("refused"),
            z.strictObject({ rule: RuleRefSchema }),
          ]),
          weakened: z.array(RequirementSchema),
          basis: BasisSchema,
        }),
      }),
    ]),
  ),
  autoApproval: z.array(
    z.object({
      status: StatusSchema,
      authority: z.string(),
      current: ApproverSchema.nullable(),
      proposed: ApproverSchema.nullable(),
      routedAdded: z.array(RuleRefSchema),
      routedRemoved: z.array(RuleRefSchema),
    }),
  ),
});
type PolicyAnalysis = z.infer<typeof PolicyAnalysisSchema>;
