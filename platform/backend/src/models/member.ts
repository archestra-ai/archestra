import {
  ADMIN_ROLE_NAME,
  type AnyRoleName,
  type CursorQuery,
  OWNER_ROLE_NAME,
} from "@archestra/shared";
import {
  and,
  count,
  eq,
  exists,
  gte,
  inArray,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { requestScope } from "@/auth/request-scope";
import { syncSystemRoleWithOrgPermissions } from "@/auth/system-role-sync";
import db, { schema, type Transaction } from "@/database";
import { PreparedQuery } from "@/database/prepared-query";
import {
  createCursorPaginatedResult,
  createPaginatedResult,
  decodeCursor,
} from "@/database/utils/pagination";
import { buildTokenizedSearchFilter } from "@/database/utils/text-search";
import logger from "@/logging";
import TeamModel from "./team";

class MemberModel {
  /**
   * Create a new member (user-organization relationship)
   */
  static async create(
    userId: string,
    organizationId: string,
    role: AnyRoleName,
  ) {
    logger.debug(
      { userId, organizationId, role },
      "MemberModel.create: creating member",
    );
    const result = await db
      .insert(schema.membersTable)
      .values({
        id: crypto.randomUUID(),
        organizationId,
        userId,
        role,
        createdAt: new Date(),
      })
      .returning();
    logger.debug(
      { userId, organizationId, memberId: result[0]?.id },
      "MemberModel.create: completed",
    );
    await syncSystemRoleWithOrgPermissions(userId, organizationId);
    return result;
  }

  static async findOrganizationIdsByUserId(userId: string): Promise<string[]> {
    const rows = await db
      .selectDistinct({ organizationId: schema.membersTable.organizationId })
      .from(schema.membersTable)
      .where(eq(schema.membersTable.userId, userId));
    return rows.map((row) => row.organizationId);
  }

  static async findOrganizationIdsJoinedSince(params: {
    userId: string;
    since: Date;
  }): Promise<string[]> {
    const rows = await db
      .selectDistinct({ organizationId: schema.membersTable.organizationId })
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.userId, params.userId),
          gte(schema.membersTable.createdAt, params.since),
        ),
      );
    return rows.map((row) => row.organizationId);
  }

  /**
   * Get a member by their member ID
   */
  static async getById(memberId: string) {
    logger.debug({ memberId }, "MemberModel.getById: fetching member");
    const [member] = await db
      .select()
      .from(schema.membersTable)
      .where(eq(schema.membersTable.id, memberId))
      .limit(1);
    logger.debug(
      { memberId, found: !!member },
      "MemberModel.getById: completed",
    );
    return member;
  }

  /**
   * Get a member by user ID and organization ID.
   *
   * The member table has no unique constraint on (userId, organizationId).
   * Order by createdAt so a stale duplicate row can't shadow the seeded one:
   * the original membership is always older than any later duplicate created
   * (e.g. by an auto-accepted invitation), so it wins.
   */
  static async getByUserId(userId: string, organizationId: string) {
    // A read request's auth, permission and grant lookups all start here;
    // its scope reads the row once. Each caller gets its own copy.
    const member = await requestScope.memo(
      `member\0${organizationId}\0${userId}`,
      async () => {
        const [row] = await MemberModel.byUserAndOrganization
          .get()
          .execute({ userId, organizationId });
        return row;
      },
    );
    return member && { ...member };
  }

  static async hasMembership(userId: string, organizationId: string) {
    const [row] = await db
      .select({ id: schema.membersTable.id })
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.userId, userId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    return Boolean(row);
  }

  /**
   * Hand {@link getByUserId} a member row this read request already read, the
   * one it would return for the row's user and organization.
   */
  static remember(member: typeof schema.membersTable.$inferSelect): void {
    void requestScope.memo(
      `member\0${member.organizationId}\0${member.userId}`,
      async () => member,
    );
  }

  /**
   * Get the first membership for a user (any organization).
   * Used when setting initial active organization on sign-in.
   */
  static async getFirstMembershipForUser(userId: string) {
    logger.debug(
      { userId },
      "MemberModel.getFirstMembershipForUser: fetching first membership",
    );
    const [member] = await db
      .select()
      .from(schema.membersTable)
      .where(eq(schema.membersTable.userId, userId))
      .orderBy(schema.membersTable.createdAt, schema.membersTable.id)
      .limit(1);
    logger.debug(
      { userId, found: !!member, organizationId: member?.organizationId },
      "MemberModel.getFirstMembershipForUser: completed",
    );
    return member;
  }

  /**
   * The organization's longest-standing active admin other than `excludeUserId`.
   * Receives a departing member's shared resources when nobody else is named.
   * `role` can hold several comma-separated roles; better-auth's `owner` role
   * counts as admin while no custom role has taken the name.
   */
  static async findLongestStandingAdmin(params: {
    organizationId: string;
    excludeUserId: string;
  }): Promise<string | null> {
    const members = schema.membersTable;
    const users = schema.usersTable;
    const [row] = await db
      .select({ userId: members.userId })
      .from(members)
      .innerJoin(users, eq(users.id, members.userId))
      .where(
        and(
          eq(members.organizationId, params.organizationId),
          ne(members.userId, params.excludeUserId),
          isNull(users.softDeleted),
          or(
            sql`${ADMIN_ROLE_NAME} = ANY(string_to_array(${members.role}, ','))`,
            and(
              sql`${OWNER_ROLE_NAME} = ANY(string_to_array(${members.role}, ','))`,
              notExists(
                db
                  .select({ id: schema.organizationRolesTable.id })
                  .from(schema.organizationRolesTable)
                  .where(
                    and(
                      eq(
                        schema.organizationRolesTable.organizationId,
                        params.organizationId,
                      ),
                      eq(schema.organizationRolesTable.role, OWNER_ROLE_NAME),
                    ),
                  ),
              ),
            ),
          ),
        ),
      )
      .orderBy(members.createdAt, members.id)
      .limit(1);
    return row?.userId ?? null;
  }

  /**
   * Count memberships for a user across all organizations
   * Used to check if user should be deleted after member removal
   */
  static async countByUserId(
    userId: string,
    tx?: Transaction,
  ): Promise<number> {
    logger.debug({ userId }, "MemberModel.countByUserId: counting memberships");
    const dbOrTx = tx ?? db;
    const [result] = await dbOrTx
      .select({ count: count() })
      .from(schema.membersTable)
      .where(eq(schema.membersTable.userId, userId));
    const memberCount = result?.count ?? 0;
    logger.debug(
      { userId, count: memberCount },
      "MemberModel.countByUserId: completed",
    );
    return memberCount;
  }

  /**
   * Check if a user has any memberships remaining
   */
  static async hasAnyMembership(
    userId: string,
    tx?: Transaction,
  ): Promise<boolean> {
    logger.debug(
      { userId },
      "MemberModel.hasAnyMembership: checking for memberships",
    );
    const memberCount = await MemberModel.countByUserId(userId, tx);
    const hasMembership = memberCount > 0;
    logger.debug(
      { userId, hasMembership },
      "MemberModel.hasAnyMembership: completed",
    );
    return hasMembership;
  }

  static async deleteAllByUserId(userId: string, tx?: Transaction) {
    logger.debug(
      { userId },
      "MemberModel.deleteAllByUserId: deleting memberships",
    );
    const dbOrTx = tx ?? db;
    const deleted = await dbOrTx
      .delete(schema.membersTable)
      .where(eq(schema.membersTable.userId, userId))
      .returning({ id: schema.membersTable.id });
    logger.debug(
      { userId, count: deleted.length },
      "MemberModel.deleteAllByUserId: completed",
    );
    return deleted.length;
  }

  /**
   * Update a member's role
   */
  static async updateRole(
    userId: string,
    organizationId: string,
    newRole: AnyRoleName,
  ) {
    logger.debug(
      { userId, organizationId, newRole },
      "MemberModel.updateRole: updating member role",
    );
    const result = await db
      .update(schema.membersTable)
      .set({ role: newRole })
      .where(
        and(
          eq(schema.membersTable.userId, userId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .returning();
    logger.debug(
      { userId, organizationId, updated: !!result[0], newRole },
      "MemberModel.updateRole: completed",
    );
    if (result[0]) {
      await syncSystemRoleWithOrgPermissions(userId, organizationId);
    }
    return result[0];
  }

  /** Bounded identity-only picker with the same visibility as the full directory. */
  static async findOptions(params: {
    organizationId: string;
    viewerId: string;
    canSeeAllMembers: boolean;
    pagination: CursorQuery;
    search?: string;
    searchMode: "name" | "name_or_email";
    ids?: string[];
    emails?: string[];
  }) {
    const viewerMembership = alias(
      schema.teamMembersTable,
      "viewer_membership",
    );
    const table = schema.usersTable;
    const cursor = decodeCursor(params.pagination.cursor);
    // Whoever manages a team sees the members of it and of the teams below.
    const managedTeamIds = params.canSeeAllMembers
      ? []
      : await TeamModel.getManagedTeamIds(
          params.viewerId,
          params.organizationId,
        );
    const visible = params.canSeeAllMembers
      ? undefined
      : and(
          sql`${table.id} <> ${params.viewerId}`,
          or(
            managedTeamIds.length
              ? sql`EXISTS (SELECT 1 FROM team lead_team
            WHERE ${inArray(sql`lead_team.id`, managedTeamIds)}
              AND lead_team.organization_id = ${params.organizationId}
              AND ${TeamModel.effectiveMembershipCondition({ userId: table.id, teamIdColumn: sql`lead_team.id` })})`
              : undefined,
            exists(
              db
                .select({ one: sql`1` })
                .from(viewerMembership)
                .innerJoin(
                  schema.teamMembersTable,
                  eq(viewerMembership.teamId, schema.teamMembersTable.teamId),
                )
                .innerJoin(
                  schema.teamsTable,
                  eq(schema.teamsTable.id, viewerMembership.teamId),
                )
                .where(
                  and(
                    eq(viewerMembership.userId, params.viewerId),
                    eq(schema.teamMembersTable.userId, table.id),
                    eq(schema.teamsTable.organizationId, params.organizationId),
                  ),
                ),
            ),
          ),
        );
    const rows = await db
      .select({ id: table.id, name: table.name, email: table.email })
      .from(schema.membersTable)
      .innerJoin(table, eq(schema.membersTable.userId, table.id))
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          visible,
          params.ids
            ? sql`${table.id} = ANY(${sql.param(params.ids)}::text[])`
            : undefined,
          params.emails
            ? sql`lower(${table.email}) = ANY(${sql.param(params.emails.map((email) => email.toLowerCase()))}::text[])`
            : undefined,
          params.search?.trim()
            ? params.searchMode === "name"
              ? or(
                  buildTokenizedSearchFilter({
                    query: params.search,
                    columns: [table.name],
                  }),
                  and(
                    eq(table.name, ""),
                    buildTokenizedSearchFilter({
                      query: params.search,
                      columns: [table.id],
                    }),
                  ),
                )
              : buildTokenizedSearchFilter({
                  query: params.search,
                  columns: [table.name, table.email],
                })
            : undefined,
          cursor
            ? sql`(${table.name} COLLATE "C", ${table.id} COLLATE "C") > (${cursor.value} COLLATE "C", ${cursor.id} COLLATE "C")`
            : undefined,
        ),
      )
      .orderBy(sql`${table.name} COLLATE "C"`, sql`${table.id} COLLATE "C"`)
      .limit(params.pagination.limit + 1);
    return createCursorPaginatedResult(rows, params.pagination, (row) => ({
      value: row.name,
      id: row.id,
    }));
  }

  /**
   * One page of the organization's members other than `excludeUserId`, with
   * their org role, ordered by name. `search` matches name or email.
   */
  static async findImpersonationCandidates(params: {
    organizationId: string;
    excludeUserId: string;
    pagination: CursorQuery;
    search?: string;
  }) {
    const table = schema.usersTable;
    const cursor = decodeCursor(params.pagination.cursor);
    const rows = await db
      .select({
        id: table.id,
        name: table.name,
        email: table.email,
        role: schema.membersTable.role,
      })
      .from(schema.membersTable)
      .innerJoin(table, eq(schema.membersTable.userId, table.id))
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          ne(table.id, params.excludeUserId),
          params.search?.trim()
            ? buildTokenizedSearchFilter({
                query: params.search,
                columns: [table.name, table.email],
              })
            : undefined,
          cursor
            ? sql`(${table.name} COLLATE "C", ${table.id} COLLATE "C") > (${cursor.value} COLLATE "C", ${cursor.id} COLLATE "C")`
            : undefined,
        ),
      )
      .orderBy(sql`${table.name} COLLATE "C"`, sql`${table.id} COLLATE "C"`)
      .limit(params.pagination.limit + 1);
    return createCursorPaginatedResult(rows, params.pagination, (row) => ({
      value: row.name,
      id: row.id,
    }));
  }

  /** At most `limit` member emails of the organization. */
  static async findEmailsByOrganization(params: {
    organizationId: string;
    limit: number;
  }): Promise<string[]> {
    const rows = await db
      .select({ email: schema.usersTable.email })
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(eq(schema.membersTable.organizationId, params.organizationId))
      // The audience roster is digested as a list, so its order must not
      // depend on how the rows happen to be stored.
      .orderBy(schema.usersTable.email)
      .limit(params.limit);
    return rows.map((row) => row.email);
  }

  /**
   * Members of the organization whose user id is in `userIds`, with user
   * details. Lets a caller resolve a known subset without scanning the full
   * roster.
   */
  static async findByUserIdsInOrganization(params: {
    organizationId: string;
    userIds: string[];
  }) {
    const { organizationId, userIds } = params;
    if (userIds.length === 0) {
      return [];
    }
    return db
      .select({
        id: schema.usersTable.id,
        name: schema.usersTable.name,
        email: schema.usersTable.email,
        role: schema.membersTable.role,
        systemRole: schema.usersTable.role,
      })
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.organizationId, organizationId),
          inArray(schema.usersTable.id, userIds),
        ),
      )
      .orderBy(schema.usersTable.name);
  }

  static async findUserIdsInOrganization(params: {
    organizationId: string;
    userIds: string[];
  }): Promise<string[]> {
    if (params.userIds.length === 0) {
      return [];
    }

    const rows = await db
      .select({ userId: schema.membersTable.userId })
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          inArray(schema.membersTable.userId, params.userIds),
        ),
      );

    return rows.map((row) => row.userId);
  }

  /**
   * The given users' details, limited to members of the organization that
   * match `search` against name or email. Unordered.
   */
  static async findUsersInOrganization(params: {
    organizationId: string;
    userIds: string[];
    search?: string;
  }): Promise<MemberUser[]> {
    if (params.userIds.length === 0) return [];
    return db
      .select(memberUserSelection)
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          inArray(schema.membersTable.userId, params.userIds),
          memberUserSearchFilter(params.search),
        ),
      );
  }

  /** How many members of the organization match `search` on name or email. */
  static async countUsersInOrganization(params: {
    organizationId: string;
    search?: string;
  }): Promise<number> {
    const [row] = await db
      .select({ count: count() })
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          memberUserSearchFilter(params.search),
        ),
      );
    return row?.count ?? 0;
  }

  /**
   * A name-ordered page of the organization's members matching `search`,
   * skipping `excludeUserIds`. Ordered by the `user_name_idx` btree so a page
   * never sorts the whole roster.
   */
  static async findUsersInOrganizationPage(params: {
    organizationId: string;
    search?: string;
    excludeUserIds: string[];
    limit: number;
    offset: number;
  }): Promise<MemberUser[]> {
    return db
      .select(memberUserSelection)
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.organizationId, params.organizationId),
          memberUserSearchFilter(params.search),
          params.excludeUserIds.length > 0
            ? notInArray(schema.membersTable.userId, params.excludeUserIds)
            : undefined,
        ),
      )
      .orderBy(schema.usersTable.name, schema.usersTable.id)
      .limit(params.limit)
      .offset(params.offset);
  }

  /**
   * Get paginated members of an organization with optional filters
   */
  static async findAllPaginated(params: {
    organizationId: string;
    pagination: { limit: number; offset: number };
    name?: string;
    role?: string;
  }) {
    const { organizationId, pagination, name, role } = params;
    // Every token has to land somewhere, but not necessarily in the same
    // field or the order it was typed — so "Ada Lovelace" still finds a
    // directory-synced "Lovelace, Ada M.".
    const searchFilter = buildTokenizedSearchFilter({
      query: name,
      columns: [schema.usersTable.name, schema.usersTable.email],
    });

    const filters = [
      eq(schema.membersTable.organizationId, organizationId),
      ...(role
        ? [
            sql`${role} = ANY(string_to_array(${schema.membersTable.role}, ','))`,
          ]
        : []),
      ...(searchFilter ? [searchFilter] : []),
    ];

    const [data, totalResult] = await Promise.all([
      db
        .select({
          id: schema.membersTable.id,
          userId: schema.membersTable.userId,
          role: schema.membersTable.role,
          createdAt: schema.membersTable.createdAt,
          name: schema.usersTable.name,
          email: schema.usersTable.email,
          image: schema.usersTable.image,
          // Nullable in the schema despite the default; coalesced below.
          twoFactorEnabled: schema.usersTable.twoFactorEnabled,
          softDeleted: schema.usersTable.softDeleted,
        })
        .from(schema.membersTable)
        .innerJoin(
          schema.usersTable,
          eq(schema.membersTable.userId, schema.usersTable.id),
        )
        .where(and(...filters))
        .orderBy(schema.usersTable.name)
        .limit(pagination.limit)
        .offset(pagination.offset),
      db
        .select({ count: count() })
        .from(schema.membersTable)
        .innerJoin(
          schema.usersTable,
          eq(schema.membersTable.userId, schema.usersTable.id),
        )
        .where(and(...filters)),
    ]);

    const total = totalResult[0]?.count ?? 0;
    return createPaginatedResult(
      data.map((row) => ({
        ...row,
        twoFactorEnabled: row.twoFactorEnabled ?? false,
      })),
      total,
      pagination,
    );
  }

  /**
   * Find a member by user ID or email within an organization
   */
  static async findByIdOrEmail(idOrEmail: string, organizationId: string) {
    logger.debug(
      { idOrEmail, organizationId },
      "MemberModel.findByIdOrEmail: fetching member",
    );
    const [result] = await db
      .select({
        id: schema.usersTable.id,
        name: schema.usersTable.name,
        email: schema.usersTable.email,
        role: schema.membersTable.role,
      })
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.organizationId, organizationId),
          or(
            eq(schema.usersTable.id, idOrEmail),
            eq(schema.usersTable.email, idOrEmail),
          ),
        ),
      )
      .limit(1);
    logger.debug(
      { idOrEmail, organizationId, found: !!result },
      "MemberModel.findByIdOrEmail: completed",
    );
    return result;
  }

  /**
   * Delete a member by member ID or user ID + organization ID
   */
  static async deleteByMemberOrUserId(
    memberIdOrUserId: string,
    organizationId: string,
    tx?: Transaction,
  ) {
    logger.debug(
      { memberIdOrUserId, organizationId },
      "MemberModel.deleteByMemberOrUserId: deleting member",
    );
    const dbOrTx = tx ?? db;
    // Try to delete by member ID first
    let deleted = await dbOrTx
      .delete(schema.membersTable)
      .where(eq(schema.membersTable.id, memberIdOrUserId))
      .returning();

    // If not found, try by user ID + organization ID
    if (!deleted[0] && organizationId) {
      deleted = await dbOrTx
        .delete(schema.membersTable)
        .where(
          and(
            eq(schema.membersTable.userId, memberIdOrUserId),
            eq(schema.membersTable.organizationId, organizationId),
          ),
        )
        .returning();
    }

    logger.debug(
      { memberIdOrUserId, organizationId, deleted: !!deleted[0] },
      "MemberModel.deleteByMemberOrUserId: completed",
    );
    return deleted[0];
  }

  static async findByIdInOrganization(
    memberId: string,
    organizationId: string,
  ) {
    const [member] = await db
      .select()
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.id, memberId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    return member;
  }

  static async deleteByIdInOrganization(
    memberId: string,
    organizationId: string,
  ) {
    const [deleted] = await db
      .delete(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.id, memberId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .returning();
    return deleted;
  }

  /** Deletes only while the member still has the expected signup state. */
  static async deleteClassifiedByUserInOrganization(params: {
    userId: string;
    organizationId: string;
    accepted: boolean;
  }) {
    const accountQuery = db
      .select({ one: sql`1` })
      .from(schema.accountsTable)
      .where(eq(schema.accountsTable.userId, schema.membersTable.userId));
    return db
      .delete(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.userId, params.userId),
          eq(schema.membersTable.organizationId, params.organizationId),
          params.accepted ? exists(accountQuery) : notExists(accountQuery),
        ),
      )
      .returning();
  }
  /**
   * Set the default agent for a member
   */
  static async setDefaultAgent(
    userId: string,
    organizationId: string,
    agentId: string | null,
  ) {
    await db
      .update(schema.membersTable)
      .set({ defaultAgentId: agentId })
      .where(
        and(
          eq(schema.membersTable.userId, userId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      );
  }

  /**
   * Get the default agent ID for a member
   */
  static async getDefaultAgentId(
    userId: string,
    organizationId: string,
  ): Promise<string | null> {
    const [member] = await db
      .select({ defaultAgentId: schema.membersTable.defaultAgentId })
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.userId, userId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    return member?.defaultAgentId ?? null;
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select()
      .from(schema.membersTable)
      .where(
        and(
          eq(schema.membersTable.id, id),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (!row) return null;

    return {
      id: row.id,
      organizationId: row.organizationId,
      userId: row.userId,
      role: row.role,
      createdAt: row.createdAt.toISOString(),
    };
  }

  static async findByUserIdForAudit(
    userId: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select({
        member: schema.membersTable,
        email: schema.usersTable.email,
        softDeleted: schema.usersTable.softDeleted,
      })
      .from(schema.membersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.membersTable.userId, schema.usersTable.id),
      )
      .where(
        and(
          eq(schema.membersTable.userId, userId),
          eq(schema.membersTable.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (!row) return null;

    return {
      id: row.member.id,
      organizationId: row.member.organizationId,
      userId: row.member.userId,
      role: row.member.role,
      defaultAgentId: row.member.defaultAgentId ?? null,
      createdAt: row.member.createdAt.toISOString(),
      email: row.email,
      // When the identity provider deactivated the user through SCIM.
      softDeleted: row.softDeleted?.toISOString() ?? null,
    };
  }

  /**
   * Drop `agentId` as anyone's personal default. Called when the agent is
   * deleted: the pointer records a deliberate choice, and the choice is no
   * longer available. Those members fall back to the organization default (or
   * their own personal chat agent) until they pick again.
   *
   * Mirrors {@link ProjectModel.clearDefaultAgent}: a restore does NOT bring
   * the pointer back, for the same reason projects do not silently re-pin.
   */
  static async clearDefaultAgent(
    agentId: string,
    tx?: Transaction,
  ): Promise<void> {
    const executor = tx ?? db;
    await executor
      .update(schema.membersTable)
      .set({ defaultAgentId: null })
      .where(eq(schema.membersTable.defaultAgentId, agentId));
  }

  private static readonly byUserAndOrganization = new PreparedQuery(
    (database) =>
      database
        .select()
        .from(schema.membersTable)
        .where(
          and(
            eq(schema.membersTable.userId, sql.placeholder("userId")),
            eq(
              schema.membersTable.organizationId,
              sql.placeholder("organizationId"),
            ),
          ),
        )
        .orderBy(schema.membersTable.createdAt, schema.membersTable.id)
        .limit(1)
        .prepare("archestra_member_by_user_and_organization"),
  );
}

type MemberUser = {
  userId: string;
  name: string;
  email: string;
  image: string | null;
};

const memberUserSelection = {
  userId: schema.membersTable.userId,
  name: schema.usersTable.name,
  email: schema.usersTable.email,
  image: schema.usersTable.image,
};

function memberUserSearchFilter(search: string | undefined) {
  return buildTokenizedSearchFilter({
    query: search,
    columns: [schema.usersTable.name, schema.usersTable.email],
  });
}

export default MemberModel;
