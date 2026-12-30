import {
  ADMIN_ROLE_NAME,
  DEFAULT_ADMIN_EMAIL,
  type Permissions,
  type PredefinedRoleName,
} from "@archestra/shared";
import {
  and,
  count,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  notExists,
  sql,
} from "drizzle-orm";
import config from "@/config";
import db, { schema, type Transaction, withDbTransaction } from "@/database";
import { PreparedQuery } from "@/database/prepared-query";
import logger from "@/logging";
import type { UpdateUser } from "@/types";
import AgentModel from "./agent";
import FileModel from "./file";
import InteractionUserActivityModel from "./interaction-user-activity";
import KbFileModel from "./kb-file";
import McpServerModel from "./mcp-server";
import MemberModel from "./member";
import { retractNocturneUser } from "./nocturne-evidence";
import { port } from "./ports";
import ResourcePermissionPolicyModel from "./resource-permission-policy";
import RoleCompositionModel from "./role-composition";
import SkillModel from "./skill";

class UserModel {
  static async createOrGetExistingDefaultAdminUser({
    email = config.auth.adminDefaultEmail,
    password = config.auth.adminDefaultPassword,
    role = ADMIN_ROLE_NAME,
    name = "Admin",
  }: {
    email?: string;
    password?: string;
    role?: PredefinedRoleName;
    name?: string;
  } = {}) {
    logger.debug(
      { email, role, name },
      "UserModel.createOrGetExistingDefaultAdminUser: starting",
    );
    try {
      const existing = await db
        .select()
        .from(schema.usersTable)
        .where(eq(schema.usersTable.email, email));
      if (existing.length > 0) {
        logger.debug(
          { email },
          "UserModel.createOrGetExistingDefaultAdminUser: user already exists",
        );
        return existing[0];
      }

      // Through a port, loaded on first use, so that merely importing
      // UserModel does not construct the Better Auth instance (which eagerly
      // initializes its context and requires the auth secret). This keeps
      // UserModel usable from standalone scripts that never sign anyone up.
      const result = await (
        await port("authAccounts")
      ).signUpEmail({
        body: {
          email,
          password,
          name,
        },
      });
      if (result) {
        await db
          .update(schema.usersTable)
          .set({
            role,
            emailVerified: true,
          })
          .where(eq(schema.usersTable.email, email));

        logger.debug(
          { email },
          "UserModel.createOrGetExistingDefaultAdminUser: user created successfully",
        );
      }
      return result.user;
    } catch (err) {
      logger.error(
        { err },
        "UserModel.createOrGetExistingDefaultAdminUser: failed to create user",
      );
    }
  }

  /**
   * Get a user by ID with their organization membership.
   *
   * This is what resolves `request.organizationId` for both session and
   * API-key auth (auth/fastify-plugin/middleware.ts), so the membership picked
   * here decides which org a request is scoped to.
   *
   * The ordering is load-bearing for users who belong to more than one org:
   * `limit(1)` on an unordered join lets Postgres return a different membership
   * across queries or plans, which would make org-scoped results flicker. It
   * matches `MemberModel.getFirstMembershipForUser` exactly so the org resolved
   * here agrees with the `activeOrganizationId` better-auth stamps on the
   * session (auth/better-auth.ts session-create hook).
   */
  static async getById(id: string) {
    logger.trace("UserModel.getById: fetching user");
    const [row] = await UserModel.byId.get().execute({ id });
    logger.trace({ found: !!row }, "UserModel.getById: completed");
    if (!row) return row;
    const { membership, ...user } = row;
    // The user's first membership is also their first in its organization,
    // the row MemberModel.getByUserId reads there; a read request keeps it.
    MemberModel.remember(membership);
    return user;
  }

  /** The proxy's acting user and membership, read together for this request. */
  static async getProxyIdentity(userId: string, organizationId: string) {
    const [row] = await UserModel.proxyIdentity
      .get()
      .execute({ userId, organizationId });
    if (!row) return null;
    const { membership, ...user } = row;
    MemberModel.remember(membership);
    return user;
  }

  /**
   * Email only, with no membership requirement (unlike getById's join) —
   * used to label per-user storage folders.
   */
  static async getEmailById(id: string): Promise<string | null> {
    const [row] = await db
      .select({ email: schema.usersTable.email })
      .from(schema.usersTable)
      .where(eq(schema.usersTable.id, id))
      .limit(1);
    return row?.email ?? null;
  }

