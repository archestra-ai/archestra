// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { describe } from "vitest";
import { A2AManager } from "@/agents/a2a/a2a-manager";
import { A2AProtocolTaskState } from "@/agents/a2a/a2a-protocol";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
  ManagedOauthClientModel,
  ServiceAccountModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { beforeEach, expect, test } from "@/test";
import type { Agent, AgentRunRecord } from "@/types";
import {
  oauthApplicationRuntimeRefusal,
  stopRunsOfUnauthorizedOAuthApplications,
} from "./oauth-application-access";

describe("Agent Runtime runs started by an OAuth application", () => {
  let agent: Agent;
  let accountId: string;
  let application: { id: string; clientId: string };
  const manager = new A2AManager({ taskMode: "full" });

  /** The pass the run reconciler makes, canceling through the real task lifecycle. */
  const sweep = (runs: {
    open?: AgentRunRecord[];
    retained?: AgentRunRecord[];
  }) =>
    stopRunsOfUnauthorizedOAuthApplications({
      open: runs.open ?? [],
      retained: runs.retained ?? [],
      cancelTask: async ({ run, statusReason }) => {
        await manager.cancelTask({
          actor: {
            kind: run.actorKind,
            id: run.actorId,
            organizationId: run.organizationId,
          },
          agentId: run.agentId,
          request: { id: run.taskId },
          statusReason,
        });
      },
    });

  /** A working turn of the agent, started by the application unless told otherwise. */
  const startRun = async (
    overrides: { oauthClientId?: string | null } = {},
  ) => {
    const context = await A2AContextModel.create({
      actorKind: "serviceAccount",
      actorId: accountId,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    return AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "serviceAccount",
      actorId: accountId,
      actorUserId: null,
      oauthClientId:
        overrides.oauthClientId === undefined
          ? application.clientId
          : overrides.oauthClientId,
      workloadName: `agent-run-test-${task.id.slice(0, 8)}`,
      backend: "kubernetes",
      runtimeScope: "default",
    });
  };

  const refusal = () =>
    oauthApplicationRuntimeRefusal({
      organizationId: agent.organizationId,
      agentId: agent.id,
      clientId: application.clientId,
      serviceAccountId: accountId,
    });

  const agentPolicy = () => ({
    organizationId: agent.organizationId,
    resource: "agent" as const,
    scope: agent.id,
  });

  /** Make these the only recipients of the agent, each with Can use. */
  const giveAgentTo = async (
    subjects: Parameters<
      typeof ResourcePermissionPolicyModel.addSubjectGrant
    >[0]["subject"][],
  ) => {
    const policy = await ResourcePermissionPolicyModel.find(agentPolicy());
    const replaced = await ResourcePermissionPolicyModel.replace({
      ...agentPolicy(),
      revision: policy?.revision ?? 0,
      grants: subjects.map((subject) => ({
        subject,
        actions: ["read", "use"],
      })),
    });
    expect(replaced).not.toBeNull();
  };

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
      await makeMember(user.id, org.id, { role: "admin" });
      const account = await makeServiceAccount(org.id);
      accountId = account.id;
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
        name: "Synthetic background application",
        grantType: "client_credentials",
        scopes: ["a2a"],
        serviceAccountId: account.id,
        allowedGatewayIds: [agent.id],
      });
      application = { id: oauthClient.id, clientId: oauthClient.clientId };
      await giveAgentTo([
        { type: "serviceAccount", id: account.id },
        { type: "oauthClient", id: oauthClient.id },
      ]);
    },
  );

  test("a run keeps working with no access token left, while the application may use the agent", async () => {
    // No access token exists at all: none is consulted once a run started.
    const run = await startRun();
    expect(await refusal()).toBeNull();
    expect(await sweep({ open: [run] })).toEqual(new Set());
    expect(await A2ATaskModel.findById(run.taskId)).toMatchObject({
      state: "TASK_STATE_WORKING",
    });
  });

  const revocations: {
    name: string;
    expected: Awaited<ReturnType<typeof refusal>>;
    revoke: () => Promise<unknown>;
  }[] = [
    {
      name: "the application is deleted",
      expected: "unavailable",
      revoke: () =>
        ManagedOauthClientModel.delete({
          id: application.id,
          organizationId: agent.organizationId,
        }),
    },
    {
      name: "the application no longer lists the agent",
      expected: "unavailable",
      revoke: () =>
        ManagedOauthClientModel.update({
          id: application.id,
          organizationId: agent.organizationId,
          name: "Synthetic background application",
          allowedGatewayIds: [],
        }),
    },
    {
      name: "the application loses the a2a scope",
      expected: "unavailable",
      revoke: () =>
        ManagedOauthClientModel.update({
          id: application.id,
          organizationId: agent.organizationId,
          name: "Synthetic background application",
          scopes: ["mcp"],
        }),
    },
    {
      name: "the application is taken off its service account",
      expected: "not_bound",
      revoke: () =>
        ManagedOauthClientModel.update({
          id: application.id,
          organizationId: agent.organizationId,
          name: "Synthetic background application",
          serviceAccountId: null,
        }),
    },
    {
      name: "the service account is disabled",
      expected: "unavailable",
      revoke: () =>
        ServiceAccountModel.update(accountId, agent.organizationId, {
          disabled: true,
        }),
    },
    {
      name: "the service account can no longer use the agent",
      expected: "unavailable",
      revoke: () => giveAgentTo([{ type: "oauthClient", id: application.id }]),
    },
    {
      name: "the agent's permissions no longer name the application",
      expected: "not_granted",
      revoke: () => giveAgentTo([{ type: "serviceAccount", id: accountId }]),
    },
  ];

  for (const { name, expected, revoke } of revocations) {
    test(`a working run is canceled once ${name}`, async () => {
      const run = await startRun();
      const own = await startRun({ oauthClientId: null });
      await revoke();

      expect(await refusal()).toBe(expected);
      expect(await sweep({ open: [run, own] })).toEqual(new Set([run.id]));
      expect(await A2ATaskModel.findById(run.taskId)).toMatchObject({
        state: "TASK_STATE_CANCELED",
        statusReason: expect.stringContaining(
          "the OAuth application that started it can no longer use this agent",
        ),
      });
      // A run the service account's own key started is not the sweep's to stop.
      expect(await A2ATaskModel.findById(own.taskId)).toMatchObject({
        state: "TASK_STATE_WORKING",
      });
      // A later pass finds the task settled and cancels nothing twice.
      expect(await sweep({ open: [run] })).toEqual(new Set([run.id]));
    });
  }

  test("a kept session of a finished turn is suspended once the application loses the agent", async () => {
    const run = await startRun();
    const task = await A2ATaskModel.findById(run.taskId);
    await A2ATaskModel.transitionStateWithEvent({
      id: run.taskId,
      to: "TASK_STATE_COMPLETED",
      allowedFrom: ["TASK_STATE_WORKING"],
      eventPayload: {
        statusUpdate: {
          taskId: run.taskId,
          contextId: task?.contextId as string,
          status: { state: A2AProtocolTaskState.Completed },
        },
      },
    });
    await AgentRunModel.close({ id: run.id });
    const workspace = await AgentWorkspaceModel.create({
      id: run.taskId,
      organizationId: run.organizationId,
      agentId: run.agentId,
      actorKind: run.actorKind,
      actorId: run.actorId,
      backend: run.backend,
      runtimeScope: run.runtimeScope,
      workloadName: run.workloadName,
      lastTaskId: run.taskId,
      state: "idle",
      expiresAt: new Date(Date.now() + 3_600_000),
    });

    expect(await sweep({ retained: [run] })).toEqual(new Set());
    expect(await AgentWorkspaceModel.findById(workspace.id)).toMatchObject({
      state: "idle",
    });

    await ManagedOauthClientModel.delete({
      id: application.id,
      organizationId: agent.organizationId,
    });

    expect(await sweep({ retained: [run] })).toEqual(new Set([run.id]));
    expect(await AgentWorkspaceModel.findById(workspace.id)).toMatchObject({
      state: "suspending",
    });
  });
});
