import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { applySharedModelPoolSelection } from "@/services/chat-model-pools";
import {
  getGuardrailsDeployment,
  setGuardrailsDeployment,
} from "@/services/guardrails-deployment";
import { constructResponseSchema } from "@/types";
import {
  EnforcedMarksSchema,
  GuardrailsModeSchema,
  HumanApprovalModeSchema,
  PersonApprovalSchema,
  UnapprovableBlockModeSchema,
  UnsupportedAppaClientActionSchema,
} from "@/types/guardrails-policy";

const status = z.object({
  mode: GuardrailsModeSchema,
  personApproval: PersonApprovalSchema,
  enforcedMarks: z.array(z.string()),
  /** Deprecated legacy settings below: derived from and written with the above. */
  enabled: z.boolean(),
  unsupportedClientAction: UnsupportedAppaClientActionSchema,
  humanApprovalMode: HumanApprovalModeSchema,
  unapprovableBlockMode: UnapprovableBlockModeSchema,
  /** Settings an environment variable sets; the API refuses to change them. */
  environmentOverrides: z.array(
    z.object({
      setting: z.enum(["humanApprovalMode", "personApproval"]),
      variable: z.string(),
    }),
  ),
  annotatorModelId: z.string().uuid().nullable(),
  annotatorLlmApiKeyId: z.string().uuid().nullable(),
  /** The annotators' model pool; the model and key then hold one of its members. */
  annotatorModelPoolId: z.string().uuid().nullable(),
  /** Both null: approval cards show no review summary. */
  reviewSummaryModelId: z.string().uuid().nullable(),
  reviewSummaryLlmApiKeyId: z.string().uuid().nullable(),
  /** The review summaries' model pool, as for the annotators. */
  reviewSummaryModelPoolId: z.string().uuid().nullable(),
  featureEnabled: z.boolean(),
  active: z.boolean(),
});
/** The model settings a pool can stand in for: its member becomes the pair. */
const GUARDRAILS_MODEL_POOL_FIELDS = [
  {
    pool: "annotatorModelPoolId",
    model: "annotatorModelId",
    key: "annotatorLlmApiKeyId",
  },
  {
    pool: "reviewSummaryModelPoolId",
    model: "reviewSummaryModelId",
    key: "reviewSummaryLlmApiKeyId",
  },
] as const;

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/guardrails-deployment",
    {
      schema: {
        operationId: RouteId.GetGuardrailsDeployment,
        tags: ["Guardrails"],
        response: constructResponseSchema(status),
      },
    },
    getGuardrailsDeployment,
  );
  app.put(
    "/api/guardrails-deployment",
    {
      schema: {
        operationId: RouteId.UpdateGuardrailsDeployment,
        tags: ["Guardrails"],
        body: z
          .strictObject({
            mode: GuardrailsModeSchema.optional(),
            personApproval: PersonApprovalSchema.optional(),
            enforcedMarks: EnforcedMarksSchema.optional(),
            enabled: z.boolean().optional(),
            unsupportedClientAction:
              UnsupportedAppaClientActionSchema.optional(),
            humanApprovalMode: HumanApprovalModeSchema.optional(),
            unapprovableBlockMode: UnapprovableBlockModeSchema.optional(),
            annotatorModelId: z.string().uuid().nullable().optional(),
            annotatorLlmApiKeyId: z.string().uuid().nullable().optional(),
            annotatorModelPoolId: z.string().uuid().nullable().optional(),
            reviewSummaryModelId: z.string().uuid().nullable().optional(),
            reviewSummaryLlmApiKeyId: z.string().uuid().nullable().optional(),
            reviewSummaryModelPoolId: z.string().uuid().nullable().optional(),
          })
          .refine(
            (body) => Object.values(body).some((value) => value !== undefined),
            "Set at least one guardrails deployment setting",
          ),
        response: constructResponseSchema(
          status.extend({
            /** Why sessions these settings route to a line follow Enforce instead. */
            warnings: z.array(z.string()),
          }),
        ),
      },
    },
    async (request) => {
      const body = { ...request.body };
      for (const fields of GUARDRAILS_MODEL_POOL_FIELDS)
        await applySharedModelPoolSelection(
          body,
          fields,
          request.organizationId,
        );
      return setGuardrailsDeployment(body, {
        userId: request.user.id,
        organizationId: request.organizationId,
      });
    },
  );
};
export default routes;
