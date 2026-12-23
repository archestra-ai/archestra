import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import {
  WEBHOOK_TRIGGER_MAX_FIELDS,
  WEBHOOK_TRIGGER_MAX_FILTERS,
  WEBHOOK_TRIGGER_MAX_FILTER_VALUES,
  WEBHOOK_TRIGGER_MAX_INSTRUCTIONS_LENGTH,
  WEBHOOK_TRIGGER_MAX_DEDUP_WINDOW_SECONDS,
  WEBHOOK_TRIGGER_MAX_COOLDOWN_SECONDS,
  WEBHOOK_TRIGGER_MAX_PREVIOUS_SECRET_SECONDS,
} from "./webhook-trigger-limits";

/**
 * How a sender signs its requests: the Standard Webhooks specification, or an
 * HMAC-SHA256 whose headers the trigger names (`WebhookTriggerHmacSchema`).
 */
export const WebhookSignatureSchemeSchema = z.enum([
  /** standardwebhooks.com: `webhook-id`, `webhook-timestamp`, `webhook-signature`. */
  "standard_webhooks",
  /** HMAC-SHA256 of the body, or of `<timestamp>:<body>`, in a named header. */
  "hmac_sha256",
]);
export type WebhookSignatureScheme = z.infer<
  typeof WebhookSignatureSchemeSchema
>;

const HeaderNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[A-Za-z0-9_-]{1,100}$/,
    "A header name is letters, digits, dashes and underscores.",
  );

/** Where an `hmac_sha256` sender puts its signature, and what it signs. */
export const WebhookTriggerHmacSchema = z
  .object({
    signatureHeader: HeaderNameSchema.describe(
      "The header holding the signature: hex or base64 of the HMAC-SHA256.",
    ),
    signaturePrefix: z
      .string()
      .regex(/^[\x21-\x7e]{1,32}$/, "A prefix is up to 32 visible characters.")
      .nullable()
      .default(null)
      .describe(
        "Text before the signature in its header, such as `sha256=`. Null: none.",
      ),
    timestampHeader: HeaderNameSchema.nullable()
      .default(null)
      .describe(
        "A header holding a Unix timestamp the sender signs with the body, as `<timestamp>:<body>`. A timestamp more than five minutes off is refused. Null: the body alone is signed.",
      ),
    deliveryIdHeader: HeaderNameSchema.nullable()
      .default(null)
      .describe(
        "A header holding the sender's id for a delivery, so a retry is recognized. Null: retries are recognized by identical signed bytes only.",
      ),
  })
  .strict();
export type WebhookTriggerHmac = z.infer<typeof WebhookTriggerHmacSchema>;

export const WebhookTriggerDeliveryStatusSchema = z.enum([
  /** Accepted; waiting for the task queue. */
  "queued",
  /** A worker is starting the run. */
  "dispatching",
  /** The agent's run started (a runtime task, or an A2A call in progress). */
  "started",
  /** The run finished (agents without a runtime answer in the delivery's task). */
  "completed",
  /**
   * A worker stopped while starting the run, so whether it started is
   * unknown. Never started again: a second run is worse than a missing one.
   */
  "uncertain",
  /** Accepted, but a delivery of the same group started within the cooldown. */
  "ignored_cooldown",
  "failed",
]);
export type WebhookTriggerDeliveryStatus = z.infer<
  typeof WebhookTriggerDeliveryStatusSchema
>;

const FieldNameSchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_]{0,63}$/,
    "Field names start with a letter and hold only letters, digits and underscores (at most 64).",
  );

/** An RFC 6901 JSON Pointer into the payload, such as `/data/issue/id`. */
export const JsonPointerSchema = z
  .string()
  .max(256)
  .regex(
    // Starts with "/", and every "~" is "~0" or "~1". No group repeated with
    // "+": OpenAI refuses an agent whose tools advertise one.
    /^\/([^~]|~[01])*$/,
    "Use a JSON Pointer such as /data/issue/id.",
  );

