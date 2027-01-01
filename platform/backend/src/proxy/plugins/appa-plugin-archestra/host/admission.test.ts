import { randomUUID } from "node:crypto";
import type { FastifyRequest } from "fastify";
import { vi } from "vitest";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
} from "@/models";
import { scopedSessionId } from "@/openappa/actor";
import {
  signRuntimeToolProof,
  verifyRuntimeToolProof,
} from "@/openappa/runtime-tool-claims";
import { isUnenforcedSession } from "@/openappa/unenforced";
import { resolveGatewayToolIdentity } from "@/routes/proxy/utils/gateway-tool-names";
import * as runtimeIdentity from "@/services/agent-runtime/runtime-identity";
import { expect, test } from "@/test";
import { ApiError } from "@/types";
import { admitOpenappaRequest } from "./admission";
import { scrubOpenappaIngress } from "./ingress";

type AdmissionParams = Parameters<typeof admitOpenappaRequest>[0];
type Principal = AdmissionParams["principal"];

const NO_PRINCIPAL: Principal = {
  authenticatedUserId: undefined,
  authenticatedApp: undefined,
  virtualKeyId: undefined,
  passthroughVirtualKeyId: undefined,
  userId: undefined,
  serviceAccountId: undefined,
};

async function admission(params: {
  agent: { id: string; organizationId: string };
  principal: Partial<Principal>;
  headers?: Record<string, string>;
  overrides?: Partial<AdmissionParams>;
}): Promise<AdmissionParams> {
  const request = {
    headers: { ...params.headers },
    url: "/v1/openai/chat/completions",
    raw: { headers: {} },
  } as unknown as FastifyRequest;
  const body = { model: "gpt-test", messages: [] };
  const interactionType = "openai:chatCompletions";
  return {
    request,
    body,
    originalRequest: body,
    interactionType,
    agent: params.agent,
    principal: { ...NO_PRINCIPAL, ...params.principal },
    deployment: {
      active: true,
      observing: false,
      unsupportedClientAction: "block",
    },
    chatSource: undefined,
    externalAgentId: undefined,
    inProcessRequest: false,
    internalCall: false,
    connectionProcedureBypass: false,
    ingress: scrubOpenappaIngress({ request, body, interactionType }),
    toolIdentity: await resolveGatewayToolIdentity({
      organizationId: params.agent.organizationId,
      declarations: [],
      internalChat: false,
    }),
    ...params.overrides,
  };
}

function sessionOf(
  agent: { id: string; organizationId: string },
  callerId: string,
  sessionId = agent.id,
) {
  return {
    organization_id: agent.organizationId,
    caller_id: callerId,
    session_id: scopedSessionId(callerId, sessionId),
  };
}

test("an unrecognized client is blocked, and bypassed without a session when allowed", async ({
  makeAgent,
  makeUser,
}) => {
  const agent = await makeAgent();
  const user = await makeUser();
  const unrecognizedClient = (
    unsupportedClientAction: AdmissionParams["deployment"]["unsupportedClientAction"],
  ) =>
    admission({
      agent,
      principal: { authenticatedUserId: user.id },
      overrides: {
        deployment: { active: true, observing: false, unsupportedClientAction },
      },
    });
  const session = sessionOf(agent, `user:${user.id}`);
  await expect(
    admitOpenappaRequest(await unrecognizedClient("block")),
  ).rejects.toMatchObject({ statusCode: 400 });
  expect(await isUnenforcedSession(session)).toBe(false);

  expect(
    await admitOpenappaRequest(await unrecognizedClient("bypass")),
  ).toEqual({ kind: "ungoverned" });
  expect(await isUnenforcedSession(session)).toBe(false);
});

test("a server or storage failure during admission propagates and the session stays enforced", async ({
  makeAgent,
}) => {
  const agent = await makeAgent();
  const virtualKeyId = randomUUID();
  for (const failure of [
    new ApiError(503, "runtime identity store unavailable"),
    new Error("connection reset"),
  ]) {
    const lookup = vi
      .spyOn(runtimeIdentity, "resolveRuntimeIdentityByVirtualKeys")
      .mockRejectedValue(failure);
    try {
      await expect(
        admitOpenappaRequest(
          await admission({ agent, principal: { virtualKeyId } }),
        ),
      ).rejects.toBe(failure);
    } finally {
      lookup.mockRestore();
    }
    expect(
      await isUnenforcedSession(
        sessionOf(agent, `virtual-key:${virtualKeyId}`),
      ),
    ).toBe(false);
  }
});

