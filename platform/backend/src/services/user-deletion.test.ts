import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { MemberModel, UserModel } from "@/models";
import {
  handleUserDeletion,
  handleUserDeletionSweep,
} from "@/task-queue/handlers/user-deletion-handler";
import { afterEach, describe, expect, test, vi } from "@/test";
import { removeMemberTarget } from "./member-removal";

afterEach(() => {
  vi.restoreAllMocks();
});

async function userRow(userId: string) {
  const [row] = await db
    .select()
    .from(schema.usersTable)
    .where(eq(schema.usersTable.id, userId));
  return row;
}

async function queuedDeletions(userId: string) {
  const tasks = await db
    .select({ payload: schema.tasksTable.payload })
    .from(schema.tasksTable)
    .where(
      and(
        eq(schema.tasksTable.taskType, "user_deletion"),
        eq(schema.tasksTable.status, "pending"),
      ),
    );
  return tasks.filter((task) => task.payload.userId === userId);
}

async function age(userId: string, minutes: number) {
  const then = new Date(Date.now() - minutes * 60 * 1000);
  await db
    .update(schema.usersTable)
    .set({ createdAt: then, updatedAt: then })
    .where(eq(schema.usersTable.id, userId));
}

describe("member removal when the user delete cannot finish in the request", () => {
  test("closes the account and queues the deletion when the delete fails", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeSession,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const actor = await makeUser();
    const removed = await makeUser({ email: "leaver@example.com" });
    const member = await makeMember(removed.id, organization.id);
    await makeAccount(removed.id);
    await makeSession(removed.id);
    const realDelete = UserModel.delete.bind(UserModel);
    const deleteUser = vi
      .spyOn(UserModel, "delete")
      .mockRejectedValueOnce(
        new Error("canceling statement due to statement timeout"),
      );

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    // The row is still there, and is no longer an account anyone can use.
    const closed = await userRow(removed.id);
    expect(closed.softDeleted).not.toBeNull();
    expect(closed.banned).toBe(true);
    expect(closed.email).not.toBe("leaver@example.com");
    expect(
      await db
        .select()
        .from(schema.sessionsTable)
        .where(eq(schema.sessionsTable.userId, removed.id)),
    ).toEqual([]);
    expect(
      await db
        .select()
        .from(schema.accountsTable)
        .where(eq(schema.accountsTable.userId, removed.id)),
    ).toEqual([]);
    expect(await queuedDeletions(removed.id)).toHaveLength(1);

    deleteUser.mockImplementation(realDelete);
    await handleUserDeletion({ userId: removed.id });
    expect(await userRow(removed.id)).toBeUndefined();
  });

  test("defers a user with a long log history without deleting in the request", async ({
    makeAccount,
    makeAgent,
    makeInteraction,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const actor = await makeUser();
    const removed = await makeUser();
    const member = await makeMember(removed.id, organization.id);
    await makeAccount(removed.id);
    const agent = await makeAgent({ organizationId: organization.id });
    const interaction = await makeInteraction(agent.id, {
      userId: removed.id,
    });
    vi.spyOn(UserModel, "hasMoreLogRowsThan").mockResolvedValue(true);
    const deleteUser = vi.spyOn(UserModel, "delete");

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(deleteUser).not.toHaveBeenCalled();
    expect(await UserModel.isPendingDeletion(removed.id)).toBe(true);
    expect(await queuedDeletions(removed.id)).toHaveLength(1);

    await handleUserDeletion({ userId: removed.id });
    expect(await userRow(removed.id)).toBeUndefined();
    const [kept] = await db
      .select({ userId: schema.interactionsTable.userId })
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.id, interaction.id));
    expect(kept).toEqual({ userId: null });
  });

  test("a queued deletion deletes no one whose account is not closed for deletion", async ({
    makeUser,
  }) => {
    const user = await makeUser();
    await handleUserDeletion({ userId: user.id });
    expect(await userRow(user.id)).toBeDefined();
  });
});

describe("UserModel.detachLogRows", () => {
  test("clears the user from their log rows a batch at a time and leaves other users' rows", async ({
    makeAgent,
    makeInteraction,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const agent = await makeAgent({ organizationId: organization.id });
    const user = await makeUser();
    const other = await makeUser();
    for (let i = 0; i < 3; i++)
      await makeInteraction(agent.id, { userId: user.id });
    await makeInteraction(agent.id, { userId: other.id });
    await db.insert(schema.mcpToolCallsTable).values(
      [user.id, user.id, other.id].map((userId) => ({
        mcpServerName: "test-server",
        method: "tools/call",
        userId,
      })),
    );

    expect(
      await UserModel.hasMoreLogRowsThan({ userId: user.id, limit: 4 }),
    ).toBe(true);
    expect(
      await UserModel.hasMoreLogRowsThan({ userId: user.id, limit: 5 }),
    ).toBe(false);

    // Two rows per table per call: 2 + 2, then the last interaction, then none.
    const batches = [];
    for (let i = 0; i < 3; i++)
      batches.push(
        await UserModel.detachLogRows({ userId: user.id, batchSize: 2 }),
      );
    expect(batches).toEqual([4, 1, 0]);
    expect(
      await UserModel.hasMoreLogRowsThan({ userId: other.id, limit: 1 }),
    ).toBe(true);
  });
});

describe("handleUserDeletionSweep", () => {
  test("deletes a user an earlier removal left without any organization, and not a new one", async ({
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const leftover = await makeUser();
    const signingUp = await makeUser();
    const member = await makeUser();
    await makeMember(member.id, organization.id);
    await age(leftover.id, 120);
    await age(member.id, 120);

    await handleUserDeletionSweep();

    expect(await userRow(leftover.id)).toBeUndefined();
    expect(await userRow(signingUp.id)).toBeDefined();
    expect(await userRow(member.id)).toBeDefined();
    expect(await MemberModel.hasAnyMembership(member.id)).toBe(true);
  });

  test("retries a closed account whose deletion task died, and fails while it cannot be deleted", async ({
    makeUser,
  }) => {
    const user = await makeUser();
    await UserModel.markPendingDeletion(user.id);
    await age(user.id, 30);
    const realDelete = UserModel.delete.bind(UserModel);
    const deleteUser = vi
      .spyOn(UserModel, "delete")
      .mockRejectedValue(new Error("statement timeout"));

    await expect(handleUserDeletionSweep()).rejects.toThrow(user.id);
    expect(await userRow(user.id)).toBeDefined();

    deleteUser.mockImplementation(realDelete);
    await handleUserDeletionSweep();
    expect(await userRow(user.id)).toBeUndefined();
  });
});
