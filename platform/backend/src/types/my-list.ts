import { MyListResourceSchema } from "@archestra/shared";
import { z } from "zod";

/** One object in the caller's list that somebody else owns, or a new one. */
export const MyListItemSchema = z.object({
  resource: MyListResourceSchema,
  id: z.string(),
  state: z
    .enum(["added", "required", "new"])
    .describe(
      "added: the caller added it. required: it is there for them and can't be removed. new: suggested to them, not in the list until they add it.",
    ),
});
export type MyListItem = z.infer<typeof MyListItemSchema>;
