import {
  AGENT_TOOL_PREFIX,
  ARCHESTRA_TOOL_PREFIX,
  OAUTH_CLIENT_REFERENCE_PREFIX,
  OAUTH_TOKEN_ID_PREFIX,
  slugify,
  TOOL_CANCEL_AGENT_RUN_FULL_NAME,
  TOOL_DELETE_WORKSPACE_SHORT_NAME,
  TOOL_GET_AGENT_RUN_FULL_NAME,
  TOOL_LIST_AGENT_RUNS_FULL_NAME,
  TOOL_READ_WORKSPACE_FILE_SHORT_NAME,
  TOOL_STEER_AGENT_RUN_FULL_NAME,
  TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
} from "@archestra/shared";
import { afterEach, describe, vi } from "vitest";
import { deliverDelegatedResultToA2AContext } from "@/agents/a2a/a2a-delegated-result-delivery";
import { A2AManager } from "@/agents/a2a/a2a-manager";
import { A2AProtocolRole } from "@/agents/a2a/a2a-protocol";
import { executeArchestraTool } from "@/archestra-mcp-server";
import { requireActor, startDelegatedTask } from "@/archestra-mcp-server/tasks";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { createFastifyInstance } from "@/fastify-instance";
import {
  A2AContextModel,
  A2AMessageModel,
  A2ATaskModel,
  AgentRunModel,
  AgentToolModel,
  ManagedOauthClientModel,
  OAuthAccessTokenModel,
  ToolModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import {
  authorizeA2AOAuthExecution,
  validateMCPGatewayToken,
} from "@/routes/mcp-gateway/utils";
import * as runtimeBackends from "@/services/agent-runtime/backends";
import type { AgentRuntimeBackendDriver } from "@/services/agent-runtime/backends/types";
import * as runtimeExecution from "@/services/agent-runtime/pod-run";
import * as detachedStart from "@/services/agent-runtime/start-task";
import { beforeEach, expect, test } from "@/test";
import type { Agent } from "@/types";
import a2aV2Routes from "./v2";

for (const bound of [false, true]) {
  describe(`${bound ? "bound" : "unbound"} OAuth runtime execution`, () => {
    let agent: Agent;
    let bearer: string;
    let userId: string;
    let execution: {
      tokenId: string;
      clientId: string;
      serviceAccountId?: string;
    };
    let contextsBefore: number;
    let messagesBefore: number;
    /** The application's own id, which the agent's permissions name. */
    let applicationId: string;
    const refusal = bound
      ? "has not been given this Agent Runtime agent"
      : "acts as no service account";
    const send = (app: ReturnType<typeof createFastifyInstance>) =>
      app.inject({
        method: "POST",
        url: `/v2/a2a/${agent.id}`,
        headers: { authorization: `Bearer ${bearer}` },
        payload: {
          jsonrpc: "2.0",
          id: 1,
          method: "SendMessage",
          params: {
            message: {
              messageId: crypto.randomUUID(),
              role: "ROLE_USER",
              parts: [{ text: "Run the task." }],
            },
          },
        },
      });
    const grantAgentTo = (
      subject: Parameters<
        typeof ResourcePermissionPolicyModel.addSubjectGrant
      >[0]["subject"],
    ) =>
      ResourcePermissionPolicyModel.addSubjectGrant({
        organizationId: agent.organizationId,
        resource: "agent",
        scope: agent.id,
        subject,
        actions: ["read", "use"],
      });

    beforeEach(
      async ({
        makeOrganization,
        makeUser,
        makeMember,
        makeInternalAgent,
        makeServiceAccount,
      }) => {
        const org = await makeOrganization();
        const user = await makeUser();
        userId = user.id;
        await makeMember(user.id, org.id, { role: "admin" });
        const account = bound
          ? await makeServiceAccount(org.id, { role: "admin" })
          : undefined;
        agent = await makeInternalAgent({
          organizationId: org.id,
          runtime: {
            image: "example.invalid/oauth-runtime:test",
            command: null,
            inferenceProtocol: "openai_responses",
            backend: "kubernetes",
            steerMode: "pipe",
            privileged: false,
            environment: null,
            credentials: null,
            ttlHours: null,
            idleTimeoutMinutes: null,
          },
        });
        const { oauthClient } = await ManagedOauthClientModel.create({
          organizationId: org.id,
          authorId: user.id,
          name: "Synthetic runtime application",
          grantType: "client_credentials",
          scopes: ["a2a"],
          serviceAccountId: account?.id,
          allowedGatewayIds: [agent.id],
        });
        applicationId = oauthClient.id;
        bearer = crypto.randomUUID();
        const token = await OAuthAccessTokenModel.createClientCredentialsToken({
          tokenHash: OAuthAccessTokenModel.hashTokenForLookup(bearer),
          clientId: oauthClient.clientId,
          expiresAt: new Date(Date.now() + 60_000),
          scopes: ["a2a"],
          referenceId: `${OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}`,
        });
        execution = {
          tokenId: `${OAUTH_TOKEN_ID_PREFIX}${token.id}`,
          clientId: oauthClient.clientId,
          serviceAccountId: account?.id,
        };
        contextsBefore = await A2AContextModel.getTotalCount();
        messagesBefore = await A2AMessageModel.getTotalCount();
        vi.spyOn(
          runtimeBackends,
          "prepareAgentRuntimeBackendDriver",
        ).mockRejectedValue(
          new Error("Unexpected runtime backend preparation"),
        );
        vi.spyOn(runtimeExecution, "runTaskInAgentRuntime").mockRejectedValue(
          new Error("Unexpected runtime execution"),
        );
      },
    );

    afterEach(() => vi.restoreAllMocks());

    for (const mode of ["blocking", "detached", "streaming"] as const) {
      test(`refuses ${mode} A2A before task persistence or runtime credentials`, async () => {
        const app = createFastifyInstance();
        await app.register(a2aV2Routes);
        try {
          const response = await app.inject({
            method: "POST",
            url: `/v2/a2a/${agent.id}`,
            headers: { authorization: `Bearer ${bearer}` },
            payload: {
              jsonrpc: "2.0",
              id: 1,
              method:
                mode === "streaming" ? "SendStreamingMessage" : "SendMessage",
              params: {
                message: {
                  messageId: crypto.randomUUID(),
                  role: "ROLE_USER",
                  parts: [{ text: "Run the task." }],
                },
                configuration: { returnImmediately: mode === "detached" },
              },
            },
          });
          expect(response.headers["content-type"]).not.toContain(
            "text/event-stream",
          );
          expect(response.json().error, response.body).toMatchObject({
            code: -32004,
            message: expect.stringContaining(refusal),
          });
          expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
          expect(
            runtimeBackends.prepareAgentRuntimeBackendDriver,
          ).not.toHaveBeenCalled();
          expect(await A2AContextModel.getTotalCount()).toBe(contextsBefore);
          expect(await A2AMessageModel.getTotalCount()).toBe(messagesBefore);
        } finally {
          await app.close();
        }
      });
    }

    if (!bound)
      test("preserves runtime execution for authorization-code user tokens", async () => {
        const { oauthClient } = await ManagedOauthClientModel.create({
          organizationId: agent.organizationId,
          authorId: userId,
          name: "Synthetic user app",
          grantType: "authorization_code",
          scopes: ["a2a"],
          redirectUris: ["https://example.com/callback"],
        });
        const userBearer = crypto.randomUUID();
        await OAuthAccessTokenModel.create({
          tokenHash: OAuthAccessTokenModel.hashTokenForLookup(userBearer),
          clientId: oauthClient.clientId,
          userId,
          expiresAt: new Date(Date.now() + 60000),
          scopes: ["a2a"],
        });
        const tokenAuth = await validateMCPGatewayToken(
          agent.id,
          userBearer,
          "a2a",
        );
        expect(tokenAuth).toMatchObject({
          userId,
          isUserToken: true,
          oauthClientId: oauthClient.clientId,
        });
        expect(
          requireActor({
            agent: { id: agent.id, name: agent.name },
            userId,
            organizationId: agent.organizationId,
            tokenAuth: tokenAuth ?? undefined,
          }),
        ).toEqual({
          id: userId,
          kind: "user",
          organizationId: agent.organizationId,
        });
        vi.mocked(runtimeExecution.runTaskInAgentRuntime).mockResolvedValue({
          messageId: crypto.randomUUID(),
          text: "User runtime completed",
          finishReason: "stop",
          responseUiMessage: {
            id: crypto.randomUUID(),
            role: "assistant",
            parts: [{ type: "text", text: "User runtime completed" }],
          },
        });
        const app = createFastifyInstance();
        await app.register(a2aV2Routes);
        try {
          const response = await app.inject({
            method: "POST",
            url: `/v2/a2a/${agent.id}`,
            headers: { authorization: `Bearer ${userBearer}` },
            payload: {
              jsonrpc: "2.0",
              id: 1,
              method: "SendMessage",
              params: {
                message: {
                  messageId: crypto.randomUUID(),
                  role: "ROLE_USER",
                  parts: [{ text: "Run task." }],
                },
              },
            },
          });
          expect(
            response.json().result?.task?.status?.state,
            response.body,
          ).toBe("TASK_STATE_COMPLETED");
          expect(runtimeExecution.runTaskInAgentRuntime).toHaveBeenCalledWith(
            expect.objectContaining({
              actor: {
                id: userId,
                kind: "user",
                organizationId: agent.organizationId,
                oauthClientId: oauthClient.clientId,
              },
            }),
          );
          await startDelegatedTask({
            agentId: agent.id,
            message: "Run task.",
            context: {
              agent: { id: agent.id, name: agent.name },
              userId,
              organizationId: agent.organizationId,
              tokenAuth: tokenAuth ?? undefined,
            },
          });
          expect(
            runtimeBackends.prepareAgentRuntimeBackendDriver,
          ).toHaveBeenCalledOnce();
        } finally {
          await app.close();
        }
      });

    test("a grant on the agent lets only a bound application run it, as its service account", async () => {
      await grantAgentTo({ type: "oauthClient", id: applicationId });
      vi.mocked(runtimeExecution.runTaskInAgentRuntime).mockResolvedValue({
        messageId: crypto.randomUUID(),
        text: "Application runtime completed",
        finishReason: "stop",
        responseUiMessage: {
          id: crypto.randomUUID(),
          role: "assistant",
          parts: [{ type: "text", text: "Application runtime completed" }],
        },
      });
      const app = createFastifyInstance();
      await app.register(a2aV2Routes);
      try {
        const response = await send(app);
        if (!bound) {
          // Nothing to run as: the grant alone is not an identity.
          expect(response.json().error, response.body).toMatchObject({
            code: -32004,
            message: expect.stringContaining(refusal),
          });
          expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
          return;
        }
        expect(response.json().result?.task?.status?.state, response.body).toBe(
          "TASK_STATE_COMPLETED",
        );
        expect(runtimeExecution.runTaskInAgentRuntime).toHaveBeenCalledWith(
          expect.objectContaining({
            actor: {
              id: execution.serviceAccountId,
              kind: "serviceAccount",
              organizationId: agent.organizationId,
              oauthExecution: execution,
              oauthClientId: execution.clientId,
            },
          }),
        );
      } finally {
        await app.close();
      }
    });

    if (bound) {
      test("a grant to everyone or to the service account does not stand in for naming the application", async () => {
        await grantAgentTo({ type: "organization", id: "*" });
        await grantAgentTo({
          type: "serviceAccount",
          id: execution.serviceAccountId as string,
        });
        const app = createFastifyInstance();
        await app.register(a2aV2Routes);
        try {
          expect((await send(app)).json().error).toMatchObject({
            code: -32004,
            message: expect.stringContaining(refusal),
          });
          expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
        } finally {
          await app.close();
        }
      });

      test("a granted application is refused again once the grant is taken back", async () => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        const policy = await ResourcePermissionPolicyModel.find({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
        });
        await ResourcePermissionPolicyModel.replace({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
          revision: policy?.revision ?? 0,
          grants: [],
        });
        const app = createFastifyInstance();
        await app.register(a2aV2Routes);
        try {
          expect((await send(app)).json().error).toMatchObject({
            code: -32004,
            message: expect.stringContaining(refusal),
          });
          expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
        } finally {
          await app.close();
        }
      });
    }

    test("refuses an internal task resume before mutating task state or history", async () => {
      const manager = new A2AManager({ taskMode: "full" });
      const actor = await manager.resolveActorByMCPGatewayToken(
        agent.id,
        bearer,
      );
      const context = await A2AContextModel.create({
        actorKind: actor.kind,
        actorId: actor.id,
      });
      const task = await A2ATaskModel.create({
        contextId: context.id,
        agentId: agent.id,
        state: "TASK_STATE_INPUT_REQUIRED",
      });
      await expect(
        manager.sendMessage({
          actor,
          agentId: agent.id,
          request: {
            message: {
              messageId: crypto.randomUUID(),
              taskId: task.id,
              role: A2AProtocolRole.User,
              parts: [{ text: "Continue." }],
            },
          },
        }),
      ).rejects.toMatchObject({ code: -32004 });
      expect(await A2ATaskModel.findById(task.id)).toMatchObject({
        state: "TASK_STATE_INPUT_REQUIRED",
      });
      expect(await A2AMessageModel.getTotalCount()).toBe(messagesBefore);
      expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
      expect(
        runtimeBackends.prepareAgentRuntimeBackendDriver,
      ).not.toHaveBeenCalled();
    });

    test("refuses agent delegation and the explicit run tool to an application the agent was not given", async ({
      makeInternalAgent,
    }) => {
      const parent = await makeInternalAgent({
        organizationId: agent.organizationId,
      });
      const tool = await ToolModel.findOrCreateDelegationTool(agent.id);
      await AgentToolModel.create(parent.id, tool.id);
      const tokenAuth = await authorizeA2AOAuthExecution({
        agentId: agent.id,
        organizationId: agent.organizationId,
        execution,
      });
      const context = {
        agent: { id: parent.id, name: parent.name },
        agentId: parent.id,
        organizationId: agent.organizationId,
        userId: execution.serviceAccountId
          ? serviceAccountUserId(execution.serviceAccountId)
          : "system",
        tokenAuth: { ...tokenAuth, oauthExecution: execution },
      };
      const delegated = await executeArchestraTool(
        `${AGENT_TOOL_PREFIX}${slugify(agent.name)}`,
        { message: "Run the task." },
        context,
      );
      expect(delegated).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining(refusal) }],
      });
      const explicit = await startDelegatedTask({
        agentId: agent.id,
        message: "Run the task.",
        context,
      });
      expect(explicit).toMatchObject({
        isError: true,
        content: [{ type: "text", text: expect.stringContaining(refusal) }],
      });
      // The run tools stay closed to an application's own gateway token,
      // which has no A2A turn behind it, and to one bound to no service
      // account. So does a start.
      for (const auth of [
        context.tokenAuth,
        { ...tokenAuth, oauthExecution: undefined },
      ]) {
        expect(() =>
          requireActor({ ...context, userId, tokenAuth: auth }),
        ).toThrow("OAuth applications cannot use Agent Runtime");
        const steer = await executeArchestraTool(
          TOOL_STEER_AGENT_RUN_FULL_NAME,
          { run_id: crypto.randomUUID(), message: "Continue." },
          { ...context, userId, tokenAuth: auth },
        );
        expect(steer.isError).toBe(true);
        // Only a bound application in an A2A turn gets as far as the lookup.
        const lookedUp = JSON.stringify(steer.content).includes(
          "Run not found",
        );
        expect(lookedUp).toBe(bound && Boolean(auth.oauthExecution));
        const start = await startDelegatedTask({
          agentId: agent.id,
          message: "Start.",
          context: { ...context, userId, tokenAuth: auth },
        });
        expect(start).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining(
                auth.oauthExecution
                  ? refusal
                  : "OAuth applications cannot use Agent Runtime",
              ),
            },
          ],
        });
      }
      expect(
        runtimeBackends.prepareAgentRuntimeBackendDriver,
      ).not.toHaveBeenCalled();
      expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
      expect(await A2AContextModel.getTotalCount()).toBe(contextsBefore);
      expect(await A2AMessageModel.getTotalCount()).toBe(messagesBefore);
    });

    if (bound) {
      /** A turn of `parent`, started by the application, that may delegate. */
      const delegatingTurn = async (parent: Agent) => {
        const tool = await ToolModel.findOrCreateDelegationTool(agent.id);
        await AgentToolModel.create(parent.id, tool.id);
        const tokenAuth = await authorizeA2AOAuthExecution({
          agentId: agent.id,
          organizationId: agent.organizationId,
          execution,
        });
        const serviceAccountId = execution.serviceAccountId as string;
        const conversation = await A2AContextModel.create({
          actorKind: "serviceAccount",
          actorId: serviceAccountId,
        });
        const turn = await A2ATaskModel.create({
          contextId: conversation.id,
          agentId: parent.id,
          state: "TASK_STATE_WORKING",
          deliversDelegatedResults: true,
        });
        return {
          turn,
          context: {
            agent: { id: parent.id, name: parent.name },
            agentId: parent.id,
            organizationId: agent.organizationId,
            userId: serviceAccountUserId(serviceAccountId),
            runId: turn.id,
            tokenAuth: { ...tokenAuth, oauthExecution: execution },
          },
        };
      };
      const runtimeAnswers = () => {
        vi.mocked(
          runtimeBackends.prepareAgentRuntimeBackendDriver,
        ).mockResolvedValue({} as AgentRuntimeBackendDriver);
        vi.mocked(runtimeExecution.runTaskInAgentRuntime).mockResolvedValue({
          messageId: crypto.randomUUID(),
          text: "Delegated runtime completed",
          finishReason: "stop",
          responseUiMessage: {
            id: crypto.randomUUID(),
            role: "assistant",
            parts: [{ type: "text", text: "Delegated runtime completed" }],
          },
        });
      };

      test("an agent the application invoked starts a background run on an agent the application was given", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        runtimeAnswers();
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        const { turn, context } = await delegatingTurn(parent);

        const delegated = await executeArchestraTool(
          `${AGENT_TOOL_PREFIX}${slugify(agent.name)}`,
          { message: "Run the task." },
          context,
        );

        expect(delegated.isError, JSON.stringify(delegated.content)).not.toBe(
          true,
        );
        const launched = delegated.structuredContent as {
          run: { run_id: string };
        };
        await vi.waitFor(() =>
          expect(runtimeExecution.runTaskInAgentRuntime).toHaveBeenCalledOnce(),
        );
        const [started] = vi.mocked(runtimeExecution.runTaskInAgentRuntime).mock
          .calls[0];
        // The run acts as the service account and carries the application, so
        // the reconciler holds it to the agents the application was given.
        expect(started.actor).toEqual({
          id: execution.serviceAccountId,
          kind: "serviceAccount",
          organizationId: agent.organizationId,
          oauthExecution: execution,
          oauthClientId: execution.clientId,
        });
        // The result comes back as a turn that carries the application too.
        expect(started.completionTarget).toEqual({
          type: "a2a",
          parentTaskId: turn.id,
          parentContextId: turn.contextId,
          parentAgentId: parent.id,
          oauthExecution: execution,
        });
        // The caller finds the run under the turn that started it.
        expect(await A2ATaskModel.findById(launched.run.run_id)).toMatchObject({
          agentId: agent.id,
          parentTaskId: turn.id,
        });
      });

      test("a delegation is refused again once the agent is taken back from the application", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        const policy = await ResourcePermissionPolicyModel.find({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
        });
        await ResourcePermissionPolicyModel.replace({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
          revision: policy?.revision ?? 0,
          grants: [],
        });
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        const { context } = await delegatingTurn(parent);

        const delegated = await executeArchestraTool(
          `${AGENT_TOOL_PREFIX}${slugify(agent.name)}`,
          { message: "Run the task." },
          context,
        );

        expect(delegated).toMatchObject({
          isError: true,
          content: [{ type: "text", text: expect.stringContaining(refusal) }],
        });
        expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
      });

      test("a load-balanced pool stays closed to an application, which names the agent it starts", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        runtimeAnswers();
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        const { context } = await delegatingTurn(parent);

        // No agent named: the pool would choose.
        const pooled = await startDelegatedTask({
          message: "Run the task.",
          context,
        });

        expect(pooled).toMatchObject({
          isError: true,
          content: [
            {
              type: "text",
              text: expect.stringContaining("load-balanced pool"),
            },
          ],
        });
        expect(runtimeExecution.runTaskInAgentRuntime).not.toHaveBeenCalled();
      });

      test("an application's delegation reaches the agent it names when the caller balances its delegations", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        runtimeAnswers();
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
          subagentLoadBalancing: {
            enabled: true,
            algorithm: "round_robin",
          },
        });
        const { context } = await delegatingTurn(parent);

        const delegated = await executeArchestraTool(
          `${AGENT_TOOL_PREFIX}${slugify(agent.name)}`,
          { message: "Run the task." },
          context,
        );

        expect(delegated.isError, JSON.stringify(delegated.content)).not.toBe(
          true,
        );
        await vi.waitFor(() =>
          expect(runtimeExecution.runTaskInAgentRuntime).toHaveBeenCalledOnce(),
        );
        const [started] = vi.mocked(runtimeExecution.runTaskInAgentRuntime).mock
          .calls[0];
        expect(started.agentId).toBe(agent.id);
        expect(started.actor.oauthClientId).toBe(execution.clientId);
      });

      /** A run on `agent` that acts as the service account. */
      const seedRun = async (oauthClientId: string | null) => {
        const serviceAccountId = execution.serviceAccountId as string;
        const conversation = await A2AContextModel.create({
          actorKind: "serviceAccount",
          actorId: serviceAccountId,
        });
        const task = await A2ATaskModel.create({
          contextId: conversation.id,
          agentId: agent.id,
          state: "TASK_STATE_WORKING",
        });
        await AgentRunModel.create({
          organizationId: agent.organizationId,
          taskId: task.id,
          agentId: agent.id,
          actorKind: "serviceAccount",
          actorId: serviceAccountId,
          oauthClientId,
          workloadName: `run-${task.id.slice(0, 8)}`,
          backend: "kubernetes",
          runtimeScope: "test",
        });
        return task;
      };
      const textOf = (result: { content: unknown }) =>
        JSON.stringify(result.content);

      test("the run tools reach the runs the application started and no others", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        const { context } = await delegatingTurn(parent);
        const own = await seedRun(execution.clientId);
        // The service account started this one with its own key.
        const other = await seedRun(null);

        const read = await executeArchestraTool(
          TOOL_GET_AGENT_RUN_FULL_NAME,
          { run_id: own.id },
          context,
        );
        expect(read.isError, textOf(read)).not.toBe(true);
        expect(read.structuredContent).toMatchObject({
          run: { run_id: own.id },
        });

        for (const tool of [
          TOOL_GET_AGENT_RUN_FULL_NAME,
          TOOL_CANCEL_AGENT_RUN_FULL_NAME,
        ]) {
          const refused = await executeArchestraTool(
            tool,
            { run_id: other.id },
            context,
          );
          expect(refused.isError).toBe(true);
          expect(textOf(refused)).toContain("Run not found");
        }
        const steered = await executeArchestraTool(
          TOOL_STEER_AGENT_RUN_FULL_NAME,
          { run_id: other.id, message: "Continue." },
          context,
        );
        expect(textOf(steered)).toContain("Run not found");
        expect(await A2ATaskModel.findById(other.id)).toMatchObject({
          state: "TASK_STATE_WORKING",
        });

        const listed = await executeArchestraTool(
          TOOL_LIST_AGENT_RUNS_FULL_NAME,
          { agent_ids: [agent.id], mine_only: true },
          context,
        );
        expect(listed.isError, textOf(listed)).not.toBe(true);
        expect(
          (listed.structuredContent as { runs: { run_id: string }[] }).runs.map(
            (run) => run.run_id,
          ),
        ).toEqual([own.id]);
      });

      test("the workspace tools reach only the workspaces of runs the application started", async ({
        makeInternalAgent,
        seedAndAssignArchestraTools,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        await seedAndAssignArchestraTools(parent.id);
        const { context } = await delegatingTurn(parent);
        const own = await seedRun(execution.clientId);
        const other = await seedRun(null);
        const calls = (runId: string) =>
          [
            [TOOL_READ_WORKSPACE_FILE_SHORT_NAME, { run_id: runId, path: "a" }],
            [
              TOOL_WRITE_WORKSPACE_FILE_SHORT_NAME,
              { run_id: runId, path: "a", content: "x" },
            ],
            [
              TOOL_DELETE_WORKSPACE_SHORT_NAME,
              { run_id: runId, confirm_delete: true },
            ],
          ] as const;

        for (const [tool, args] of calls(other.id)) {
          const refused = await executeArchestraTool(
            `${ARCHESTRA_TOOL_PREFIX}${tool}`,
            args,
            context,
          );
          expect(refused.isError).toBe(true);
          expect(textOf(refused)).toContain("Run not found");
        }
        // Its own run gets past the application check: these seeded runs have
        // no workspace, and that is what the tools then report.
        for (const [tool, args] of calls(own.id)) {
          const reached = await executeArchestraTool(
            `${ARCHESTRA_TOOL_PREFIX}${tool}`,
            args,
            context,
          );
          expect(textOf(reached)).not.toContain("Run not found");
          expect(textOf(reached)).not.toContain("OAuth application");
        }
      });

      test("the run tools close again once the agent is taken back from the application", async ({
        makeInternalAgent,
      }) => {
        await grantAgentTo({ type: "oauthClient", id: applicationId });
        const parent = await makeInternalAgent({
          organizationId: agent.organizationId,
        });
        const { context } = await delegatingTurn(parent);
        const own = await seedRun(execution.clientId);
        const policy = await ResourcePermissionPolicyModel.find({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
        });
        await ResourcePermissionPolicyModel.replace({
          organizationId: agent.organizationId,
          resource: "agent",
          scope: agent.id,
          revision: policy?.revision ?? 0,
          grants: [],
        });

        for (const [tool, args] of [
          [TOOL_GET_AGENT_RUN_FULL_NAME, { run_id: own.id }],
          [TOOL_CANCEL_AGENT_RUN_FULL_NAME, { run_id: own.id }],
          [
            TOOL_LIST_AGENT_RUNS_FULL_NAME,
            { agent_ids: [agent.id], mine_only: true },
          ],
        ] as const) {
          const refused = await executeArchestraTool(tool, args, context);
          expect(refused.isError).toBe(true);
          expect(textOf(refused)).toContain(refusal);
        }
      });

      /** A finished run and the turn of `agent` that delegated it. */
      const finishedDelegation = async () => {
        const serviceAccountId = execution.serviceAccountId as string;
        const conversation = await A2AContextModel.create({
          actorKind: "serviceAccount",
          actorId: serviceAccountId,
        });
        const delegating = await A2ATaskModel.create({
          contextId: conversation.id,
          agentId: agent.id,
          state: "TASK_STATE_COMPLETED",
        });
        const run = await seedRun(execution.clientId);
        return {
          run,
          target: {
            type: "a2a" as const,
            parentTaskId: delegating.id,
            parentContextId: conversation.id,
            parentAgentId: agent.id,
          },
        };
      };

      test("a finished run's result starts a follow-up turn that carries the application", async () => {
        const start = vi
          .spyOn(detachedStart, "startDetachedAgentTask")
          .mockResolvedValue({} as never);
        const { run, target } = await finishedDelegation();

        await deliverDelegatedResultToA2AContext({
          taskId: run.id,
          target: {
            ...target,
            oauthExecution: {
              ...execution,
              serviceAccountId: execution.serviceAccountId as string,
            },
          },
          agentName: agent.name,
          text: "Done.",
        });

        expect(start).toHaveBeenCalledOnce();
        expect(start.mock.calls[0][0]).toMatchObject({
          agentId: agent.id,
          contextId: target.parentContextId,
          actor: {
            kind: "serviceAccount",
            id: execution.serviceAccountId,
            oauthExecution: execution,
            oauthClientId: execution.clientId,
          },
        });
      });
    }
  });
}