  /** Display names for several users in one query, keyed by user id. */
  static async getNamesByIds(ids: string[]): Promise<Map<string, string>> {
    if (ids.length === 0) return new Map();
    const rows = await db
      .select({ id: schema.usersTable.id, name: schema.usersTable.name })
      .from(schema.usersTable)
      .where(inArray(schema.usersTable.id, ids));
    return new Map(rows.map((row) => [row.id, row.name]));
  }

  /**
   * Number of users who are not soft-deleted. Used by the enterprise-tier
   * service to apply the small-team free tier: banned users and users who have
   * not signed up yet count, users the identity provider removed do not.
   */
  static async countNotSoftDeleted(): Promise<number> {
    const [row] = await db
      .select({ count: count() })
      .from(schema.usersTable)
      .where(isNull(schema.usersTable.softDeleted));
    return row?.count ?? 0;
  }

  /**
   * Find a user by their email address
   */
  /**
   * Emails are stored lowercase, so the lookup lowercases its input: an IdP
   * such as Entra sends the email claim with the directory's capitals.
   */
  static async findByEmail(email: string) {
    logger.debug({ email }, "UserModel.findByEmail: fetching user");
    const [user] = await db
      .select()
      .from(schema.usersTable)
      .where(eq(schema.usersTable.email, email.toLowerCase()))
      .limit(1);
    logger.debug({ email, found: !!user }, "UserModel.findByEmail: completed");
    return user;
  }

  /** When the user was soft-deleted, or `null` when they are active. */
  static async getSoftDeleted(userId: string): Promise<Date | null> {
    const [row] = await db
      .select({ softDeleted: schema.usersTable.softDeleted })
      .from(schema.usersTable)
      .where(eq(schema.usersTable.id, userId))
      .limit(1);
    return row?.softDeleted ?? null;
  }

  /** Which of the given users are soft-deleted. */
  static async findSoftDeletedIds(userIds: string[]): Promise<Set<string>> {
    if (userIds.length === 0) return new Set();
    const rows = await db
      .select({ id: schema.usersTable.id })
      .from(schema.usersTable)
      .where(
        and(
          inArray(schema.usersTable.id, userIds),
          isNotNull(schema.usersTable.softDeleted),
        ),
      );
    return new Set(rows.map((row) => row.id));
  }

  /** The given users, by user id. */
  static async findByIds(userIds: string[]) {
    const rows =
      userIds.length === 0
        ? []
        : await db
            .select()
            .from(schema.usersTable)
            .where(inArray(schema.usersTable.id, userIds));
    return new Map(rows.map((row) => [row.id, row] as const));
  }

  /** Set when the user was soft-deleted, or `null` to make them active again. */
  static async setSoftDeleted(params: {
    userId: string;
    softDeleted: Date | null;
  }) {
    await db
      .update(schema.usersTable)
      .set({ softDeleted: params.softDeleted, updatedAt: new Date() })
      .where(eq(schema.usersTable.id, params.userId));
  }

  /**
   * Create a user with no `account` row: no password and no linked identity
   * provider yet. The first SSO sign-in with the same email links onto this
   * user (see `accountLinking` in better-auth.ts). Throws on a duplicate email.
   */
  static async createWithoutAccount(params: {
    name: string;
    email: string;
    /** Marks the user as created by SCIM provisioning. */
    scimProvisioned?: boolean;
  }) {
    const now = new Date();
    const [user] = await db
      .insert(schema.usersTable)
      .values({
        id: crypto.randomUUID(),
        name: params.name,
        email: params.email.toLowerCase(),
        emailVerified: false,
        createdAt: now,
        updatedAt: now,
        scimProvisioned: params.scimProvisioned ? now : null,
      })
      .returning();
    return user;
  }

  /**
   * Get all permissions for a user
   */
  static async getUserPermissions(
    userId: string,
    organizationId: string,
  ): Promise<Permissions> {
    return RoleCompositionModel.getUserPermissions({ userId, organizationId });
  }

  /**
   * Get the default admin user by email
   */
  static async getUserWithByDefaultEmail() {
    logger.debug(
      { email: DEFAULT_ADMIN_EMAIL },
      "UserModel.getUserWithByDefaultEmail: fetching default admin user",
    );
    const [adminUser] = await db
      .select()
      .from(schema.usersTable)
      .where(eq(schema.usersTable.email, DEFAULT_ADMIN_EMAIL))
      .limit(1);
    logger.debug(
      { found: !!adminUser },
      "UserModel.getUserWithByDefaultEmail: completed",
    );
    return adminUser;
  }

  /**
   * Update a user with partial data
   */
  static async patch(
    userId: string,
    data: Partial<UpdateUser>,
    tx?: Transaction,
  ) {
    logger.debug({ userId, data }, "UserModel.patch: updating user");
    const dbOrTx = tx ?? db;
    const result = await dbOrTx
      .update(schema.usersTable)
      .set(data)
      .where(eq(schema.usersTable.id, userId));
    logger.debug({ userId }, "UserModel.patch: completed");
    return result;
  }

