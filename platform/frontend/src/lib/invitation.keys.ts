/**
 * Query keys for the organization's pending invitations. In a module of their
 * own because the hook that creates an invitation (`organization.query`) and
 * the hooks that list them (`member.query`) must name the same keys, and the
 * second imports the first.
 */
export const invitationKeys = {
  all: ["invitations-paginated"] as const,
  lists: () => [...invitationKeys.all, "list"] as const,
  paginated: (query: Record<string, string | number | undefined>) =>
    [...invitationKeys.lists(), "paginated", query] as const,
  pending: (organizationId: string | undefined) =>
    [...invitationKeys.lists(), "pending", organizationId] as const,
};
