import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaBatteryInstallModel from "@/models/openappa-battery-install";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import { expect, test } from "@/test";
import { shareForTest } from "@/test/sharing";
import type { BatteryInstallRow } from "@/types/openappa-batteries";
import {
  checkedWithPersonalKey,
  connectionRefusal,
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
  const runs = async (userId: string | undefined, mcpServerId: string) =>
    (await connectionRefusal({
      organizationId,
      catalogId,
      mcpServerId,
      userId,
      chatId: null,
    })) === null;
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

test("a result that is private to one person stays out of a chat that others read", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeAgent,
  makeConversation,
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
  await OpenAppaBatteryInstallModel.replaceAll({
    organizationId,
    rows: [
      {
        batteryName: "google-workspace",
        catalogId,
        credentialBindings: {},
        packageHash: null,
        status: "active",
        target: "multi-user",
        lastError: null,
      },
    ],
  });
  const agentId = (await makeAgent({ organizationId })).id;
  const chat = async (
    userId: string,
    overrides: Parameters<typeof makeConversation>[1] = {},
  ) =>
    (await makeConversation(agentId, { userId, organizationId, ...overrides }))
      .id;
  const refusal = (chatId: string | null | undefined) =>
    connectionRefusal({
      organizationId,
      catalogId,
      mcpServerId: own.id,
      userId: ann,
      chatId,
    });

  const mine = await chat(ann);
  expect(await refusal(mine)).toBeNull();
  expect(await refusal(await chat(bob))).toBe("shared-chat");
  expect(await refusal("a-task-without-a-chat")).toBe("shared-chat");
  // A client outside the product has no chat. A caller that cannot say is refused.
  expect(await refusal(null)).toBeNull();
  expect(await refusal(undefined)).toBe("shared-chat");

  await shareForTest({
    organizationId,
    resource: "conversation",
    scope: mine,
    visibility: "organization",
  });
  expect(await refusal(mine)).toBe("shared-chat");
});

test("the connection is checked as long as the enforced policy holds the battery", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeTeam,
  makeInternalMcpCatalog,
  makeMcpServer,
}) => {
  await GuardrailsDeploymentModel.setEnabled(true);
  const organizationId = (await makeOrganization()).id;
  const ann = (await makeUser()).id;
  await makeMember(ann, organizationId);
  const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
  const team = await makeMcpServer({
    catalogId,
    ownerId: ann,
    scope: "team",
    teamId: (await makeTeam(organizationId, ann)).id,
  });
  // The latest edit took the battery out, and was refused.
  await OpenAppaBatteryInstallModel.replaceAll({ organizationId, rows: [] });
  await OpenAppaEffectivePolicyModel.save({
    organizationId,
    expected: null,
    now: new Date(),
    values: {
      content: "[policy]\nversion = 2\n",
      contentHash: "enforced",
      rootRevision: 2,
      installFingerprint: "refused",
      error: "policy refused: x",
      served: {
        v: 1,
        kind: "composition",
        contentHash: "enforced",
        rootRevision: 1,
        composedAt: null,
        batteries: [
          {
            entry: "batteries/google-workspace/appa.toml",
            name: "google-workspace",
            status: "active",
            composed: true,
            packageHash: null,
            target: "multi-user",
            installId: null,
            credentialBindings: {},
            catalogIds: [catalogId],
          },
        ],
      },
    },
  });
  expect(await checkedWithPersonalKey({ organizationId, catalogId })).toBe(
    true,
  );
  expect(
    await connectionRefusal({
      organizationId,
      catalogId,
      mcpServerId: team.id,
      userId: ann,
      chatId: null,
    }),
  ).toBe("other-connection");
});

test("a call is refused while nothing says whose account its check speaks for", async ({
  makeOrganization,
  makeUser,
  makeMember,
  makeInternalMcpCatalog,
  makeMcpServer,
}) => {
  await GuardrailsDeploymentModel.setEnabled(true);
  const organizationId = (await makeOrganization()).id;
  const ann = (await makeUser()).id;
  await makeMember(ann, organizationId);
  const catalogId = (await makeInternalMcpCatalog({ organizationId })).id;
  const connect = () =>
    makeMcpServer({ catalogId, ownerId: ann, scope: "personal" });
  const own = await connect();
  const attach = (
    battery: Pick<BatteryInstallRow, "batteryName" | "packageHash" | "status">,
  ) =>
    OpenAppaBatteryInstallModel.replaceAll({
      organizationId,
      rows: [
        {
          ...battery,
          catalogId,
          credentialBindings: {},
          target: "multi-user",
          lastError: null,
        },
      ],
    });
  const refusal = () =>
    connectionRefusal({
      organizationId,
      catalogId,
      mcpServerId: own.id,
      userId: ann,
      chatId: null,
    });

  const gone = { batteryName: "acme", packageHash: "gone" };
  await attach({ ...gone, status: "active" });
  expect(await refusal()).toBe("unreadable-battery");
  expect(await checkedWithPersonalKey({ organizationId, catalogId })).toBe(
    true,
  );
  // The policy leaves such a battery out, so there is no check.
  await attach({ ...gone, status: "unavailable" });
  expect(await refusal()).toBeNull();

  await attach({
    batteryName: "google-workspace",
    packageHash: null,
    status: "active",
  });
  expect(await refusal()).toBeNull();
  await connect();
  expect(await refusal()).toBe("several-connections");
});
