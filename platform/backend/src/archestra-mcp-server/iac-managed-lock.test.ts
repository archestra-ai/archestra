import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { vi } from "vitest";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { enterpriseTier } from "@/enterprise-tier";
import {
  AgentModel,
  CredentialDefinitionLabelModel,
  OrganizationModel,
  RuntimeCredentialDefinitionModel,
  ScheduleTriggerLabelModel,
  ScheduleTriggerModel,
} from "@/models";
import { OrganizationRoleLabelModel } from "@/models/entity-labels";
import ServiceAccountModel from "@/models/service-account";
import { createRuntimeCredentialDefinition } from "@/services/agent-runtime/runtime-credentials";
import { describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

// Metric registration needs the server's OpenMetrics registry.
vi.mock("@/observability");

const LOCK = { key: "managed-by", value: "terraform" };
const tool = (shortName: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${shortName}`;
const EDIT_AGENT = tool("edit_agent");

describe("built-in tools and the IaC-managed label", () => {
  test("a model acting for a person cannot edit a managed agent; a service account's token can", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const organizationId = organization.id;
    await OrganizationModel.patch(organizationId, { iacManagedLabel: LOCK });
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    const agent = await makeAgent({
      name: "Polished agent",
      agentType: "agent",
      organizationId,
    });
    // Internal work has no caller, so the label goes on as it would from code.
    await AgentModel.update(agent.id, { labels: [LOCK] });

    const forPerson: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId,
    };
    const refused = await executeArchestraTool(
      EDIT_AGENT,
      { id: agent.id, name: "Edited in chat" },
      forPerson,
    );
    expect(refused.isError).toBe(true);
    expect(JSON.stringify(refused.content)).toContain("managed as code");
    expect((await AgentModel.findById(agent.id))?.name).toBe("Polished agent");

    const account = await ServiceAccountModel.create({
      organizationId,
      name: "Terraform",
      role: "admin",
      createdBy: null,
    });
    const forServiceAccount: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: serviceAccountUserId(account.id),
      organizationId,
      tokenAuth: {
        tokenId: "service-account-token",
        teamId: null,
        isOrganizationToken: false,
        serviceAccountId: account.id,
      },
    };
    const allowed = await executeArchestraTool(
      EDIT_AGENT,
      { id: agent.id, name: "From code" },
      forServiceAccount,
    );
    expect(allowed.isError, JSON.stringify(allowed.content)).toBe(false);
    expect((await AgentModel.findById(agent.id))?.name).toBe("From code");
  });

  test("a model acting for a person cannot change a managed credential, role or schedule", async ({
    makeAgent,
    makeCustomRole,
    makeMember,
    makeOrganization,
    makeScheduleTrigger,
    makeUser,
  }) => {
    enterpriseTier.setUserCountForTesting(0);
    const organization = await makeOrganization();
    const organizationId = organization.id;
    await OrganizationModel.patch(organizationId, { iacManagedLabel: LOCK });
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    const agent = await makeAgent({ agentType: "agent", organizationId });
    const forPerson: ArchestraContext = {
      agent: { id: agent.id, name: agent.name },
      userId: user.id,
      organizationId,
    };
    const expectRefused = async (
      shortName: string,
      args: Record<string, unknown>,
    ) => {
      const result = await executeArchestraTool(
        tool(shortName),
        args,
        forPerson,
      );
      expect(result.isError, JSON.stringify(result.content)).toBe(true);
      expect(JSON.stringify(result.content)).toContain("managed as code");
    };

    const credential = await createRuntimeCredentialDefinition({
      organizationId,
      userId: user.id,
      definition: {
        key: "deploy-token",
        name: "Deploy token",
        description: "",
        icon: null,
        allowPersonal: false,
        allowOrganization: true,
      },
    });
    await CredentialDefinitionLabelModel.syncLabels(credential.id, [LOCK]);
    await expectRefused("update_runtime_credential", {
      key: "deploy-token",
      changes: { name: "Edited in chat" },
    });
    await expectRefused("delete_runtime_credential", { key: "deploy-token" });
    expect(
      await RuntimeCredentialDefinitionModel.findById({
        id: credential.id,
        organizationId,
      }),
    ).toMatchObject({ name: "Deploy token" });

    const role = await makeCustomRole(organizationId);
    await OrganizationRoleLabelModel.syncLabels(role.id, [LOCK]);
    await expectRefused("update_role", { id: role.id, name: "Edited" });
    await expectRefused("delete_role", { id: role.id });

    const trigger = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: user.id,
    });
    await ScheduleTriggerLabelModel.syncLabels(trigger.id, [LOCK]);
    await expectRefused("update_schedule_trigger", {
      schedule_trigger_id: trigger.id,
      name: "Edited",
    });
    await expectRefused("delete_schedule_trigger", {
      schedule_trigger_id: trigger.id,
    });
    expect(await ScheduleTriggerModel.findById(trigger.id)).toMatchObject({
      name: trigger.name,
    });
  });
});
