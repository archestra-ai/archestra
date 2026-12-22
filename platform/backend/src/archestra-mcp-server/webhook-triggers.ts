// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  TOOL_CREATE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_DELETE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_DISABLE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_ENABLE_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_GET_WEBHOOK_TRIGGER_SHORT_NAME,
  TOOL_LIST_WEBHOOK_TRIGGER_DELIVERIES_SHORT_NAME,
  TOOL_LIST_WEBHOOK_TRIGGERS_SHORT_NAME,
  TOOL_UPDATE_WEBHOOK_TRIGGER_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  createWebhookTrigger,
  deleteWebhookTrigger,
  getWebhookTrigger,
  listWebhookTriggerDeliveries,
  listWebhookTriggers,
  setWebhookTriggerEnabled,
  updateWebhookTrigger,
} from "@/services/webhook-trigger-management";
import {
  ApiError,
  CreateWebhookTriggerBodySchema,
  ListWebhookTriggerDeliveriesQuerySchema,
  UpdateWebhookTriggerBodySchema,
  WebhookTriggerDeliveryResponseSchema,
  WebhookTriggerResponseSchema,
} from "@/types";
import {
  catchError,
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import type { ArchestraContext } from "./types";

// Timestamps travel as ISO 8601 text in tool results.
const TriggerOutputSchema = WebhookTriggerResponseSchema.extend({
  previousSecretExpiresAt: z.string().nullable(),
  lastDeliveryAt: z.string().nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const DeliveryOutputSchema = WebhookTriggerDeliveryResponseSchema.extend({
  createdAt: z.string(),
  updatedAt: z.string(),
});

const TriggerIdSchema = z
  .string()
  .uuid()
  .describe("The webhook trigger's id, from list_webhook_triggers.");

// Secrets never pass through a tool: its arguments and result land in a
// model's context and a transcript. A person sets the secret in the UI, the
// API or Terraform; until then the trigger stays disabled.
const NO_SECRET_NOTE =
  "No signing secret can be set here: a trigger created by this tool stays disabled until a person sets its secret in the app, the API or Terraform.";

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_WEBHOOK_TRIGGERS_SHORT_NAME,
    title: "List Webhook Triggers",
    description:
      "List an agent's webhook triggers: signed URLs that start a run of the agent when a sender (Sentry, Grafana, GitHub, or any Standard Webhooks sender) posts an event. Needs read access to the agent.",
    schema: z.object({ agentId: z.string().uuid() }).strict(),
    outputSchema: z.object({ webhookTriggers: z.array(TriggerOutputSchema) }),
    async handler({ args, context }) {
      return run(context, "list webhook triggers", async (caller) => ({
        webhookTriggers: await listWebhookTriggers({ ...caller, ...args }),
      }));
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Get Webhook Trigger",
    description:
      "Get a webhook trigger: its URL, signature scheme, instructions, payload fields and filters, cooldown, and whether a secret is set. Needs read access to its agent.",
    schema: z.object({ id: TriggerIdSchema }).strict(),
    outputSchema: TriggerOutputSchema,
    async handler({ args, context }) {
      return run(context, "get webhook trigger", (caller) =>
        getWebhookTrigger({ ...caller, id: args.id }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_CREATE_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Create Webhook Trigger",
    description: `Create a webhook trigger on an agent: each verified delivery starts a run whose message is the instructions followed by the payload values named in fields. Needs update access to the agent. ${NO_SECRET_NOTE}`,
    schema: CreateWebhookTriggerBodySchema.omit({
      secret: true,
      enabled: true,
    }).strict(),
    outputSchema: TriggerOutputSchema,
    async handler({ args, context }) {
      return run(context, "create webhook trigger", (caller) =>
        createWebhookTrigger({
          ...caller,
          body: CreateWebhookTriggerBodySchema.parse({
            ...args,
            enabled: false,
          }),
        }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_UPDATE_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Update Webhook Trigger",
    description: `Edit a webhook trigger. Omitted fields keep their values. Needs update access to its agent; changing what someone else's trigger runs also takes authority over the account it runs as. ${NO_SECRET_NOTE} The signature scheme cannot change here, since that needs a new secret.`,
    schema: UpdateWebhookTriggerBodySchema.omit({
      secret: true,
      previousSecretValidSeconds: true,
      signatureScheme: true,
      enabled: true,
    })
      .extend({ id: TriggerIdSchema })
      .strict(),
    outputSchema: TriggerOutputSchema,
    async handler({ args, context }) {
      const { id, ...body } = args;
      return run(context, "update webhook trigger", (caller) =>
        updateWebhookTrigger({
          ...caller,
          id,
          body: UpdateWebhookTriggerBodySchema.parse(body),
        }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DELETE_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Delete Webhook Trigger",
    description:
      "Delete a webhook trigger, its secrets and its delivery history. Its URL answers 404 afterwards. Needs update access to its agent.",
    schema: z.object({ id: TriggerIdSchema }).strict(),
    outputSchema: z.object({ success: z.boolean() }),
    async handler({ args, context }) {
      return run(context, "delete webhook trigger", async (caller) => {
        await deleteWebhookTrigger({ ...caller, id: args.id });
        return { success: true };
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_ENABLE_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Enable Webhook Trigger",
    description:
      "Enable a webhook trigger, so verified deliveries start runs again. Refused while it has no secret. Needs update access to its agent.",
    schema: z.object({ id: TriggerIdSchema }).strict(),
    outputSchema: TriggerOutputSchema,
    async handler({ args, context }) {
      return run(context, "enable webhook trigger", (caller) =>
        setWebhookTriggerEnabled({ ...caller, id: args.id, enabled: true }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_DISABLE_WEBHOOK_TRIGGER_SHORT_NAME,
    title: "Disable Webhook Trigger",
    description:
      "Disable a webhook trigger: its URL answers 404 until it is enabled again, and its configuration and history stay. Needs update access to its agent.",
    schema: z.object({ id: TriggerIdSchema }).strict(),
    outputSchema: TriggerOutputSchema,
    async handler({ args, context }) {
      return run(context, "disable webhook trigger", (caller) =>
        setWebhookTriggerEnabled({ ...caller, id: args.id, enabled: false }),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_LIST_WEBHOOK_TRIGGER_DELIVERIES_SHORT_NAME,
    title: "List Webhook Trigger Deliveries",
    description:
      "A webhook trigger's recent deliveries, newest first: the payload values each carried, whether its run started (and the run's task id), or why it was ignored or failed. Kept for 30 days. Needs read access to its agent.",
    schema: z
      .object({
        id: TriggerIdSchema,
        limit: ListWebhookTriggerDeliveriesQuerySchema.shape.limit,
      })
      .strict(),
    outputSchema: z.object({ deliveries: z.array(DeliveryOutputSchema) }),
    async handler({ args, context }) {
      return run(
        context,
        "list webhook trigger deliveries",
        async (caller) => ({
          deliveries: await listWebhookTriggerDeliveries({
            ...caller,
            id: args.id,
            limit: args.limit,
          }),
        }),
      );
    },
  }),
]);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

/**
 * Runs a service call as the tool's caller. A service ApiError becomes the
 * same reason the API answers with.
 */
async function run(
  context: ArchestraContext,
  action: string,
  call: (caller: { userId: string; organizationId: string }) => Promise<object>,
) {
  if (!context.userId || !context.organizationId) {
    return errorResult(
      "This tool requires an authenticated user context. Call it with a user token.",
    );
  }
  try {
    const result = await call({
      userId: context.userId,
      organizationId: context.organizationId,
    });
    // Dates become ISO 8601 text, as the output schemas declare.
    return structuredSuccessResult(JSON.parse(JSON.stringify(result)));
  } catch (error) {
    if (error instanceof z.ZodError) {
      return errorResult(error.issues.map((issue) => issue.message).join("; "));
    }
    if (error instanceof ApiError) return errorResult(error.message);
    return catchError(error, action);
  }
}
