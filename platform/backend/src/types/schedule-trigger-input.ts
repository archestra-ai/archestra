import { z } from "zod";
import { UuidIdSchema } from "./api";
import { LabelWithDetailsSchema } from "./label";
import {
  ScheduleTriggerConfigurationSchema,
  ScheduleTriggerConfigurationSchemaBase,
} from "./schedule-trigger";

const ScheduleTriggerBodyFieldsSchema = z.object({
  name: z.string().min(1),
  // Optional: callers without `agent:read` (e.g. a basic-user role) omit it and
  // the handler falls back to the org's default agent.
  agentId: UuidIdSchema.optional(),
  // Optional in the shared shape so updates can omit it; create requires it
  // (see CreateScheduleTriggerBodySchema) since a scheduled task is scoped to a
  // project.
  projectId: UuidIdSchema.optional(),
  enabled: z.boolean().optional(),
  labels: z
    .array(LabelWithDetailsSchema)
    .optional()
    .describe("Key/value labels. Given, they replace the schedule's labels."),
  ...ScheduleTriggerConfigurationSchemaBase.shape,
});

// On create the server names a schedule left unnamed: "Scheduled <agent> run",
// numbered when the project already holds one.
const CreateScheduleTriggerNameSchema = z.string().optional();

// The actor is set at creation and never moves, so only create takes it.
const CreateScheduleTriggerServiceAccountSchema =
  UuidIdSchema.optional().describe(
    "Run as this service account instead of the caller. Takes what issuing the account a credential takes.",
  );

// A scheduled task is scoped to a project, so create requires projectId — the
// contract clients see, not just a runtime check.
export const CreateScheduleTriggerBodySchema =
  ScheduleTriggerBodyFieldsSchema.extend({
    name: CreateScheduleTriggerNameSchema,
    projectId: UuidIdSchema,
    enabled: z.boolean().optional().default(true),
    serviceAccountId: CreateScheduleTriggerServiceAccountSchema,
  }).superRefine(refineScheduleConfiguration);

/**
 * What `POST /api/schedule-triggers` accepts: the body above, or the same
 * without `projectId`, for which a private project named after the schedule
 * is created and holds it. That form names its agent.
 */
export const CreateScheduleTriggerRequestSchema =
  ScheduleTriggerBodyFieldsSchema.extend({
    name: CreateScheduleTriggerNameSchema,
    projectId: UuidIdSchema.optional().describe(
      "Project that holds the schedule. Omit to create a private project named after the schedule; agentId and name are then required.",
    ),
    enabled: z.boolean().optional().default(true),
    serviceAccountId: CreateScheduleTriggerServiceAccountSchema,
  })
    .superRefine(refineScheduleConfiguration)
    .superRefine((data, ctx) => {
      if (!data.projectId && !data.agentId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "agentId is required when projectId is omitted",
          path: ["agentId"],
        });
      }
      if (!data.projectId && !data.name?.trim()) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "name is required when projectId is omitted",
          path: ["name"],
        });
      }
    });

function refineScheduleConfiguration(
  data: z.infer<typeof ScheduleTriggerConfigurationSchemaBase>,
  ctx: z.RefinementCtx,
) {
  const result = ScheduleTriggerConfigurationSchema.safeParse(data);
  if (result.success) {
    return;
  }

  for (const issue of result.error.issues) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: issue.message,
      path: issue.path,
    });
  }
}

export const UpdateScheduleTriggerBodySchema =
  ScheduleTriggerBodyFieldsSchema.partial().superRefine((data, ctx) => {
    if (Object.keys(data).length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "At least one field must be provided",
      });
      return;
    }

    const result =
      ScheduleTriggerConfigurationSchemaBase.partial().safeParse(data);
    if (result.success) {
      return;
    }

    for (const issue of result.error.issues) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: issue.message,
        path: issue.path,
      });
    }
  });