export const WebhookTriggerFieldsSchema = z
  .record(FieldNameSchema, JsonPointerSchema)
  .refine(
    (fields) => Object.keys(fields).length <= WEBHOOK_TRIGGER_MAX_FIELDS,
    `At most ${WEBHOOK_TRIGGER_MAX_FIELDS} fields.`,
  )
  .describe(
    "Values copied from each payload into the run's message: field name -> JSON Pointer. Only these values reach the agent, never the whole payload. A value must be a string, number or boolean of at most 500 characters.",
  );
export type WebhookTriggerFields = z.infer<typeof WebhookTriggerFieldsSchema>;

export const WebhookTriggerFiltersSchema = z
  .record(
    JsonPointerSchema,
    z.array(z.string().max(256)).min(1).max(WEBHOOK_TRIGGER_MAX_FILTER_VALUES),
  )
  .refine(
    (filters) => Object.keys(filters).length <= WEBHOOK_TRIGGER_MAX_FILTERS,
    `At most ${WEBHOOK_TRIGGER_MAX_FILTERS} filters.`,
  )
  .describe(
    "Deliveries to act on: JSON Pointer -> allowed values. A delivery starts a run only when every pointer holds one of its values (numbers and booleans compare as text); others are answered 200 and ignored.",
  );
export type WebhookTriggerFilters = z.infer<typeof WebhookTriggerFiltersSchema>;

/** What the delivery's run is told: the field values, keyed by field name. */
export const WebhookTriggerReferenceSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean()]),
);
export type WebhookTriggerReference = z.infer<
  typeof WebhookTriggerReferenceSchema
>;

export const SelectWebhookTriggerSchema = createSelectSchema(
  schema.webhookTriggersTable,
  {
    signatureScheme: WebhookSignatureSchemeSchema,
    hmac: WebhookTriggerHmacSchema.nullable(),
    fields: WebhookTriggerFieldsSchema,
    filters: WebhookTriggerFiltersSchema,
  },
);
export type WebhookTrigger = z.infer<typeof SelectWebhookTriggerSchema>;

export const SelectWebhookTriggerDeliverySchema = createSelectSchema(
  schema.webhookTriggerDeliveriesTable,
  {
    status: WebhookTriggerDeliveryStatusSchema,
    reference: WebhookTriggerReferenceSchema,
  },
);
export type WebhookTriggerDelivery = z.infer<
  typeof SelectWebhookTriggerDeliverySchema
>;

// ===== API shapes =====

const SecretInputSchema = z
  .string()
  .min(1)
  .max(512)
  .describe(
    "The signing secret the sender uses. Write-only: responses only say whether one is set. Standard Webhooks: whsec_ followed by base64. HMAC-SHA256: at least 16 characters.",
  );

const WebhookTriggerConfigInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  instructions: z
    .string()
    .min(1)
    .max(WEBHOOK_TRIGGER_MAX_INSTRUCTIONS_LENGTH)
    .describe(
      "What the agent is asked to do. Each run's message is these instructions followed by the delivery's field values.",
    ),
  fields: WebhookTriggerFieldsSchema,
  filters: WebhookTriggerFiltersSchema,
  dedupWindowSeconds: z
    .number()
    .int()
    .min(1)
    .max(WEBHOOK_TRIGGER_MAX_DEDUP_WINDOW_SECONDS)
    .nullable()
    .describe(
      "For senders without a delivery id: a delivery whose field values equal one accepted within this many seconds is ignored. Null: no such check.",
    ),
  groupFields: z
    .array(FieldNameSchema)
    .max(WEBHOOK_TRIGGER_MAX_FIELDS)
    .describe(
      "Field names whose values make a cooldown group, such as an agent id. Empty: one group for the whole trigger.",
    ),
  cooldownSeconds: z
    .number()
    .int()
    .min(1)
    .max(WEBHOOK_TRIGGER_MAX_COOLDOWN_SECONDS)
    .nullable()
    .describe(
      "After a run starts, deliveries of the same group are recorded and ignored for this many seconds. Null: no cooldown.",
    ),
});

