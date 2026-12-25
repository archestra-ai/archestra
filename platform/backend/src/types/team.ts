import {
  createInsertSchema,
  createSelectSchema,
  createUpdateSchema,
} from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { LabelWithDetailsSchema } from "./label";

export const SelectTeamMemberSchema = createSelectSchema(
  schema.teamMembersTable,
).omit({ deprecatedRole: true, deprecatedRoleSyncedFromSso: true });
export const SelectTeamMemberListItemSchema = SelectTeamMemberSchema.extend({
  name: z.string().nullable(),
  email: z.string(),
  image: z.string().nullable(),
});
export const SelectTeamSchema = createSelectSchema(schema.teamsTable).extend({
  members: z.array(SelectTeamMemberSchema).optional(),
  labels: z.array(LabelWithDetailsSchema).optional(),
  descendantTeams: z
    .array(z.object({ id: z.string(), name: z.string() }))
    .optional(),
});
// Rows of the paginated team list. `memberCount` is always present, so list
// consumers do not need to load member arrays to show a count.
export const SelectTeamListItemSchema = SelectTeamSchema.extend({
  memberCount: z.number().int(),
});

export const InsertTeamSchema = createInsertSchema(schema.teamsTable);
export const UpdateTeamSchema = createUpdateSchema(schema.teamsTable);

const MAX_TEAM_NAME_LENGTH = 256;

export const CreateTeamBodySchema = z.object({
  name: z
    .string()
    .min(1, "Team name is required")
    .max(MAX_TEAM_NAME_LENGTH, "Team name must be at most 256 characters"),
  description: z.string().optional(),
  roles: z
    .array(z.string().regex(/^[a-z0-9_]+$/))
    .max(100)
    .optional(),
  parentId: z.string().nullable().optional(),
  labels: z.array(LabelWithDetailsSchema).optional(),
});

export const UpdateTeamBodySchema = z.object({
  name: z
    .string()
    .min(1)
    .max(MAX_TEAM_NAME_LENGTH, "Team name must be at most 256 characters")
    .optional(),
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
});

// Team External Group schemas for SSO team sync
export const SelectTeamExternalGroupSchema = createSelectSchema(
  schema.teamExternalGroupsTable,
).omit({ deprecatedRole: true });
export const InsertTeamExternalGroupSchema = createInsertSchema(
  schema.teamExternalGroupsTable,
).omit({ deprecatedRole: true });

export const AddTeamExternalGroupBodySchema = z.object({
  groupIdentifier: z.string().min(1, "Group identifier is required"),
  identityProviderId: z
    .string()
    .min(1)
    .nullish()
    .describe(
      "Match the group only for sign-ins through this identity provider. Omit to match it from any provider.",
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
export type TeamExternalGroup = z.infer<typeof SelectTeamExternalGroupSchema>;
export type InsertTeamExternalGroup = z.infer<
  typeof InsertTeamExternalGroupSchema
>;
export type AddTeamExternalGroupBody = z.infer<
  typeof AddTeamExternalGroupBodySchema
>;
