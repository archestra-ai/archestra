import { z } from "zod";

/** A kind of resource that changes hands when its owner leaves. */
export const OwnedResourceKindSchema = z.enum([
  "agent",
  "mcpGateway",
  "skill",
  "plugin",
  "catalog",
  "app",
  "remoteAgent",
  "project",
  "team",
  "scheduledTask",
  "webhookTrigger",
]);

/** One resource that moves to a new owner, with who uses it. */
export const MovingOwnedResourceSchema = z.object({
  id: z.string(),
  kind: OwnedResourceKindSchema,
  name: z.string(),
  sharedWith: z.object({
    organization: z.boolean(),
    teams: z.array(z.string()),
    people: z.number().int(),
  }),
});
