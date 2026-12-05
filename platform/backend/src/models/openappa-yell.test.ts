import client from "prom-client";
import { initializeOpenappaMetrics } from "@/observability/metrics/openappa";
import { expect, test } from "@/test";
import OpenAppaYellModel from "./openappa-yell";

test("agent attribution is nullable and survives retries, and agent/user filters intersect", async ({
  makeOrganization,
  makeAgent,
}) => {
  const organizationId = (await makeOrganization()).id;
  const agent = await makeAgent({ organizationId });
  const otherAgent = await makeAgent({ organizationId });
  const input = {
    organizationId,
    callerId: "user:first",
    sessionId: "session",
    message: "The report needs review",
    withTrajectory: false,
  };
  const first = await OpenAppaYellModel.record({
    ...input,
    agentId: agent.id,
    toolCallId: "first",
  });
  const otherUser = await OpenAppaYellModel.record({
    ...input,
    callerId: "user:second",
    agentId: agent.id,
    toolCallId: "second",
  });
  await OpenAppaYellModel.record({
    ...input,
    agentId: otherAgent.id,
    toolCallId: "third",
  });
  const legacy = await OpenAppaYellModel.record({
    ...input,
    toolCallId: "legacy",
  });
  expect(legacy.agentId).toBeNull();
  expect(
    (await OpenAppaYellModel.record({ ...input, toolCallId: "first" })).agentId,
  ).toBe(agent.id);
  const list = (
    filters: { agentId?: string; userId?: string; callerId?: string } = {},
  ) =>
    OpenAppaYellModel.list({
      organizationId,
      status: "all",
      limit: 20,
      ...filters,
    });
  expect(
    (await list({ agentId: agent.id })).data.map((row) => row.id).sort(),
  ).toEqual([first.id, otherUser.id].sort());
  expect(
    (await list({ agentId: agent.id, userId: "first" })).data.map(
      (row) => row.id,
    ),
  ).toEqual([first.id]);
  expect((await list({ userId: "first" })).data).toHaveLength(3);
  expect(
    (await list({ callerId: "user:first", userId: "second" })).data,
  ).toEqual([]);
  const otherOrg = (await makeOrganization()).id;
  expect(
    (
      await OpenAppaYellModel.list({
        organizationId: otherOrg,
        status: "all",
        limit: 20,
        agentId: agent.id,
      })
    ).data,
  ).toEqual([]);
});

test("a retried agent yell is one row and counts once in openappa_yells_total", async ({
  makeOrganization,
}) => {
  initializeOpenappaMetrics();
  const organizationId = (await makeOrganization()).id;
  const yell = {
    organizationId,
    callerId: "user:u1",
    sessionId: "user:u1|s1",
    toolCallId: "call-1",
    message: "the remedy plan makes no sense",
    withTrajectory: false,
    superyell: true,
  };
  const before = await agentSuperyells();
  const first = await OpenAppaYellModel.record(yell);
  const retried = await OpenAppaYellModel.record(yell);
  expect(retried.id).toBe(first.id);
  expect((await agentSuperyells()) - before).toBe(1);
});

async function agentSuperyells(): Promise<number> {
  const values =
    (await client.register.getSingleMetric("openappa_yells_total")?.get())
      ?.values ?? [];
  return (
    values.find(
      (v) => v.labels.kind === "agent" && v.labels.superyell === "true",
    )?.value ?? 0
  );
}
