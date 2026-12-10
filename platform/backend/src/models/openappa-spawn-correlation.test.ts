import db, { schema } from "@/database";
import { openappaActor } from "@/openappa/actor";
import { expect, test } from "@/test";
import { seedChildSpawn } from "@/test/openappa-child-spawn";
import OpenAppaSessionModel from "./openappa-session";
import OpenAppaSpawnCorrelationModel from "./openappa-spawn-correlation";

test("recovers the child's recorded spawn, not another open sibling spawn", async ({
  makeOrganization,
}) => {
  const { id: organizationId } = await makeOrganization();
  const callerId = "user:test";
  const parentSessionId = `${callerId}|parent`;
  const childSessionId = `${parentSessionId}:child`;
  const root = openappaActor(parentSessionId);
  const scope = { organizationId, callerId, parentSessionId, childSessionId };

  await db.insert(schema.openappaSessionsTable).values({
    actor: openappaActor(childSessionId),
    root,
    organizationId,
    callerId,
    sessionId: childSessionId,
    parentId: parentSessionId,
    startDecision: { decision: "ack", protocol: 1 },
  });
  const spawn = (callId: string) => ({
    organizationId,
    callerId,
    sessionId: parentSessionId,
    operationId: `call:${callId}`,
    root,
    status: "complete",
    input: { semantic: { event: "tool_call", tool: "Agent", spawn: true } },
    decision: { decision: "allow_call" },
  });
  const prompt = (sessionId: string, callId: string, operationId: string) => ({
    organizationId,
    callerId,
    sessionId,
    operationId,
    root,
    status: "complete",
    input: { semantic: { event: "prompt", spawn_call_id: callId } },
    decision: { decision: "ack" },
  });
  await db.insert(schema.openappaOperationsTable).values(spawn("first"));
  expect(await OpenAppaSpawnCorrelationModel.soleOpenSpawn(scope)).toBeNull();
  await db
    .insert(schema.openappaOperationsTable)
    .values(prompt(childSessionId, "first", "prompt:child-start"));

  expect(await OpenAppaSpawnCorrelationModel.soleOpenSpawn(scope)).toBe(
    "first",
  );
  expect(
    await OpenAppaSpawnCorrelationModel.soleOpenSpawn({
      ...scope,
      childSessionId: `${parentSessionId}:other-child`,
    }),
  ).toBeNull();

  await db.insert(schema.openappaProcessedResultsTable).values({
    organizationId,
    callerId,
    sessionId: parentSessionId,
    toolCallId: "first",
    root,
    status: "complete",
    approvedOutput: "completed",
    decision: { decision: "tool_result" },
  });
  expect(await OpenAppaSpawnCorrelationModel.soleOpenSpawn(scope)).toBe(
    "first",
  );

  await db.insert(schema.openappaOperationsTable).values(spawn("second"));
  expect(await OpenAppaSpawnCorrelationModel.soleOpenSpawn(scope)).toBe(
    "first",
  );

  const siblingSessionId = `${parentSessionId}:sibling`;
  await db.insert(schema.openappaSessionsTable).values({
    actor: openappaActor(siblingSessionId),
    root,
    organizationId,
    callerId,
    sessionId: siblingSessionId,
    parentId: parentSessionId,
    startDecision: { decision: "ack", protocol: 1 },
  });
  expect(
    await OpenAppaSpawnCorrelationModel.soleOpenSpawn({
      ...scope,
      childSessionId: siblingSessionId,
    }),
  ).toBeNull();
  await db.insert(schema.openappaOperationsTable).values({
    organizationId,
    callerId,
    sessionId: siblingSessionId,
    operationId: "call:sibling-web-search",
    root,
    status: "complete",
    input: {
      semantic: {
        event: "tool_call",
        tool: "WebSearch",
        spawn_call_id: "second",
      },
    },
    decision: { decision: "allow_call" },
  });
  expect(
    await OpenAppaSpawnCorrelationModel.soleOpenSpawn({
      ...scope,
      childSessionId: siblingSessionId,
    }),
  ).toBe("second");

  await db
    .insert(schema.openappaOperationsTable)
    .values(prompt(childSessionId, "second", "prompt:contradictory"));
  expect(await OpenAppaSpawnCorrelationModel.soleOpenSpawn(scope)).toBeNull();
});

test("a child is in the background only when its own spawn asked for it", async ({
  makeOrganization,
}) => {
  const { id: organizationId } = await makeOrganization();
  const callerId = "user:test";
  const parentId = `${callerId}|parent`;
  const child = (name: string) => ({
    organization_id: organizationId,
    caller_id: callerId,
    session_id: `${parentId}:${name}`,
    parent_id: parentId,
  });
  await seedChildSpawn({
    child: child("background"),
    spawnCallId: "spawn-background",
    spawnArguments: { prompt: "Audit.", run_in_background: true },
  });
  await seedChildSpawn({
    child: child("foreground"),
    spawnCallId: "spawn-foreground",
    spawnArguments: { prompt: "Audit." },
  });

  expect(
    await OpenAppaSpawnCorrelationModel.isBackgroundChild(child("background")),
  ).toBe(true);
  expect(
    await OpenAppaSpawnCorrelationModel.isBackgroundChild(child("foreground")),
  ).toBe(false);
  expect(
    await OpenAppaSpawnCorrelationModel.isBackgroundChild({
      organization_id: organizationId,
      caller_id: callerId,
      session_id: parentId,
    }),
  ).toBe(false);
});

