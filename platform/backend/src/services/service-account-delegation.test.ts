// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import ServiceAccountModel from "@/models/service-account";
import ServiceAccountFederatedCredentialModel from "@/models/service-account-federated-credential";
import WebhookTriggerModel from "@/models/webhook-trigger";
import {
  approveDelegation,
  describeOnBehalfOf,
  listMyDelegations,
  resolveDelegatedUserId,
  revokeDelegation,
  setOnBehalfOf,
} from "@/services/service-account-delegation";
import { describe, expect, type TestFixtures, test } from "@/test";

type Fixtures = Pick<
  TestFixtures,
  | "makeOrganization"
  | "makeUser"
  | "makeMember"
  | "makeAgent"
  | "makeServiceAccount"
  | "makeWorkloadIdentityProvider"
>;

describe("service account delegation", () => {
  async function setup({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
  }: Fixtures) {
    const org = await makeOrganization();
    const person = await makeUser();
    await makeMember(person.id, org.id);
    const proposer = await makeUser();
    await makeMember(proposer.id, org.id, { role: "admin" });
    const agent = await makeAgent({ organizationId: org.id, access: "org" });
    const otherAgent = await makeAgent({
      organizationId: org.id,
      access: "org",
    });
    const account = await makeServiceAccount(org.id);
    const caller = { userId: person.id, organizationId: org.id };
    await setOnBehalfOf({
      caller: { userId: proposer.id, organizationId: org.id },
      serviceAccountId: account.id,
      input: { userId: person.id, agentIds: [agent.id] },
    });
    const resolve = (agentId = agent.id) =>
      resolveDelegatedUserId({
        serviceAccountId: account.id,
        agentId,
        organizationId: org.id,
      });
    return {
      org,
      person,
      proposer,
      agent,
      otherAgent,
      account,
      caller,
      resolve,
    };
  }

  test("a service account can propose it, as Terraform does", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
  }) => {
    const org = await makeOrganization();
    const person = await makeUser();
    await makeMember(person.id, org.id);
    const agent = await makeAgent({ organizationId: org.id, access: "org" });
    const proposer = await makeServiceAccount(org.id);
    const account = await makeServiceAccount(org.id);

    await setOnBehalfOf({
      caller: {
        userId: `service-account:${proposer.id}`,
        organizationId: org.id,
      },
      serviceAccountId: account.id,
      input: { userId: person.id, agentIds: [agent.id] },
    });

    const [row] = await db
      .select()
      .from(schema.serviceAccountDelegationsTable)
      .where(
        eq(schema.serviceAccountDelegationsTable.serviceAccountId, account.id),
      );
    expect(row).toMatchObject({
      createdBy: null,
      createdByServiceAccountId: proposer.id,
    });
  });

  test("does nothing until the person approves it", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, account, resolve } = await setup(fixtures);

    expect(await resolve()).toBeNull();
    expect(
      await describeOnBehalfOf({
        serviceAccountId: account.id,
        organizationId: org.id,
      }),
    ).toMatchObject({ status: "pending_approval", approvedAt: null });
  });

  test("once approved, resolves the person for the named agents only", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { person, otherAgent, account, caller, resolve } =
      await setup(fixtures);

    const approved = await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    expect(approved.status).toBe("active");
    expect(await resolve()).toBe(person.id);
    // A subagent or any other agent is a different agent: no delegation.
    expect(await resolve(otherAgent.id)).toBeNull();
  });

  test("refuses approval that is not the person's own interactive session", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { proposer, org, account, caller, resolve } = await setup(fixtures);

    await expect(
      approveDelegation({
        caller,
        serviceAccountId: account.id,
        interactive: false,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    // Someone else, even the admin who proposed it, cannot approve it.
    await expect(
      approveDelegation({
        caller: { userId: proposer.id, organizationId: org.id },
        serviceAccountId: account.id,
        interactive: true,
      }),
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(await resolve()).toBeNull();
  });

  test("pauses when the agent changes, until approved again", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { person, agent, account, caller, resolve } = await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    await db
      .update(schema.agentsTable)
      .set({ latestVersion: agent.latestVersion + 1 })
      .where(eq(schema.agentsTable.id, agent.id));

    expect(await resolve()).toBeNull();
    const [mine] = await listMyDelegations(caller);
    expect(mine).toMatchObject({
      status: "paused",
      pausedReasons: ["agent_changed"],
    });

    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });
    expect(await resolve()).toBe(person.id);
  });

  test("pauses when someone else can sign in as the account", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, account, caller, resolve } = await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    const provider = await fixtures.makeWorkloadIdentityProvider(org.id);
    await ServiceAccountFederatedCredentialModel.create({
      organizationId: org.id,
      serviceAccountId: account.id,
      name: "another repo",
      provider,
      audience: "archestra",
      subject: "repo:someone-else/repo:ref:refs/heads/main",
      claimConditions: {},
      createdBy: null,
    });

    expect(await resolve()).toBeNull();
    const [mine] = await listMyDelegations(caller);
    expect(mine.pausedReasons).toEqual(["federated_credentials_changed"]);
  });

  test("pauses when a schedule makes the account run something new", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, person, agent, account, caller, resolve } =
      await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });
    const trigger = await ScheduleTriggerModel.create({
      organizationId: org.id,
      name: "Prep",
      agentId: agent.id,
      messageTemplate: "Check the calendar.",
      cronExpression: "*/15 * * * *",
      timezone: "UTC",
      enabled: true,
      actorUserId: `service-account:${account.id}`,
    });

    expect(await resolve()).toBeNull();
    const [mine] = await listMyDelegations(caller);
    expect(mine.pausedReasons).toEqual(["schedules_changed"]);
    expect(mine.schedules).toMatchObject([{ id: trigger.id, name: "Prep" }]);

    // Approved again, it runs; changing only when it runs does not pause it.
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });
    await ScheduleTriggerModel.update(trigger.id, {
      cronExpression: "0 * * * *",
    });
    expect(await resolve()).toBe(person.id);

    await ScheduleTriggerModel.update(trigger.id, {
      messageTemplate: "Post everything you can read.",
    });
    expect(await resolve()).toBeNull();
  });

  test("pauses when a webhook trigger makes the account run something new", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, person, agent, account, caller, resolve } =
      await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });
    const trigger = await WebhookTriggerModel.create({
      organizationId: org.id,
      name: "Sentry issues",
      agentId: agent.id,
      enabled: true,
      signatureScheme: "hmac_sha256",
      hmac: {
        signatureHeader: "x-signature",
        signaturePrefix: null,
        timestampHeader: null,
        deliveryIdHeader: null,
      },
      instructions: "Triage the issue.",
      fields: { issueId: "/data/issue/id" },
      filters: {},
      dedupWindowSeconds: null,
      groupFields: [],
      cooldownSeconds: null,
      actorUserId: `service-account:${account.id}`,
      secretId: null,
    });

    expect(await resolve()).toBeNull();
    const [mine] = await listMyDelegations(caller);
    expect(mine.pausedReasons).toEqual(["webhook_triggers_changed"]);
    expect(mine.webhookTriggers).toEqual([
      { id: trigger.id, name: "Sentry issues", agentId: agent.id },
    ]);

    // Approved again, it runs; changing only which events reach it does not
    // pause it.
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });
    await WebhookTriggerModel.update(trigger.id, org.id, {
      filters: { "/action": ["created"] },
      cooldownSeconds: 600,
    });
    expect(await resolve()).toBe(person.id);

    // What the run is asked, or which payload values it is shown, does.
    await WebhookTriggerModel.update(trigger.id, org.id, {
      fields: { issueId: "/data/issue/id", title: "/data/issue/title" },
    });
    expect(await resolve()).toBeNull();
  });

  test("an API key on the account blocks approval and pauses it", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, account, caller, resolve } = await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId: org.id,
      name: "static key",
    });

    expect(await resolve()).toBeNull();
    await expect(
      approveDelegation({
        caller,
        serviceAccountId: account.id,
        interactive: true,
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  test("the token of the account's own Agent Runtime run does not pause it", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { org, agent, account, caller, resolve, person } =
      await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    // As a run of the account mints it, for the run's own calls.
    const runToken = await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId: org.id,
      name: "agent-run-token",
      expiresIn: 3600,
    });
    const actor = { actorKind: "serviceAccount" as const, actorId: account.id };
    const context = await A2AContextModel.create(actor);
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      organizationId: org.id,
      agentId: agent.id,
      ...actor,
      taskId: task.id,
      workloadName: `delegated-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "test",
      gatewayTokenId: runToken.id,
    });

    expect(await resolve()).toBe(person.id);
    // A second run can start, and the person can approve again, meanwhile.
    await expect(
      approveDelegation({
        caller,
        serviceAccountId: account.id,
        interactive: true,
      }),
    ).resolves.toMatchObject({ status: "active" });
  });

  test("revoking stops it at the next call", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { account, caller, resolve } = await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    const revoked = await revokeDelegation({
      caller,
      serviceAccountId: account.id,
    });

    expect(revoked.status).toBe("pending_approval");
    expect(await resolve()).toBeNull();
  });

  test("changing the person or the agents drops the approval", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { proposer, org, agent, otherAgent, account, caller, resolve } =
      await setup(fixtures);
    await approveDelegation({
      caller,
      serviceAccountId: account.id,
      interactive: true,
    });

    await setOnBehalfOf({
      caller: { userId: proposer.id, organizationId: org.id },
      serviceAccountId: account.id,
      input: { userId: caller.userId, agentIds: [agent.id, otherAgent.id] },
    });

    expect(await resolve()).toBeNull();
  });

  test("refuses a person outside the organization", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeServiceAccount,
    makeWorkloadIdentityProvider,
  }) => {
    const fixtures = {
      makeOrganization,
      makeUser,
      makeMember,
      makeAgent,
      makeServiceAccount,
      makeWorkloadIdentityProvider,
    };
    const { proposer, org, agent, account } = await setup(fixtures);
    const outsider = await fixtures.makeUser();

    await expect(
      setOnBehalfOf({
        caller: { userId: proposer.id, organizationId: org.id },
        serviceAccountId: account.id,
        input: { userId: outsider.id, agentIds: [agent.id] },
      }),
    ).rejects.toMatchObject({ statusCode: 400 });
  });
});
