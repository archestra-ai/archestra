import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { vi } from "vitest";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { AgentModel, OrganizationModel } from "@/models";
import ServiceAccountModel from "@/models/service-account";
import { describe, expect, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

// Metric registration needs the server's OpenMetrics registry.
vi.mock("@/observability");

const LOCK = { key: "managed-by", value: "terraform" };
const EDIT_AGENT = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}edit_agent`;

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
});
