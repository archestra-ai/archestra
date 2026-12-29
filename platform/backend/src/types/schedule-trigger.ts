import { isKnownTimeZone } from "@archestra/shared/time-zone";
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import {
  createCron,
  normalizeCronExpression,
  normalizeTimezone,
} from "@/utils/schedule-trigger";
import { LabelWithDetailsSchema } from "./label";

export const ScheduleTriggerRunKindSchema = z.enum(["due", "manual"]);
export type ScheduleTriggerRunKind = z.infer<
  typeof ScheduleTriggerRunKindSchema
>;

export const ScheduleTriggerRunStatusSchema = z.enum([
  "running",
  "success",
  "failed",
  "cancelled",
]);
export type ScheduleTriggerRunStatus = z.infer<
  typeof ScheduleTriggerRunStatusSchema
>;

/** Frozen when a tick is skipped; later config changes must not rewrite history. */
export const ScheduleRunBlockerSchema = z.object({
  phase: z.enum(["starting", "running", "stopping"]),
  runId: z.string().uuid().nullable(),
  runtimeTaskId: z.string().uuid().nullable(),
  startedAt: z.string().datetime(),
  elapsedSeconds: z.number().int().nonnegative(),
  deadline: z.string().datetime().nullable(),
  maximumDurationSeconds: z.number().int().positive().nullable(),
});
export type ScheduleRunBlocker = z.infer<typeof ScheduleRunBlockerSchema>;

export const ScheduleTriggerActorSummarySchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  email: z.string().nullable(),
});

export const ScheduleTriggerAgentSummarySchema = z.object({
  id: z.string(),
  name: z.string().nullable(),
  agentType: z.string().nullable(),
  /** Runs start in an Agent Runtime, so Run now waits for the session. */
  usesRuntime: z.boolean(),
});

export const ScheduleTriggerConfigurationSchemaBase = z.object({
  cronExpression: z.string().min(1),
  timezone: z.string().min(1),
  messageTemplate: z.string().min(1),
});

export const ScheduleTriggerConfigurationSchema =
  ScheduleTriggerConfigurationSchemaBase.superRefine(
    validateScheduleTriggerFields,
  );

// `actorUserId` is the actor as a principal id (a user's id, or
// `service-account:<id>`). The two columns it is computed from are the
// model's business and stay out of every shape.
export const SelectScheduleTriggerSchema = createSelectSchema(
  schema.scheduleTriggersTable,
)
  .omit({ actingUserId: true, actingServiceAccountId: true })
  .extend({
    actor: ScheduleTriggerActorSummarySchema.nullable().optional(),
    agent: ScheduleTriggerAgentSummarySchema.nullable().optional(),
    /** Present on every read (`findById`, the list); absent on a bare insert row. */
    labels: z.array(LabelWithDetailsSchema).optional(),
  });

export const InsertScheduleTriggerSchema = createInsertSchema(
  schema.scheduleTriggersTable,
)
  .extend({ actorUserId: z.string().min(1) })
  .omit({
    id: true,
    createdAt: true,
    actingUserId: true,
    actingServiceAccountId: true,
  })
  .superRefine(validateScheduleTriggerFields);

export const UpdateScheduleTriggerSchema = createUpdateSchema(
  schema.scheduleTriggersTable,
)
  .omit({
    id: true,
    createdAt: true,
    // The actor is set at creation and never moves.
    actingUserId: true,
    actingServiceAccountId: true,
  })
  .superRefine((data, ctx) => {
    if (data.cronExpression !== undefined || data.timezone !== undefined) {
      validateScheduleTriggerFields(
        {
          cronExpression: data.cronExpression,
          timezone: data.timezone,
        },
        ctx,
      );
    }
  });

const selectRunExtendedFields = {
  runKind: ScheduleTriggerRunKindSchema,
  status: ScheduleTriggerRunStatusSchema,
  blockedBy: ScheduleRunBlockerSchema.nullable(),
};

const insertRunExtendedFields = {
  runKind: ScheduleTriggerRunKindSchema,
  status: ScheduleTriggerRunStatusSchema.optional(),
  blockedBy: ScheduleRunBlockerSchema.nullable().optional(),
};

export const SelectScheduleTriggerRunSchema = createSelectSchema(
  schema.scheduleTriggerRunsTable,
  selectRunExtendedFields,
);

export const InsertScheduleTriggerRunSchema = createInsertSchema(
  schema.scheduleTriggerRunsTable,
  insertRunExtendedFields,
).omit({
  id: true,
  createdAt: true,
});

export const UpdateScheduleTriggerRunSchema = createUpdateSchema(
  schema.scheduleTriggerRunsTable,
  insertRunExtendedFields,
).omit({
  id: true,
  createdAt: true,
});

export type ScheduleTrigger = z.infer<typeof SelectScheduleTriggerSchema>;
export type InsertScheduleTrigger = z.infer<typeof InsertScheduleTriggerSchema>;
export type UpdateScheduleTrigger = z.infer<typeof UpdateScheduleTriggerSchema>;

export type ScheduleTriggerRun = z.infer<typeof SelectScheduleTriggerRunSchema>;
export type InsertScheduleTriggerRun = z.infer<
  typeof InsertScheduleTriggerRunSchema
>;
export type UpdateScheduleTriggerRun = z.infer<
  typeof UpdateScheduleTriggerRunSchema
>;

function validateScheduleTriggerFields(
  data: {
    cronExpression?: string | null;
    timezone?: string | null;
  },
  ctx: z.RefinementCtx,
) {
  const cronExpression = data.cronExpression?.trim();
  const timezone = data.timezone?.trim();

  if (!cronExpression) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Cron expression is required",
      path: ["cronExpression"],
    });
  }

  if (!timezone) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Timezone is required",
      path: ["timezone"],
    });
    return;
  }

  if (!isKnownTimeZone(timezone)) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "Timezone must be a valid IANA timezone",
      path: ["timezone"],
    });
    return;
  }

  if (!cronExpression) {
    return;
  }

  try {
    const params = {
      cronExpression: normalizeCronExpression(cronExpression),
      timezone: normalizeTimezone(timezone),
    };
    createCron(params);
  } catch (error) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message:
        error instanceof Error ? error.message : "Invalid cron expression",
      path: ["cronExpression"],
    });
  }
}
