import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

/**
 * Names the platform answers itself, so a command cannot take them: `help`
 * lists the commands, and the rest already mean something in a thread.
 */
export const RESERVED_CHATOPS_COMMAND_NAMES = [
  "help",
  "mute",
  "stop",
  "list",
  "agents",
  "reset",
  "new",
] as const;

/** The word typed after the mention: lower case, digits and dashes. */
export const ChatOpsCommandNameSchema = z
  .string()
  .trim()
  .toLowerCase()
  .regex(
    /^[a-z0-9][a-z0-9-]{0,31}$/,
    "Use up to 32 lower-case letters, digits or dashes, starting with a letter or digit",
  )
  .refine(
    (name) =>
      !(RESERVED_CHATOPS_COMMAND_NAMES as readonly string[]).includes(name),
    "This name is built in. Pick another one.",
  );

/** Blank is stored as null, so "cleared" reads the same as "never set". */
const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .nullable()
    .transform((value) => value?.trim() || null)
    .optional();

const SelectChatOpsCommandSchema = createSelectSchema(
  schema.chatopsCommandsTable,
);

export const InsertChatOpsCommandSchema = createInsertSchema(
  schema.chatopsCommandsTable,
  {
    name: ChatOpsCommandNameSchema,
    description: optionalText(500),
    argumentHint: optionalText(128),
  },
).omit({
  id: true,
  organizationId: true,
  createdAt: true,
  updatedAt: true,
});

export const UpdateChatOpsCommandSchema = createUpdateSchema(
  schema.chatopsCommandsTable,
  {
    name: ChatOpsCommandNameSchema.optional(),
    description: optionalText(500),
    argumentHint: optionalText(128),
  },
).pick({
  name: true,
  skillId: true,
  description: true,
  argumentHint: true,
});

/** A command as the API returns it, with the name of the skill it runs. */
export const ChatOpsCommandResponseSchema = SelectChatOpsCommandSchema.extend({
  skillName: z.string(),
  skillDescription: z.string(),
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});

export type ChatOpsCommand = z.infer<typeof SelectChatOpsCommandSchema>;
export type InsertChatOpsCommand = z.infer<typeof InsertChatOpsCommandSchema>;
export type UpdateChatOpsCommand = z.infer<typeof UpdateChatOpsCommandSchema>;
/** A command joined with the skill it runs. */
export type ChatOpsCommandWithSkill = ChatOpsCommand & {
  skillName: string;
  skillDescription: string;
};
