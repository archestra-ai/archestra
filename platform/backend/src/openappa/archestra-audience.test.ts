import { describe, expect, test } from "@/test";
import { archestraAudience } from "./archestra-audience";

describe("archestraAudience", () => {
  // The runtime digests the answered roster as a list, so two organizations
  // with the same members answer the same bytes whatever order they joined in.
  test("a roster answers the same bytes regardless of the order members joined", async ({
    makeUser,
    makeOrganization,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    const users = await Promise.all(
      ["zed", "amy", "max"].map((name) =>
        makeUser({ email: `${name}-${crypto.randomUUID()}@example.com` }),
      ),
    );
    const [first, second] = [
      await makeOrganization(),
      await makeOrganization(),
    ];
    for (const user of users) await makeMember(user.id, first.id);
    for (const user of users.toReversed()) await makeMember(user.id, second.id);
    const teams = [
      await makeTeam(first.id, users[0].id, { name: "Auditors" }),
      await makeTeam(second.id, users[0].id, { name: "Auditors" }),
    ];
    for (const user of users) await makeTeamMember(teams[0].id, user.id);
    for (const user of users.toReversed())
      await makeTeamMember(teams[1].id, user.id);

    const answer = (organizationId: string, selector: string) =>
      archestraAudience.consult({
        organizationId,
        request: JSON.stringify({
          version: 1,
          kind: "audience",
          name: "archestra",
          declaration: { templates: ["members", "team/<team>", "user/<user>"] },
          artifact: { selector },
        }),
      });

    for (const selector of ["members", "team/Auditors"]) {
      const answers = [
        await answer(first.id, selector),
        await answer(second.id, selector),
      ];
      expect(answers[0]).toEqual({
        kind: "answered",
        answer: {
          version: 1,
          answer: { members: users.map((user) => user.email).sort() },
        },
      });
      expect(JSON.stringify(answers[1])).toBe(JSON.stringify(answers[0]));
    }
  });
});