test("a platform authentication refusal leaves the session enforced", async ({
  makeAgent,
  makeUser,
}) => {
  const agent = await makeAgent();
  const user = await makeUser();
  const virtualKeyId = randomUUID();
  const workloadName = `workload-${randomUUID()}`;
  const actor = {
    organizationId: agent.organizationId,
    agentId: agent.id,
    actorKind: "user" as const,
    actorId: "someone-else",
    workloadName,
  };
  await expect(
    admitOpenappaRequest(
      await admission({
        agent,
        principal: { authenticatedUserId: user.id, virtualKeyId },
        overrides: {
          runtimeSnapshot: {
            organizationId: agent.organizationId,
            virtualKeyIds: [virtualKeyId],
            candidates: [
              {
                virtualKeyId,
                run: { ...actor, actorUserId: null, taskId: randomUUID() },
                workspace: { ...actor, id: randomUUID(), state: "active" },
              },
            ],
          },
        },
      }),
    ),
  ).rejects.toMatchObject({ statusCode: 401 });
  expect(await isUnenforcedSession(sessionOf(agent, `user:${user.id}`))).toBe(
    false,
  );
});

test("a Chat request for a conversation its user does not own is refused, and the session stays enforced", async ({
  makeAgent,
  makeUser,
}) => {
  const agent = await makeAgent();
  const user = await makeUser();
  const conversationId = randomUUID();
  await expect(
    admitOpenappaRequest(
      await admission({
        agent,
        principal: { userId: user.id },
        headers: { "x-appa-session-id": conversationId },
        overrides: { chatSource: "chat", inProcessRequest: true },
      }),
    ),
  ).rejects.toMatchObject({ statusCode: 403 });
  expect(
    await isUnenforcedSession(
      sessionOf(agent, `user:${user.id}`, conversationId),
    ),
  ).toBe(false);
});

