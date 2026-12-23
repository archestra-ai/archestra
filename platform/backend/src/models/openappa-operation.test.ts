import { randomBytes, randomUUID } from "node:crypto";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import OpenAppaOperationModel from "./openappa-operation";

function canonicalOfferId(): string {
  return randomBytes(32).toString("hex");
}

describe("OpenAppaOperationModel.activityByDay", () => {
  test("matches rendered 16-hex offer ids on decisions to canonical 64-hex consult offer ids", async ({
    makeOrganization,
  }) => {
    const { id: organizationId } = await makeOrganization();
    const now = new Date();
    const approvedOffer = canonicalOfferId();
    const cleanedOffer = canonicalOfferId();
    const bothApprovedOffer = canonicalOfferId();
    const bothCleanedOffer = canonicalOfferId();
    const deniedOffer = canonicalOfferId();

    await db.insert(schema.openappaOperationsTable).values([
      {
        organizationId,
        sessionId: "sess-1",
        operationId: "call:approved",
        root: "root-1",
        status: "complete",
        input: { event: "tool_call", tool: "shell" },
        decision: {
          decision: "deny_call",
          offers: [{ offer_id: approvedOffer.slice(0, 16) }],
        },
        createdAt: now,
      },
      {
        organizationId,
        sessionId: "sess-1",
        operationId: "call:cleaned",
        root: "root-1",
        status: "complete",
        input: { event: "tool_call", tool: "fetch" },
        decision: {
          decision: "deny_call",
          offers: [{ offer_id: cleanedOffer.slice(0, 16) }],
        },
        createdAt: now,
      },
      {
        organizationId,
        sessionId: "sess-1",
        operationId: "call:both",
        root: "root-1",
        status: "complete",
        input: { event: "tool_call", tool: "mail" },
        decision: {
          decision: "deny_call",
          offers: [
            { offer_id: bothApprovedOffer.slice(0, 16) },
            { offer_id: bothCleanedOffer.slice(0, 16) },
          ],
        },
        createdAt: now,
      },
      {
        organizationId,
        sessionId: "sess-1",
        operationId: "call:denied",
        root: "root-1",
        status: "complete",
        input: { event: "tool_call", tool: "delete" },
        decision: {
          decision: "deny_call",
          offers: [{ offer_id: deniedOffer.slice(0, 16) }],
        },
        createdAt: now,
      },
      {
        organizationId,
        sessionId: "sess-1",
        operationId: "call:empty-offer",
        root: "root-1",
        status: "complete",
        input: { event: "tool_call", tool: "noop" },
        decision: {
          decision: "deny_call",
          offers: [{ offer_id: "" }],
        },
        createdAt: now,
      },
    ]);

    await db.insert(schema.openappaExternalConsultsTable).values([
      {
        id: randomUUID(),
        organizationId,
        createdAt: now,
        startedAt: now,
        durationMs: 10,
        role: "authority",
        externalName: "review",
        backend: "url",
        request: {},
        outcome: "answered",
        answer: { ruling: "approve" },
        root: "root-1",
        trajectory: "root-1",
        offerId: approvedOffer,
      },
      {
        id: randomUUID(),
        organizationId,
        createdAt: now,
        startedAt: now,
        durationMs: 10,
        role: "sanitizer",
        externalName: "redact",
        backend: "url",
        request: {},
        outcome: "answered",
        answer: {},
        root: "root-1",
        trajectory: "root-1",
        offerId: cleanedOffer,
      },
      {
        id: randomUUID(),
        organizationId,
        createdAt: now,
        startedAt: now,
        durationMs: 10,
        role: "authority",
        externalName: "review",
        backend: "url",
        request: {},
        outcome: "answered",
        answer: { ruling: "approve" },
        root: "root-1",
        trajectory: "root-1",
        offerId: bothApprovedOffer,
      },
      {
        id: randomUUID(),
        organizationId,
        createdAt: now,
        startedAt: now,
        durationMs: 10,
        role: "sanitizer",
        externalName: "redact",
        backend: "url",
        request: {},
        outcome: "answered",
        answer: {},
        root: "root-1",
        trajectory: "root-1",
        offerId: bothCleanedOffer,
      },
      {
        id: randomUUID(),
        organizationId,
        createdAt: now,
        startedAt: now,
        durationMs: 10,
        role: "authority",
        externalName: "review",
        backend: "url",
        request: {},
        outcome: "answered",
        answer: { ruling: "deny" },
        root: "root-1",
        trajectory: "root-1",
        offerId: deniedOffer,
      },
    ]);

    const days = await OpenAppaOperationModel.activityByDay({
      organizationId,
      timeZone: "UTC",
      days: 1,
    });

    expect(days).toHaveLength(1);
    expect(days[0]).toMatchObject({
      approved: 2,
      cleaned: 1,
      blocked: 2,
    });
  });

  test("counts a call by the answer to an offer that opened after a script ruled", async ({
    makeOrganization,
  }) => {
    const { id: organizationId } = await makeOrganization();
    const now = new Date();
    const operation = { organizationId, root: "root-1", createdAt: now };
    const consult = {
      organizationId,
      createdAt: now,
      startedAt: now,
      durationMs: 10,
      role: "authority" as const,
      externalName: "review",
      backend: "url" as const,
      request: {},
      outcome: "answered" as const,
      root: "root-1",
      trajectory: "root-1",
    };
    // In each session a script refuses the call, then a person rules on it.
    for (const [sessionId, ruling] of [
      ["sess-approved", "approve"],
      ["sess-denied", "deny"],
    ]) {
      const script = canonicalOfferId();
      const person = canonicalOfferId();
      await db.insert(schema.openappaOperationsTable).values([
        {
          ...operation,
          sessionId,
          operationId: "call:refund",
          status: "complete",
          input: { event: "tool_call", tool: "refund" },
          decision: {
            decision: "deny_call",
            offers: [{ offer_id: script.slice(0, 16) }],
          },
        },
        {
          ...operation,
          sessionId,
          operationId: "result:check",
          status: "complete",
          input: { event: "remedy" },
          decision: {
            decision: "rule_result",
            offers: [{ offer_id: person.slice(0, 16) }],
            blocked_call: { tool: "refund", operation: "call:refund" },
          },
        },
      ]);
      await db.insert(schema.openappaExternalConsultsTable).values([
        {
          ...consult,
          id: randomUUID(),
          answer: { ruling: "deny" },
          offerId: script,
        },
        { ...consult, id: randomUUID(), answer: { ruling }, offerId: person },
      ]);
    }

    const days = await OpenAppaOperationModel.activityByDay({
      organizationId,
      timeZone: "UTC",
      days: 1,
    });

    expect(days).toMatchObject([{ approved: 1, cleaned: 0, blocked: 1 }]);
  });
});
