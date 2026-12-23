import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import { expect, test } from "@/test";
import {
  checkedWithPersonalKey,
  runsOnCheckedConnection,
} from "./personal-connection";

test("a call checked with a person's own key runs on that person's connection alone", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeInternalMcpCatalog,
  makeMcpServer,
}) => {
  await GuardrailsDeploymentModel.setEnabled(true);
  const organizationId = (await makeOrganization()).id;
  const [ann, bob] = [(await makeUser()).id, (await makeUser()).id];
  for (const id of [ann, bob]) await makeMember(id, organizationId);
  const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
  const own = await makeMcpServer({
    catalogId,
    ownerId: ann,
    scope: "personal",
  });
  const team = await makeMcpServer({
    catalogId,
    ownerId: ann,
    scope: "team",
    teamId: (await makeTeam(organizationId, ann)).id,
  });
  const runs = (userId: string | undefined, mcpServerId: string) =>
    runsOnCheckedConnection({ organizationId, catalogId, mcpServerId, userId });
  const attach = (
    batteryName: string,
    credentialBindings: Record<string, string>,
  ) =>
    OpenAppaBatteryInstallModel.replaceAll({
      organizationId,
      rows: [
        {
          batteryName,
          catalogId,
          credentialBindings,
          packageHash: null,
          status: "active",
          target: "multi-user",
          lastError: null,
        },
      ],
    });

  // A battery with one key for everyone does not care whose connection it is.
  await attach("github", {});
  expect(await checkedWithPersonalKey({ organizationId, catalogId })).toBe(
    false,
  );
  expect(await runs(bob, team.id)).toBe(true);

  await attach("google-workspace", {});
  expect(await checkedWithPersonalKey({ organizationId, catalogId })).toBe(
    true,
  );
  expect(await runs(ann, own.id)).toBe(true);
  expect(await runs(ann, team.id)).toBe(false);
  expect(await runs(bob, team.id)).toBe(false);
  expect(await runs(undefined, team.id)).toBe(false);

  // A shared key checks the calls of those without a connection of their own.
  await attach("google-workspace", {
    APPA_PROVIDER_GOOGLE_WORKSPACE_DIRECTORY: "google-key",
  });
  expect(await runs(bob, team.id)).toBe(true);
  expect(await runs(ann, own.id)).toBe(true);
  expect(await runs(ann, team.id)).toBe(false);
  expect(await runs(undefined, team.id)).toBe(false);

  await GuardrailsDeploymentModel.setEnabled(false);
  expect(await runs(ann, team.id)).toBe(true);
});