test("admits and observes Grok Agent Runtime sessions under the bound workspace while still rejecting unbound Grok header mismatches", async ({
  makeAgent,
  makeUser,
}) => {
  const priorSecret = config.openappa.offerSigningSecret;
  config.openappa.offerSigningSecret = "grok-runtime-admission-secret-01234567";
  try {
    const agent = await makeAgent();
    const user = await makeUser();
    const grokHeaders = {
      "user-agent": "grok-shell/1.0.70 (linux; x86_64)",
      "x-grok-client-identifier": "grok-shell",
      "x-grok-client-mode": "interactive",
      "x-grok-session-id": randomUUID(),
    };
    const grokBody = {
      model: "grok-4",
      messages: [{ role: "user", content: "hi" }],
      tools: [{ type: "function", function: { name: "read_file" } }],
    };

    // Without a runtime binding, mismatched X-Appa-Session-ID vs X-Grok-Session-Id is rejected.
    await expect(
      admitOpenappaRequest(
        await admission({
          agent,
          principal: { authenticatedUserId: user.id },
          headers: { ...grokHeaders, "x-appa-session-id": "other-session" },
          overrides: { body: grokBody, originalRequest: grokBody },
        }),
      ),
    ).rejects.toMatchObject({
      statusCode: 400,
      message:
        "Grok native and MCP session headers must identify the same session.",
    });

    // With a verified runtime workspace binding, both enforced and observing modes
    // accept X-Appa-Session-ID=<workloadName> alongside X-Grok-Session-Id=<uuid>.
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    const virtualKeyId = randomUUID();
    const workloadName = `archestra-agent-ws-${task.id.slice(0, 8)}`;
    const workspace = await AgentWorkspaceModel.create({
      organizationId: agent.organizationId,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName,
      state: "active",
      activeTaskId: task.id,
      lastTaskId: task.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const run = await AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName,
      backend: "kubernetes",
      runtimeScope: "test",
      virtualApiKeyId: null,
    });
    const binding = runtimeIdentity.issueRuntimeBinding({
      secret: config.openappa.offerSigningSecret,
      organizationId: agent.organizationId,
      workspaceId: workspace.id,
      workloadName,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      expiresAt: Date.now() + 600_000,
    });
    if (!binding) throw new Error("Expected runtime binding token");
    const runtimeSnapshot = {
      organizationId: agent.organizationId,
      virtualKeyIds: [virtualKeyId],
      candidates: [
        {
          virtualKeyId,
          run,
          workspace,
        },
      ],
    };
    const runtimeHeaders = {
      ...grokHeaders,
      "x-appa-session-id": workloadName,
      "x-archestra-runtime-binding": binding,
    };

    const governed = await admitOpenappaRequest(
      await admission({
        agent,
        principal: { authenticatedUserId: user.id, virtualKeyId },
        headers: runtimeHeaders,
        overrides: {
          body: grokBody,
          originalRequest: grokBody,
          runtimeSnapshot,
        },
      }),
    );
    expect(governed).toMatchObject({
      kind: "governed",
      session: {
        organization_id: agent.organizationId,
        caller_id: `user:${user.id}`,
        session_id: `user:${user.id}|${workloadName}`,
        presenter: "runtime",
      },
      identity: {
        sessionId: workloadName,
        provenance: "appa-header",
      },
      facts: {
        agentRuntimeRun: true,
        runtimeSessionId: `user:${user.id}|${workloadName}`,
      },
    });

    // The same user naming the runtime's session without its binding reaches
    // the same scoped id, which only the run's binding may open.
    await expect(
      admitOpenappaRequest(
        await admission({
          agent,
          principal: { authenticatedUserId: user.id },
          headers: {
            ...grokHeaders,
            "x-grok-session-id": workloadName,
            "x-appa-session-id": workloadName,
          },
          overrides: { body: grokBody, originalRequest: grokBody },
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 409 });

    // A session of the same user that names no workspace is attended.
    const attended = await admitOpenappaRequest(
      await admission({
        agent,
        principal: { authenticatedUserId: user.id },
        headers: {
          ...grokHeaders,
          "x-grok-session-id": "foreground",
          "x-appa-session-id": "foreground",
        },
        overrides: { body: grokBody, originalRequest: grokBody },
      }),
    );
    expect(attended).toMatchObject({
      kind: "governed",
      session: {
        session_id: `user:${user.id}|foreground`,
        presenter: "attended",
      },
    });

    const observed = await admitOpenappaRequest(
      await admission({
        agent,
        principal: { authenticatedUserId: user.id, virtualKeyId },
        headers: runtimeHeaders,
        overrides: {
          body: grokBody,
          originalRequest: grokBody,
          runtimeSnapshot,
          deployment: {
            active: false,
            observing: true,
            unsupportedClientAction: "bypass",
          },
        },
      }),
    );
    expect(observed).toMatchObject({
      kind: "observed",
      trustedContext: {
        session: {
          organization_id: agent.organizationId,
          caller_id: `user:${user.id}`,
          session_id: `user:${user.id}|${workloadName}`,
        },
        agentRuntimeRun: true,
      },
    });

    // Off, an unbound request naming the run's workspace is not recorded
    // under it: the run did not start while Guardrails were off.
    const unboundObserved = await admitOpenappaRequest(
      await admission({
        agent,
        principal: { authenticatedUserId: user.id },
        headers: {
          ...grokHeaders,
          "x-grok-session-id": workloadName,
          "x-appa-session-id": workloadName,
        },
        overrides: {
          body: grokBody,
          originalRequest: grokBody,
          deployment: {
            active: false,
            observing: true,
            unsupportedClientAction: "bypass",
          },
        },
      }),
    );
    expect(unboundObserved.kind).toBe("ungoverned");
  } finally {
    config.openappa.offerSigningSecret = priorSecret;
  }
});

test("a passthrough key with no person behind it is admitted only as the Agent Runtime run it is bound to", async ({
  makeAgent,
}) => {
  const priorSecret = config.openappa.offerSigningSecret;
  config.openappa.offerSigningSecret = "delegated-run-admission-secret-0123456";
  try {
    const agent = await makeAgent();
    const serviceAccountId = randomUUID();
    // As a service account's run on a person's Claude subscription sends it.
    const passthroughVirtualKeyId = randomUUID();
    const principal = { passthroughVirtualKeyId, serviceAccountId };

    // The key alone names no run: the request is as unauthenticated as before.
    await expect(
      admitOpenappaRequest(await admission({ agent, principal })),
    ).rejects.toMatchObject({
      statusCode: 401,
      message: "OpenAPPA requires an authenticated proxy request",
    });

    const actor = {
      actorKind: "serviceAccount" as const,
      actorId: serviceAccountId,
    };
    const context = await A2AContextModel.create(actor);
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    const workloadName = `archestra-agent-ws-${task.id.slice(0, 8)}`;
    const workspace = await AgentWorkspaceModel.create({
      organizationId: agent.organizationId,
      agentId: agent.id,
      ...actor,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName,
      state: "active",
      activeTaskId: task.id,
      lastTaskId: task.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
    const run = await AgentRunModel.create({
      organizationId: agent.organizationId,
      taskId: task.id,
      agentId: agent.id,
      ...actor,
      workloadName,
      backend: "kubernetes",
      runtimeScope: "test",
      virtualApiKeyId: null,
    });
    const binding = runtimeIdentity.issueRuntimeBinding({
      secret: config.openappa.offerSigningSecret,
      organizationId: agent.organizationId,
      workspaceId: workspace.id,
      workloadName,
      taskId: task.id,
      agentId: agent.id,
      ...actor,
      expiresAt: Date.now() + 600_000,
    });
    if (!binding) throw new Error("Expected runtime binding token");
    const runtimeSnapshot = {
      organizationId: agent.organizationId,
      virtualKeyIds: [passthroughVirtualKeyId],
      candidates: [{ virtualKeyId: passthroughVirtualKeyId, run, workspace }],
    };

    const governed = await admitOpenappaRequest(
      await admission({
        agent,
        principal,
        headers: {
          "x-appa-session-id": workloadName,
          "x-archestra-runtime-binding": binding,
        },
        overrides: { runtimeSnapshot },
      }),
    );
    expect(governed).toMatchObject({
      kind: "governed",
      session: { organization_id: agent.organizationId, presenter: "runtime" },
      facts: { agentRuntimeRun: true },
    });

    // Bound to a run, but without that run's binding: still refused.
    await expect(
      admitOpenappaRequest(
        await admission({
          agent,
          principal,
          headers: { "x-appa-session-id": workloadName },
          overrides: { runtimeSnapshot },
        }),
      ),
    ).rejects.toMatchObject({ statusCode: 400 });
  } finally {
    config.openappa.offerSigningSecret = priorSecret;
  }
});

test("an in-process run as a service account signs runtime calls the gateway admits as that account", async ({
  makeAgent,
}) => {
  const agent = await makeAgent();
  const serviceAccountId = randomUUID();
  const sessionId = `a2a-${randomUUID()}`;
  const priorSecret = config.openappa.offerSigningSecret;
  config.openappa.offerSigningSecret = "service-account-admission-secret-0123";
  try {
    const admitted = await admitOpenappaRequest(
      await admission({
        agent,
        principal: { serviceAccountId },
        headers: { "x-appa-session-id": sessionId },
        overrides: { inProcessRequest: true },
      }),
    );
    const caller = `user:${serviceAccountUserId(serviceAccountId)}`;
    expect(admitted).toMatchObject({
      kind: "governed",
      callerId: caller,
      session: {
        organization_id: agent.organizationId,
        caller_id: caller,
        // The platform named its own session: it stays unscoped.
        session_id: sessionId,
      },
    });
    if (admitted.kind !== "governed") throw new Error("not governed");

    // The gateway runs the tool under the account's synthetic user id.
    const action = "agent__writer";
    const proof = signRuntimeToolProof({
      session: admitted.session,
      toolCallId: "toolu_1",
      action,
      arguments: { message: "hi" },
      spawn: true,
      secret: config.openappa.offerSigningSecret,
    });
    expect(
      verifyRuntimeToolProof({
        proof,
        organizationId: agent.organizationId,
        callerId: runtimeIdentity.authenticatedRuntimeSpender({
          userId: serviceAccountUserId(serviceAccountId),
        }),
        action,
        secret: config.openappa.offerSigningSecret,
      }),
    ).not.toBeNull();
  } finally {
    config.openappa.offerSigningSecret = priorSecret;
  }
});
