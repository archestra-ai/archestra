import { SupportedProvidersSchema } from "@archestra/shared";
import { ModelPoolRetrySettingsSchema } from "@archestra/shared/model-pool-retries";
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

export const SelectModelPoolMemberSchema = createSelectSchema(
  schema.modelPoolMembersTable,
  { retrySettings: ModelPoolRetrySettingsSchema.nullable() },
).extend({
  providerApiKeyName: z.string(),
  /** The member key's provider, which decides how a request reaches it. */
  provider: SupportedProvidersSchema,
});

export const SelectModelPoolSchema = createSelectSchema(
  schema.modelPoolsTable,
  {
    retrySettings: ModelPoolRetrySettingsSchema.nullable(),
    routingStrategy: z.enum(["weighted", "least-tokens"]),
  },
).extend({
  members: z.array(SelectModelPoolMemberSchema),
  /** Virtual keys that may call the pool by its name. */
  virtualApiKeyIds: z.array(z.string()),
});

const ListedModelPoolMemberSchema = SelectModelPoolMemberSchema.extend({
  /**
   * The key's synced models don't include the member's model. False when the
   * key has synced no models, since nothing can be said then. A provider's
   * list can leave out a model the key serves, so this is a hint, not a
   * verdict.
   */
  notListed: z.boolean(),
});

/** A pool as it is read and saved: each member with whether its key lists it. */
export const ListedModelPoolSchema = SelectModelPoolSchema.extend({
  members: z.array(ListedModelPoolMemberSchema),
});

/** A pool as the admin page lists it: each member with whether it is benched. */
export const ModelPoolWithHealthSchema = ListedModelPoolSchema.extend({
  members: z.array(
    ListedModelPoolMemberSchema.extend({
      benchedUntil: z.string().datetime().nullable(),
      benchReason: z.string().nullable(),
    }),
  ),
});

export const ModelPoolMemberInputSchema = z.object({
  providerApiKeyId: z.string().uuid(),
  modelId: z.string().trim().min(1).max(512),
  priority: z.number().int().min(1).max(100).default(1),
  weight: z.number().int().min(1).max(1000).default(1),
  enabled: z.boolean().default(true),
  retrySettings: ModelPoolRetrySettingsSchema.nullish(),
});

export const ModelPoolInputSchema = z.object({
  routingStrategy: z.enum(["weighted", "least-tokens"]).optional(),
  name: z.string().trim().min(1).max(512),
  members: z.array(ModelPoolMemberInputSchema).min(1).max(50),
  // Null keeps the default; omitted keeps the pool's current value.
  streamTimeoutSeconds: z.number().int().min(1).max(1800).nullish(),
  timeoutSeconds: z.number().int().min(1).max(1800).nullish(),
  retrySettings: ModelPoolRetrySettingsSchema.nullish(),
  cooldownSeconds: z.number().int().min(1).max(3600).nullish(),
});

/** The pools a virtual key or OAuth client form grants; omit to keep them. */
export const ModelPoolIdsInputSchema = z
  .array(z.string().uuid())
  .max(500)
  .optional();

export type ModelPoolMember = z.infer<typeof SelectModelPoolMemberSchema>;
export type ModelPool = z.infer<typeof SelectModelPoolSchema>;
export type ListedModelPool = z.infer<typeof ListedModelPoolSchema>;
export type ModelPoolWithHealth = z.infer<typeof ModelPoolWithHealthSchema>;
export type ModelPoolInput = z.infer<typeof ModelPoolInputSchema>;
