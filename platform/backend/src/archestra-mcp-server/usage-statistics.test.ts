import { ADMIN_ROLE_NAME, getArchestraToolFullName } from "@archestra/shared";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { beforeEach, describe, expect, test } from "@/test";
import { executeArchestraTool } from ".";
import type { ArchestraContext } from "./types";

type TeamRow = { teamId: string; cost: number };
type UsageRow = {
  teamId?: string | null;
  userId?: string | null;
  model?: string | null;
  billedCost: number;
};

describe("usage statistics tools", () => {
  let organizationId: string;
  let agent: { id: string; name: string };
  let users: Record<"admin" | "lead" | "childMember" | "outsider", string>;
  let teams: Record<"parent" | "child" | "other", string>;

  const call = (
    name: "get_team_statistics" | "get_llm_usage",
    userId: string | undefined,
    args: Record<string, unknown> = {},
  ) => {
    const context: ArchestraContext = { agent, organizationId, userId };
    return executeArchestraTool(getArchestraToolFullName(name), args, context);
  };

  beforeEach(
    async ({
      makeUser,
      makeOrganization,
      makeMember,
      makeTeam,
      makeTeamMember,
      makeAgent,
      makeInteraction,
    }) => {
      organizationId = (await makeOrganization()).id;
      const admin = await makeUser();
      const lead = await makeUser();
      const childMember = await makeUser();
      const outsider = await makeUser();
      await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
      for (const user of [lead, childMember, outsider])
        await makeMember(user.id, organizationId, { role: "member" });
      users = {
        admin: admin.id,
        lead: lead.id,
        childMember: childMember.id,
        outsider: outsider.id,
      };

      const parent = await makeTeam(organizationId, lead.id);
      const child = await makeTeam(organizationId, lead.id, {
        parentId: parent.id,
      });
      const other = await makeTeam(organizationId, outsider.id);
      teams = { parent: parent.id, child: child.id, other: other.id };
      await makeTeamMember(parent.id, lead.id, { manages: true });
      await makeTeamMember(child.id, childMember.id);
      await makeTeamMember(other.id, outsider.id);

      const parentAgent = await makeAgent({
        organizationId,
        access: { teams: [parent.id] },
      });
      const otherAgent = await makeAgent({
        organizationId,
        access: { teams: [other.id] },
      });
      agent = { id: parentAgent.id, name: parentAgent.name };
      for (const [agentId, userId, billingTeamId, cost] of [
        [parentAgent.id, childMember.id, null, "1"],
        [otherAgent.id, childMember.id, child.id, "2"],
        [otherAgent.id, outsider.id, null, "40"],
      ] as const) {
        await makeInteraction(agentId, {
          userId,
          billingTeamId,
          cost,
          baselineCost: cost,
          billingMode: "metered",
        });
      }
    },
  );

  test("get_team_statistics returns every team with usage:read, or one by teamId", async () => {
    const all = await call("get_team_statistics", users.admin);
    expect(all.isError, JSON.stringify(all.content)).toBe(false);
    // Organization-wide, each request counts for the team it is attributed
    // to, not for every team whose limit it charges.
    expect(costByTeam(all.structuredContent)).toEqual({
      [teams.parent]: 1,
      [teams.child]: 2,
      [teams.other]: 40,
    });

    const one = await call("get_team_statistics", users.admin, {
      timeframe: "7d",
      teamId: teams.other,
    });
    expect(costByTeam(one.structuredContent)).toEqual({ [teams.other]: 40 });
  });

  test("get_team_statistics scopes a team admin to the teams they administer", async () => {
    const own = await call("get_team_statistics", users.lead);
    expect(own.isError, JSON.stringify(own.content)).toBe(false);
    expect(costByTeam(own.structuredContent)).toEqual({
      [teams.parent]: 3,
      [teams.child]: 2,
    });

    const foreign = await call("get_team_statistics", users.lead, {
      teamId: teams.other,
    });
    expect(foreign.isError).toBe(true);
    expect(text(foreign)).toContain(
      "You can only view costs for teams you administer.",
    );
  });

  test("get_team_statistics refuses callers with neither usage:read nor a team to administer", async ({
    makeServiceAccount,
  }) => {
    const member = await call("get_team_statistics", users.childMember);
    expect(member.isError).toBe(true);
    expect(text(member)).toContain(
      "You can only view costs for teams you administer.",
    );

    const serviceAccount = await makeServiceAccount(organizationId);
    const automation = await call(
      "get_team_statistics",
      serviceAccountUserId(serviceAccount.id),
    );
    expect(automation.isError).toBe(true);
    expect(text(automation)).toContain(
      "Team cost reporting requires a signed-in team admin.",
    );

    const noCaller = await call("get_team_statistics", undefined);
    expect(noCaller.isError).toBe(true);
  });

  test("get_llm_usage groups and filters spend by team", async () => {
    const byTeam = await call("get_llm_usage", users.admin, {
      groupBy: ["teamId"],
    });
    expect(byTeam.isError, JSON.stringify(byTeam.content)).toBe(false);
    const content = byTeam.structuredContent as {
      data: UsageRow[];
      totals: { billedCost: number };
    };
    expect(content.totals.billedCost).toBeCloseTo(43);
    expect(
      Object.fromEntries(
        content.data.map((row) => [row.teamId, row.billedCost]),
      ),
    ).toMatchObject({ [teams.child]: 2, [teams.other]: 40 });

    const oneTeam = await call("get_llm_usage", users.admin, {
      groupBy: ["teamId", "model"],
      teamId: teams.child,
    });
    const rows = (oneTeam.structuredContent as { data: UsageRow[] }).data;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ teamId: teams.child, billedCost: 2 });
    expect(rows[0].model).toEqual(expect.any(String));
  });

  test("get_llm_usage requires usage:read and narrows per-person rows without member:read", async ({
    makeCustomRole,
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const denied = await call("get_llm_usage", users.childMember);
    expect(denied.isError).toBe(true);

    const role = await makeCustomRole(organizationId, {
      permission: { usage: ["read"] },
    });
    const analyst = await makeUser();
    await makeMember(analyst.id, organizationId, { role: role.role });
    await makeInteraction(agent.id, {
      userId: analyst.id,
      cost: "5",
      baselineCost: "5",
      billingMode: "metered",
    });

    const byPerson = await call("get_llm_usage", analyst.id, {
      groupBy: ["userId"],
    });
    expect(byPerson.isError, JSON.stringify(byPerson.content)).toBe(false);
    expect(
      (byPerson.structuredContent as { data: UsageRow[] }).data.map(
        (row) => row.userId,
      ),
    ).toEqual([analyst.id]);

    const everyone = await call("get_llm_usage", users.admin, {
      groupBy: ["userId"],
    });
    expect(
      (everyone.structuredContent as { data: UsageRow[] }).data
        .map((row) => row.userId)
        .sort(),
    ).toEqual([analyst.id, users.childMember, users.outsider].sort());
  });
});

function costByTeam(content: unknown): Record<string, number> {
  return Object.fromEntries(
    (content as { teams: TeamRow[] }).teams
      .filter((team) => team.cost > 0)
      .map((team) => [team.teamId, team.cost]),
  );
}

function text(result: { content: unknown }): string {
  return JSON.stringify(result.content);
}