export const CreateWebhookTriggerBodySchema =
  WebhookTriggerConfigInputSchema.extend({
    agentId: z.string().uuid(),
    signatureScheme: WebhookSignatureSchemeSchema,
    hmac: WebhookTriggerHmacSchema.nullable()
      .optional()
      .describe("Required with `hmac_sha256`, and not allowed otherwise."),
    secret: SecretInputSchema.optional(),
    enabled: z
      .boolean()
      .optional()
      .describe(
        "Defaults to true when a secret is given. A trigger without a secret cannot be enabled.",
      ),
    serviceAccountId: z
      .string()
      .uuid()
      .optional()
      .describe(
        "Run as this service account instead of the caller. Takes authority to issue the account credentials, and the account must be able to use the agent.",
      ),
    fields: WebhookTriggerFieldsSchema.default({}),
    filters: WebhookTriggerFiltersSchema.default({}),
    dedupWindowSeconds:
      WebhookTriggerConfigInputSchema.shape.dedupWindowSeconds.optional(),
    groupFields: WebhookTriggerConfigInputSchema.shape.groupFields.default([]),
    cooldownSeconds:
      WebhookTriggerConfigInputSchema.shape.cooldownSeconds.optional(),
  });
export type CreateWebhookTriggerBody = z.infer<
  typeof CreateWebhookTriggerBodySchema
>;

export const UpdateWebhookTriggerBodySchema =
  WebhookTriggerConfigInputSchema.partial().extend({
    agentId: z.string().uuid().optional(),
    enabled: z.boolean().optional(),
    signatureScheme: WebhookSignatureSchemeSchema.optional().describe(
      "Changing the scheme needs a new secret in the same request.",
    ),
    hmac: WebhookTriggerHmacSchema.nullable()
      .optional()
      .describe(
        "The HMAC-SHA256 headers. Required when the scheme becomes `hmac_sha256`; cleared when it becomes `standard_webhooks`.",
      ),
    secret: SecretInputSchema.optional().describe(
      "A new signing secret. The old one is discarded, or kept verifying for previousSecretValidSeconds.",
    ),
    previousSecretValidSeconds: z
      .number()
      .int()
      .min(0)
      .max(WEBHOOK_TRIGGER_MAX_PREVIOUS_SECRET_SECONDS)
      .optional()
      .describe(
        "With a new secret: how long the replaced secret still verifies deliveries, so a sender can be switched over without dropping any. Default 0.",
      ),
  });
export type UpdateWebhookTriggerBody = z.infer<
  typeof UpdateWebhookTriggerBodySchema
>;

export const WebhookTriggerResponseSchema = SelectWebhookTriggerSchema.omit({
  secretId: true,
  previousSecretId: true,
  actingUserId: true,
  actingServiceAccountId: true,
}).extend({
  serviceAccountId: z
    .string()
    .nullable()
    .describe("The service account the trigger runs as, if not a person."),
  hasSecret: z.boolean(),
  hasPreviousSecret: z
    .boolean()
    .describe("A replaced secret that still verifies until it expires."),
  url: z.string().describe("Where the sender posts its deliveries."),
});
export type WebhookTriggerResponse = z.infer<
  typeof WebhookTriggerResponseSchema
>;

export const WebhookTriggerDeliveryResponseSchema =
  SelectWebhookTriggerDeliverySchema.pick({
    id: true,
    triggerId: true,
    deliveryId: true,
    status: true,
    reference: true,
    taskId: true,
    error: true,
    createdAt: true,
    updatedAt: true,
  });
export type WebhookTriggerDeliveryResponse = z.infer<
  typeof WebhookTriggerDeliveryResponseSchema
>;

export const ListWebhookTriggersQuerySchema = z.object({
  agentId: z.string().uuid().describe("The agent whose triggers to list."),
});

export const ListWebhookTriggerDeliveriesQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
});
