import { CHANNEL_INSTRUCTIONS_MAX_LENGTH } from "@archestra/shared";
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { ChatOpsProviderTypeSchema } from "./chatops";

/**
 * When a bot answers in a channel that does not answer every message (that is
 * the separate `answerAllMessages` switch, which wins while it is on):
 *
 * - `thread`: a mention starts a thread, and the bot then answers every message
 *   in it. The default.
 * - `mentions_only`: every answer needs its own mention, inside threads too.
 * - `new_conversations`: each new top-level message is answered without a
 *   mention; inside the thread the bot waits for a mention.
 * - `commands_only`: the bot answers a mention only when it carries one of the
 *   channel's commands.
 */
export const ChatOpsParticipationModeSchema = z.enum([
  "thread",
  "mentions_only",
  "new_conversations",
  "commands_only",
]);
export type ChatOpsParticipationMode = z.infer<
  typeof ChatOpsParticipationModeSchema
>;

export const SelectChatOpsChannelBindingSchema = createSelectSchema(
  schema.chatopsChannelBindingsTable,
  {
    provider: ChatOpsProviderTypeSchema,
    participationMode: ChatOpsParticipationModeSchema,
  },
);

export const InsertChatOpsChannelBindingSchema = createInsertSchema(
  schema.chatopsChannelBindingsTable,
  {
    provider: ChatOpsProviderTypeSchema,
    participationMode: ChatOpsParticipationModeSchema.optional(),
  },
).omit({
  id: true,
  createdAt: true,
  updatedAt: true,
});

/**
 * Per-channel instructions as they arrive from the API: trimmed, and normalized
 * to `null` when blank so "cleared" is stored the same way as "never set".
 * Optional at the outermost level, so an update that omits the field leaves the
 * stored instructions alone rather than erasing them.
 */
const ChannelInstructionsSchema = z
  .string()
  .max(CHANNEL_INSTRUCTIONS_MAX_LENGTH)
  .nullable()
  .transform((value) => {
    const trimmed = value?.trim();
    return trimmed ? trimmed : null;
  })
  .optional();

export const UpdateChatOpsChannelBindingSchema = createUpdateSchema(
  schema.chatopsChannelBindingsTable,
  {
    channelInstructions: ChannelInstructionsSchema,
    participationMode: ChatOpsParticipationModeSchema.optional(),
  },
).pick({
  agentId: true,
  answerAllMessages: true,
  participationMode: true,
  channelInstructions: true,
});

/**
 * Response schema for API - dates as ISO strings
 */
export const ChatOpsChannelBindingResponseSchema =
  SelectChatOpsChannelBindingSchema.extend({
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  });

export type ChatOpsChannelBinding = z.infer<
  typeof SelectChatOpsChannelBindingSchema
>;
export type InsertChatOpsChannelBinding = z.infer<
  typeof InsertChatOpsChannelBindingSchema
>;
export type UpdateChatOpsChannelBinding = z.infer<
  typeof UpdateChatOpsChannelBindingSchema
>;