test("a compacted spawn still names the agent from its allowed arguments", async ({
  makeOrganization,
}) => {
  const { id: organizationId } = await makeOrganization();
  const callerId = "user:test";
  const parentSessionId = `${callerId}|parent`;
  const root = openappaActor(parentSessionId);
  await db.insert(schema.openappaOperationsTable).values({
    organizationId,
    callerId,
    sessionId: parentSessionId,
    operationId: "call:spawn-auditor",
    root,
    status: "complete",
    input: {
      semantic: {
        event: "tool_call",
        tool: "Agent",
        spawn: true,
        arguments: {
          name: "auditor",
          description: "Audit the triggers",
          prompt: "Audit the schedule triggers.",
        },
      },
    },
    decision: { decision: "allow_call" },
  });
  await db.insert(schema.openappaProcessedResultsTable).values({
    organizationId,
    callerId,
    sessionId: parentSessionId,
    toolCallId: "spawn-auditor",
    root,
    status: "complete",
    approvedOutput:
      "Spawned successfully.\nagent_id: auditor@team\nname: auditor",
    decision: { decision: "ack" },
  });
  await db.insert(schema.openappaSessionsTable).values({
    actor: openappaActor(parentSessionId),
    root,
    organizationId,
    callerId,
    sessionId: parentSessionId,
    parentId: `${callerId}|grandparent`,
    startDecision: { decision: "ack" },
  });

  expect(
    await OpenAppaSpawnCorrelationModel.allowedSpawnAliases({
      organizationId,
      callerId,
      parentSessionId,
    }),
  ).toEqual([
    {
      spawnCallId: "spawn-auditor",
      name: "auditor",
      description: "Audit the triggers",
      launchText:
        "Spawned successfully.\nagent_id: auditor@team\nname: auditor",
    },
  ]);
  expect(
    await OpenAppaSessionModel.familySession({
      organizationId,
      sessionId: parentSessionId,
      callerId,
    }),
  ).toEqual({
    sessionId: parentSessionId,
    parentId: `${callerId}|grandparent`,
    callerId,
  });
});

test("records verbatim inline spawn return fields on allowed spawns and falls back to non-default semantic.declares", async ({
  makeOrganization,
}) => {
  const { id: organizationId } = await makeOrganization();
  const callerId = "user:test";
  const sessionId = `${callerId}|parent-inline`;
  const root = openappaActor(sessionId);

  const schemaWithClosedRoot = {
    type: "object",
    properties: {
      verified_overcharge_usd: {
        type: "integer",
        minimum: 0,
        maximum: 10000,
      },
    },
    required: ["verified_overcharge_usd"],
    additionalProperties: false,
  };

  await db.insert(schema.openappaOperationsTable).values([
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-verbatim",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: {
            label: { trust: null, audience: null },
            return_schema: {
              type: "object",
              properties: {
                verified_overcharge_usd: {
                  type: "integer",
                  minimum: 0,
                  maximum: 10000,
                },
              },
              required: ["verified_overcharge_usd"],
            },
          },
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-fallback-floor",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: { label: { trust: "suspicious", audience: null } },
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-default-as-spoken",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: { label: { trust: null, audience: null } },
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-mode-as-spoken",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: { label: { trust: null, audience: null } },
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-mode-no-return",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: { no_return: true },
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      organizationId,
      callerId,
      sessionId,
      operationId: "call:spawn-denied",
      root,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          declares: { no_return: true },
        },
      },
      decision: { decision: "deny_call" },
    },
  ]);

  await OpenAppaSpawnCorrelationModel.recordInlineSpawnReturns({
    organizationId,
    callerId,
    sessionId,
    entries: [
      {
        toolCallId: "spawn-verbatim",
        fields: { return_schema: schemaWithClosedRoot },
      },
      {
        toolCallId: "spawn-mode-as-spoken",
        fields: { return_mode: "as_spoken" },
      },
      {
        toolCallId: "spawn-mode-no-return",
        fields: { return_mode: "no_return" },
      },
      {
        toolCallId: "spawn-denied",
        fields: { no_return: true },
      },
    ],
  });

  const restored = await OpenAppaSpawnCorrelationModel.inlineSpawnReturns({
    organizationId,
    callerId,
    sessionId,
    toolCallIds: [
      "spawn-verbatim",
      "spawn-mode-as-spoken",
      "spawn-mode-no-return",
      "spawn-fallback-floor",
      "spawn-default-as-spoken",
      "spawn-denied",
    ],
  });

  expect(Object.fromEntries(restored)).toEqual({
    "spawn-verbatim": { return_schema: schemaWithClosedRoot },
    "spawn-mode-as-spoken": { return_mode: "as_spoken" },
    "spawn-mode-no-return": { return_mode: "no_return" },
    "spawn-fallback-floor": { return_label: { trust: "suspicious" } },
  });

  const wrongCaller = await OpenAppaSpawnCorrelationModel.inlineSpawnReturns({
    organizationId,
    callerId: "user:other",
    sessionId,
    toolCallIds: ["spawn-verbatim", "spawn-fallback-floor"],
  });
  expect(wrongCaller.size).toBe(0);
});
