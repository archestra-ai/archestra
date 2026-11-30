import { RESOURCE_NAME_RULES, resourceNameSchema } from "@archestra/shared";
import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { LabelWithDetailsSchema } from "./label";
import { TeamMemberRoleSchema } from "./team-role";

export const SelectTeamMemberSchema = createSelectSchema(
  schema.teamMembersTable,
);
export const SelectTeamMemberListItemSchema = SelectTeamMemberSchema.extend({
  name: z.string().nullable(),
  email: z.string(),
  image: z.string().nullable(),
});
/** The name claim is server-side bookkeeping, never part of the API. */
const NAME_CLAIM_COLUMNS = { nameKey: true, nameKeySource: true } as const;

export const SelectTeamSchema = createSelectSchema(schema.teamsTable)
  .omit(NAME_CLAIM_COLUMNS)
  .extend({
    members: z.array(SelectTeamMemberSchema).optional(),
    labels: z.array(LabelWithDetailsSchema).optional(),
    // The requesting user's role in this team. Populated only when the listing is
    // restricted to the caller's own teams; absent when a team manager lists teams
    // they may not belong to.
    myRole: TeamMemberRoleSchema.optional(),
    descendantTeams: z
      .array(z.object({ id: z.string(), name: z.string() }))
      .optional(),
  });
// Rows of the paginated team list. `memberCount` is always present, so list
// consumers do not need to load member arrays to show a count.
export const SelectTeamListItemSchema = SelectTeamSchema.extend({
  memberCount: z.number().int(),
});

export const InsertTeamSchema = createInsertSchema(schema.teamsTable).omit(
  NAME_CLAIM_COLUMNS,
);
export const UpdateTeamSchema = createUpdateSchema(schema.teamsTable).omit(
  NAME_CLAIM_COLUMNS,
);

/** Trimmed, required, at most 256 characters: create, update and the team tools. */
export const TeamNameSchema = resourceNameSchema(RESOURCE_NAME_RULES.team);

export const CreateTeamBodySchema = z.object({
  name: TeamNameSchema,
  description: z.string().optional(),
  roles: z
    .array(z.string().regex(/^[a-z0-9_]+$/))
    .max(100)
    .optional(),
  parentId: z.string().nullable().optional(),
  labels: z.array(LabelWithDetailsSchema).optional(),
});

export const UpdateTeamBodySchema = z.object({
  // The name rule applies to a name that changes (the route resolves it with
  // the stored one): a team saved before the rule can send its name back.
  name: z
    .string()
    .optional()
    .describe(
      "The new team name: trimmed, required, at most 256 characters. Omit it, or send the stored name back, to keep the name.",
    ),
  description: z.string().optional(),
  roles: z
    .array(z.string().regex(/^[a-z0-9_]+$/))
    .max(100)
    .optional(),
  parentId: z.string().nullable().optional(),
  labels: z.array(LabelWithDetailsSchema).optional(),
});

export const AddTeamMemberBodySchema = z.object({
  userId: z.string(),
  role: TeamMemberRoleSchema.default("member"),
});

export const UpdateTeamMemberBodySchema = z.object({
  role: TeamMemberRoleSchema,
});

// Team External Group schemas for SSO team sync
export const SelectTeamExternalGroupSchema = createSelectSchema(
  schema.teamExternalGroupsTable,
  { role: TeamMemberRoleSchema },
);
export const InsertTeamExternalGroupSchema = createInsertSchema(
  schema.teamExternalGroupsTable,
);

export const AddTeamExternalGroupBodySchema = z.object({
  groupIdentifier: z.string().min(1, "Group identifier is required"),
  identityProviderId: z
    .string()
    .min(1)
    .nullish()
    .describe(
      "Match the group only for sign-ins through this identity provider. Omit to match it from any provider.",
    ),
  role: TeamMemberRoleSchema.default("member").describe(
    "The team role members of this group receive.",
  ),
});

export type Team = z.infer<typeof SelectTeamSchema>;
export type TeamListItem = z.infer<typeof SelectTeamListItemSchema>;
export type InsertTeam = z.infer<typeof InsertTeamSchema>;
export type UpdateTeam = z.infer<typeof UpdateTeamSchema>;
export type TeamMember = z.infer<typeof SelectTeamMemberSchema>;
export type TeamMemberListItem = z.infer<typeof SelectTeamMemberListItemSchema>;
export type CreateTeamBody = z.infer<typeof CreateTeamBodySchema>;
export type UpdateTeamBody = z.infer<typeof UpdateTeamBodySchema>;
export type AddTeamMemberBody = z.infer<typeof AddTeamMemberBodySchema>;
export type UpdateTeamMemberBody = z.infer<typeof UpdateTeamMemberBodySchema>;
export type TeamExternalGroup = z.infer<typeof SelectTeamExternalGroupSchema>;
export type InsertTeamExternalGroup = z.infer<
  typeof InsertTeamExternalGroupSchema
>;
export type AddTeamExternalGroupBody = z.infer<
  typeof AddTeamExternalGroupBodySchema
>;