  /**
   * Delete a user by ID, along with the personal resources that must not
   * outlive them.
   *
   * The cleanup lives HERE and not in better-auth's `user.delete.before`
   * database hook: every real deletion path (member removal, pending-member
   * delete, linked-IdP auth, rejected-SSO cleanup) calls this method, and a
   * raw Drizzle delete does not run better-auth hooks. Cleanup placed in that
   * hook looks correct and never fires.
   *
   * Runs before the delete because it resolves rows through `owner_id`, which
   * the `set null` FK would clear.
   */
  static async delete(userId: string, tx?: Transaction): Promise<boolean> {
    logger.debug("UserModel.delete: deleting user");

    if (tx) {
      await InteractionUserActivityModel.lifecycleFence(tx);
      // Inside a caller's transaction the cleanup MUST run on the same
      // executor: a base-db query under an open transaction deadlocks the
      // single-connection test database, and base-db cleanup would escape the
      // caller's rollback. No best-effort swallowing here either — after a
      // failed statement the transaction is aborted, so the transaction is
      // the unit of success.
      await McpServerModel.purgePersonalServersForUserInTransaction(userId, tx);
      await AgentModel.deletePersonalMcpGatewaysForUser(userId, tx);
      await AgentModel.deletePersonalAgentsForUser({ userId, tx });
      await SkillModel.deletePersonalSkillsForUser(userId, tx);
      await ResourcePermissionPolicyModel.removeUserGrants({ userId, tx });
      await retractNocturneUser(tx, userId);
      await keepOrganizationRecords(tx, userId);
      const result = await tx
        .delete(schema.usersTable)
        .where(eq(schema.usersTable.id, userId))
        .returning();
      const deleted = result.length > 0;
      logger.debug({ deleted }, "UserModel.delete: completed");
      return deleted;
    }

    // Personal MCP installs hold the user's own credentials (OAuth tokens,
    // prompted secrets). `mcp_server.owner_id` is `set null`, so without this
    // the install survives ownerless with its secret bag intact.
    try {
      await McpServerModel.purgePersonalServersForUser(userId);
    } catch (error) {
      // Don't block the deletion on cleanup failure — a user who asked to be
      // removed must still be removed. Individual install failures are already
      // swallowed one level down; this catches a total failure of the query.
      logger.error(
        { err: error, userId },
        "UserModel.delete: failed to purge personal MCP servers",
      );
    }

    // Personal gateways/proxies are agents the deletion guard in
    // routes/agent.ts refuses to delete while `is_personal_gateway` is true,
    // so an orphan here is undeletable. better-auth's hook also does this, for
    // the paths that go through better-auth; both are idempotent.
    try {
      await AgentModel.deletePersonalMcpGatewaysForUser(userId);
    } catch (error) {
      logger.error(
        { err: error, userId },
        "UserModel.delete: failed to delete personal MCP gateways",
      );
    }

    try {
      await AgentModel.deletePersonalAgentsForUser({ userId });
    } catch (error) {
      logger.error(
        { err: error, userId },
        "UserModel.delete: failed to delete personal agents",
      );
    }

    // Personal skills would otherwise survive as active orphans:
    // `skills.author_id` is `set null`, and a personal row without an author
    // has no author URI segment, so no `skill://` URI can name it and no one
    // can see or edit it. Soft-deleted, so nothing here can fail on a FK.
    try {
      await SkillModel.deletePersonalSkillsForUser(userId);
    } catch (error) {
      logger.error(
        { err: error, userId },
        "UserModel.delete: failed to delete personal skills",
      );
    }

    try {
      await UserModel.removeGrants({ userId });
    } catch (error) {
      logger.error(
        { err: error, userId },
        "UserModel.delete: failed to remove the user's permission grants",
      );
    }

    // Not best-effort: with these rows still pointing at the user, the row
    // delete below is the statement that times out.
    while (
      (await UserModel.detachLogRows({
        userId,
        batchSize: LOG_ROW_DETACH_BATCH_SIZE,
      })) > 0
    );

    const deleted = await UserModel.deleteRowWithNocturneEvidence(userId);
    logger.debug({ deleted }, "UserModel.delete: completed");
    return deleted;
  }

