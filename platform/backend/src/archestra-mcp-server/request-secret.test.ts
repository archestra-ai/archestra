import { getArchestraToolFullName } from "@archestra/shared";
import { vi } from "vitest";
import { AuditLogModel } from "@/models";
import {
  CreateRuntimeCredentialBodySchema,
  createRuntimeCredentialForCaller,
  hasPersonalRuntimeCredentialConnection,
  listRuntimeCredentialDefinitions,
  setRuntimeCredentialConnection,
} from "@/services/agent-runtime/runtime-credentials";
import { describe, expect, type TestFixtures, test } from "@/test";
import { type ArchestraContext, executeArchestraTool } from ".";

const REQUEST_SECRET = getArchestraToolFullName("request_secret");

type Elicit = NonNullable<ArchestraContext["secretInput"]>["elicit"];

describe("request_secret", () => {
  async function setup({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }: Pick<
    TestFixtures,
    "makeAgent" | "makeMember" | "makeOrganization" | "makeUser"
  >) {
    const organization = await makeOrganization();
    const user = await makeUser();
    // A plain member: a credential just for them is self-service.
    await makeMember(user.id, organization.id, { role: "member" });
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: user.id,
    });
    return { organizationId: organization.id, userId: user.id, agent };
  }

  function chatContext(params: {
    organizationId: string;
    userId: string;
    agent: { id: string; name: string };
    elicit: Elicit;
  }): ArchestraContext {
    return {
      agent: params.agent,
      agentId: params.agent.id,
      organizationId: params.organizationId,
      userId: params.userId,
      currentToolCallId: "call-1",
      secretInput: { elicit: params.elicit },
    };
  }

  const ARGS = {
    key: "stripe-api-key",
    name: "Stripe API key",
    reason: "Charges run against your Stripe account.",
    allowed_hosts: ["api.stripe.com"],
  };

  test("stores the dialog's value as the caller's own credential and returns only that it was stored", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { organizationId, userId, agent } = await setup({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const elicit = vi.fn(async (request: Parameters<Elicit>[0]) => {
      // The chat dialog stores the value through the personal credential
      // route, then answers with no content.
      await setRuntimeCredentialConnection({
        organizationId,
        userId,
        credentialId: request.secretKey ?? "",
        scope: "personal",
        value: "sk_live_never_in_context",
      });
      return {
        status: "answered" as const,
        result: { action: "accept" as const },
      };
    });

    const result = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({ organizationId, userId, agent, elicit }),
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toEqual({
      action: "accept",
      key: "stripe-api-key",
      stored: true,
      credentialCreated: true,
    });
    expect(JSON.stringify(result)).not.toContain("sk_live_never_in_context");
    expect(elicit).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "secret_request",
        secretKey: "stripe-api-key",
        secretName: "Stripe API key",
        message: ARGS.reason,
        toolCallId: "call-1",
      }),
    );

    const [definition] = await listRuntimeCredentialDefinitions({
      organizationId,
      userId,
    });
    expect(definition).toMatchObject({
      key: "stripe-api-key",
      kind: "secret",
      allowPersonal: true,
      allowOrganization: false,
      allowedHosts: ["api.stripe.com"],
      personalConfigured: true,
    });

    // The audit write is fire-and-forget; give it a beat to land.
    await new Promise((resolve) => setTimeout(resolve, 100));
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "credential",
      limit: 20,
      offset: 0,
    });
    expect(data).toEqual([
      expect.objectContaining({
        action: "credential.created",
        resourceId: "stripe-api-key",
        httpPath: `mcp-tool:${REQUEST_SECRET}`,
      }),
    ]);
  });

  test("reuses the caller's existing secret credential and audits nothing", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { organizationId, userId, agent } = await setup({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const accept = async () => ({
      status: "answered" as const,
      result: { action: "accept" as const },
    });
    const first = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({ organizationId, userId, agent, elicit: vi.fn(accept) }),
    );
    expect(first.structuredContent).toMatchObject({ credentialCreated: true });

    const second = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({ organizationId, userId, agent, elicit: vi.fn(accept) }),
    );
    expect(second.isError).toBeFalsy();
    // Accepted, but the dialog stored nothing: the result reads the
    // credential, never the answer.
    expect(second.structuredContent).toMatchObject({
      action: "accept",
      stored: false,
      credentialCreated: false,
    });

    await new Promise((resolve) => setTimeout(resolve, 100));
    const { data } = await AuditLogModel.findPaginated({
      organizationId,
      resourceType: "credential",
      limit: 20,
      offset: 0,
    });
    expect(data).toHaveLength(1);
  });

  test("a closed or unanswered dialog stores nothing", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { organizationId, userId, agent } = await setup({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const cancelled = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({
        organizationId,
        userId,
        agent,
        elicit: vi.fn(async () => ({
          status: "answered" as const,
          result: { action: "cancel" as const },
        })),
      }),
    );
    expect(cancelled.structuredContent).toMatchObject({
      action: "cancel",
      stored: false,
    });

    const unanswered = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({
        organizationId,
        userId,
        agent,
        elicit: vi.fn(async () => ({ status: "unanswered" as const })),
      }),
    );
    expect(unanswered.structuredContent).toMatchObject({
      action: "cancel",
      stored: false,
      timedOut: true,
    });
    expect(
      await hasPersonalRuntimeCredentialConnection({
        organizationId,
        userId,
        key: "stripe-api-key",
      }),
    ).toBe(false);
  });

  test("refuses outside the chat UI, before declaring anything", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { organizationId, userId, agent } = await setup({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const result = await executeArchestraTool(REQUEST_SECRET, ARGS, {
      agent,
      agentId: agent.id,
      organizationId,
      userId,
      // An MCP gateway's native elicitation is not the chat's dialog.
      elicitation: { elicit: vi.fn() },
    });
    expect(result.isError).toBe(true);
    expect(
      await listRuntimeCredentialDefinitions({ organizationId, userId }),
    ).toEqual([]);
  });

  test("refuses a key that names an organization credential", async ({
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const { organizationId, userId, agent } = await setup({
      makeAgent,
      makeMember,
      makeOrganization,
      makeUser,
    });
    const admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: "admin" });
    await createRuntimeCredentialForCaller({
      organizationId,
      userId: admin.id,
      body: CreateRuntimeCredentialBodySchema.parse({
        key: "stripe-api-key",
        name: "Stripe API key",
        kind: "secret",
        allowPersonal: false,
        allowOrganization: true,
      }),
    });

    const elicit = vi.fn();
    const result = await executeArchestraTool(
      REQUEST_SECRET,
      ARGS,
      chatContext({ organizationId, userId, agent, elicit }),
    );
    expect(result.isError).toBe(true);
    expect(elicit).not.toHaveBeenCalled();
  });
});
