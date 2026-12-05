import { z } from "zod";
import { openappaBatteriesService } from "@/openappa/batteries";
import { getGuardrailsDeployment } from "@/services/guardrails-deployment";
import type { GuardrailsMode, PersonApproval } from "@/types/guardrails-policy";

/**
 * What `content` shadows, changes and auto-approves next to `previous` (null: a
 * first policy), each composed as this deployment would compose it, with the
 * deployment's mode and person approval. Advisory: no call is checked. A side
 * that does not compose, or an analysis that fails, gives `error` instead.
 * A battery shadowing its own rules is its design, not the change's, and is left out.
 */
export async function analyzePolicyChange(params: {
  organizationId: string;
  content: string;
  previous: string | null;
}): Promise<PolicyChangeAnalysis> {
  try {
    const [{ mode, personApproval }, current, proposed] = await Promise.all([
      getGuardrailsDeployment(),
      params.previous === null
        ? null
        : composedInput(params.organizationId, params.previous),
      composedInput(params.organizationId, params.content),
    ]);
    const { analyzeOpenappaPolicy } = await import("@archestra/openappa-rs");
    const analysis = PolicyAnalysisSchema.parse(
      JSON.parse(await analyzeOpenappaPolicy(current, proposed)),
    );
    return {
      deployment: { mode, personApproval },
      ...analysis,
      shadowing: analysis.shadowing.filter(
        (finding) =>
          finding.status !== "existing" ||
          !withinOneBattery(finding.earlier.source, finding.later.source),
      ),
    };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

type PolicyChangeAnalysis =
  | ({
      deployment: { mode: GuardrailsMode; personApproval: PersonApproval };
    } & PolicyAnalysis)
  | { error: string };

// === Internal helpers

async function composedInput(organizationId: string, content: string) {
  const composed = await openappaBatteriesService.composeInDeployment({
    organizationId,
    content,
  });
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