  /**
   * Delete the user row, their nocturne evidence leaving every proposal and
   * label with it, in one transaction: a failure keeps the user rather than
   * half of them. Also the last step of better-auth's deletion hook, whose
   * own delete then finds no row.
   */
  static async deleteRowWithNocturneEvidence(userId: string): Promise<boolean> {
    const result = await withDbTransaction(async (deleting) => {
      await retractNocturneUser(deleting, userId);
      await keepOrganizationRecords(deleting, userId);
      return deleting
        .delete(schema.usersTable)
        .where(eq(schema.usersTable.id, userId))
        .returning();
    });
    return result.length > 0;
  }

  /**
   * Clear the user from at most `batchSize` rows of each of the largest
   * tables that reference them, and return how many rows changed. The row
   * delete would clear them all through `ON DELETE SET NULL`, in one statement
   * that rewrites every one of the user's LLM and tool-call log rows and can
   * outlast the statement timeout. Called until it returns 0, each call is a
   * short statement on its own, and the row delete has nothing left to rewrite
   * there.
   */
  static async detachLogRows(params: {
    userId: string;
    batchSize: number;
  }): Promise<number> {
    const { userId, batchSize } = params;
    const interactions = await db
      .update(schema.interactionsTable)
      .set({ userId: null })
      .where(
        inArray(
          schema.interactionsTable.id,
          db
            .select({ id: schema.interactionsTable.id })
            .from(schema.interactionsTable)
            .where(eq(schema.interactionsTable.userId, userId))
            .limit(batchSize),
        ),
      )
      .returning({ id: schema.interactionsTable.id });
    const toolCalls = await db
      .update(schema.mcpToolCallsTable)
      .set({ userId: null })
      .where(
        inArray(
          schema.mcpToolCallsTable.id,
          db
            .select({ id: schema.mcpToolCallsTable.id })
            .from(schema.mcpToolCallsTable)
            .where(eq(schema.mcpToolCallsTable.userId, userId))
            .limit(batchSize),
        ),
      )
      .returning({ id: schema.mcpToolCallsTable.id });
    return interactions.length + toolCalls.length;
  }

  /**
   * Whether more than `limit` rows of the largest tables reference the user.
   * Reads at most `limit + 1` index entries per table.
   */
  static async hasMoreLogRowsThan(params: {
    userId: string;
    limit: number;
  }): Promise<boolean> {
    const { userId, limit } = params;
    const interactions = await db
      .select({ id: schema.interactionsTable.id })
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.userId, userId))
      .limit(limit + 1);
    if (interactions.length > limit) return true;
    const toolCalls = await db
      .select({ id: schema.mcpToolCallsTable.id })
      .from(schema.mcpToolCallsTable)
      .where(eq(schema.mcpToolCallsTable.userId, userId))
      .limit(limit + 1 - interactions.length);
    return interactions.length + toolCalls.length > limit;
  }

  /**
   * Close an account whose deletion finishes in the background, in one
   * transaction. From here the user cannot sign in or call the API
   * (`soft_deleted`, as for a user the identity provider deactivated, and
   * `banned`), has no session and no sign-in method, and their email is free
   * for a new invitation or sign-up. `ban_reason` is how the deletion sweep
   * finds the row again. Returns false when the user no longer exists.
   */
  static async markPendingDeletion(userId: string): Promise<boolean> {
    const now = new Date();
    return withDbTransaction(async (tx) => {
      const marked = await tx
        .update(schema.usersTable)
        .set({
          softDeleted: sql`coalesce(${schema.usersTable.softDeleted}, ${now})`,
          banned: true,
          banReason: PENDING_DELETION_BAN_REASON,
          banExpires: null,
          email: `pending-deletion+${userId}@deleted.invalid`,
          updatedAt: now,
        })
        .where(eq(schema.usersTable.id, userId))
        .returning({ id: schema.usersTable.id });
      if (marked.length === 0) return false;
      await tx
        .delete(schema.sessionsTable)
        .where(eq(schema.sessionsTable.userId, userId));
      await tx
        .delete(schema.accountsTable)
        .where(eq(schema.accountsTable.userId, userId));
      return true;
    });
  }

  /** Whether the account is closed and waiting for its deletion to finish. */
  static async isPendingDeletion(userId: string): Promise<boolean> {
    const [row] = await db
      .select({ banReason: schema.usersTable.banReason })
      .from(schema.usersTable)
      .where(eq(schema.usersTable.id, userId))
      .limit(1);
    return row?.banReason === PENDING_DELETION_BAN_REASON;
  }

  /**
   * Users closed for deletion before `before` who still exist, oldest first:
   * the task that was to delete them has had its time.
   */
  static async findPendingDeletionIds(params: {
    before: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await db
      .select({ id: schema.usersTable.id })
      .from(schema.usersTable)
      .where(
        and(
          eq(schema.usersTable.banReason, PENDING_DELETION_BAN_REASON),
          lt(schema.usersTable.updatedAt, params.before),
        ),
      )
      .orderBy(schema.usersTable.updatedAt)
      .limit(params.limit);
    return rows.map((row) => row.id);
  }

  /**
   * Users who belong to no organization and have not changed since `before`:
   * what a member removal leaves when it loses its user delete. A user between
   * sign-up and their first membership is newer than that.
   */
  static async findWithoutMembershipIds(params: {
    before: Date;
    limit: number;
  }): Promise<string[]> {
    const rows = await db
      .select({ id: schema.usersTable.id })
      .from(schema.usersTable)
      .where(
        and(
          lt(schema.usersTable.createdAt, params.before),
          lt(schema.usersTable.updatedAt, params.before),
          sql`${schema.usersTable.banReason} is distinct from ${PENDING_DELETION_BAN_REASON}`,
          notExists(
            db
              .select({ id: schema.membersTable.id })
              .from(schema.membersTable)
              .where(eq(schema.membersTable.userId, schema.usersTable.id)),
          ),
        ),
      )
      .orderBy(schema.usersTable.updatedAt)
      .limit(params.limit);
    return rows.map((row) => row.id);
  }

  /**
   * Take the user's grants out of every permission policy, in one
   * organization (they left it) or in all of them (they are being deleted),
   * and rewrite the retrieval ACLs of the knowledge files and bases that
   * named them. A deactivated user keeps theirs, so restoring them gives
   * their access back.
   */
  static async removeGrants(params: {
    userId: string;
    organizationId?: string;
  }): Promise<void> {
    const changed =
      await ResourcePermissionPolicyModel.removeUserGrants(params);
    await KbFileModel.refreshDocumentAclForPolicies(changed);
  }
  private static readonly byId = new PreparedQuery((database) =>
    database
      .select({
        ...getTableColumns(schema.usersTable),
        organizationId: schema.membersTable.organizationId,
        membership: getTableColumns(schema.membersTable),
      })
      .from(schema.usersTable)
      .innerJoin(
        schema.membersTable,
        eq(schema.usersTable.id, schema.membersTable.userId),
      )
      .where(eq(schema.usersTable.id, sql.placeholder("id")))
      .orderBy(schema.membersTable.createdAt, schema.membersTable.id)
      .limit(1)
      .prepare("archestra_user_by_id_with_membership"),
  );

  private static readonly proxyIdentity = new PreparedQuery((database) =>
    database
      .select({
        id: schema.usersTable.id,
        email: schema.usersTable.email,
        name: schema.usersTable.name,
        membership: getTableColumns(schema.membersTable),
      })
      .from(schema.usersTable)
      .innerJoin(
        schema.membersTable,
        eq(schema.usersTable.id, schema.membersTable.userId),
      )
      .where(
        and(
          eq(schema.usersTable.id, sql.placeholder("userId")),
          eq(
            schema.membersTable.organizationId,
            sql.placeholder("organizationId"),
          ),
        ),
      )
      .orderBy(schema.membersTable.createdAt, schema.membersTable.id)
      .limit(1)
      .prepare("archestra_proxy_user_identity"),
  );
}

export default UserModel;

/** `user.ban_reason` of an account whose deletion finishes in the background. */
const PENDING_DELETION_BAN_REASON = "pending-deletion";

/**
 * Rows per statement when clearing a user from the log tables. Small enough
 * that one statement stays far below the statement timeout on tables where
 * every changed row also rewrites its index entries and fires the usage
 * rollup triggers.
 */
const LOG_ROW_DETACH_BATCH_SIZE = 500;

// ===================================================================
// Internal helpers
// ===================================================================

/**
 * What belongs to the organization outlives the person who made it. Their
 * foreign keys to the user cascade, so they are cleared before the user row
 * goes: otherwise a team would go too, with its members, synced groups and
 * everything shared with it, and so would an identity provider, with
 * everyone's single sign-on. A team normally has a new owner by now (the
 * handoff in services/owned-resource-handoff); this covers the one that has
 * not, such as when no admin is left to take it.
 */
async function keepOrganizationRecords(
  tx: Transaction,
  userId: string,
): Promise<void> {
  await tx
    .update(schema.teamsTable)
    .set({ createdBy: null })
    .where(eq(schema.teamsTable.createdBy, userId));
  await tx
    .update(schema.identityProvidersTable)
    .set({ userId: null })
    .where(eq(schema.identityProvidersTable.userId, userId));
  await FileModel.keepProjectFiles({ authorId: userId, tx });
}
