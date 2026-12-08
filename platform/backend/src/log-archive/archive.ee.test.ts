import { randomBytes } from "node:crypto";
import { gunzipSync } from "node:zlib";
import {
  CLAUDE_METADATA_SESSION_SOURCE,
  isLogArchived,
} from "@archestra/shared";
import { S3Client } from "@aws-sdk/client-s3";
import { eq, sql } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import {
  _resetContentKeys,
  isContentEnvelope,
} from "@/content-encryption/index.ee";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import BlobProviderModel from "@/models/blob-provider";
import CostExportModel from "@/models/cost-export";
import InteractionModel from "@/models/interaction";
import InteractionDeltaManager from "@/models/interaction-delta-manager";
import LogArchiveModel from "@/models/log-archive.ee";
import McpToolCallModel from "@/models/mcp-tool-call";
import { blobProviderService } from "@/services/blob-provider";
import { logArchiveService } from "@/services/log-archive.ee";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { FakeS3Client } from "@/test/fake-s3-client";
import { type InsertInteraction, SelectInteractionSchema } from "@/types";
import { runLogArchive } from "./archive.ee";
import { loadArchivedInteractionContent } from "./hydrate.ee";
import { sizedGroups } from "./sized-groups.ee";

const DAY = 24 * 60 * 60 * 1000;
const OLD = () => new Date(Date.now() - 40 * DAY);
const RECENT = () => new Date(Date.now() - 2 * DAY);

const RESPONSE = {
  id: "msg_test",
  type: "message",
  role: "assistant",
  model: "claude-test",
  content: [{ type: "text", text: "the answer" }],
  stop_reason: "end_turn",
  usage: { input_tokens: 1, output_tokens: 1 },
};

describe("log archive", () => {
  let s3: FakeS3Client;
  const original = {
    afterDays: config.logArchive.afterDays,
    core: config.enterpriseFeatures.core,
    secret: config.contentEncryption.secret,
  };

  beforeEach(() => {
    // The network is the boundary: S3 calls land in an in-memory bucket.
    s3 = new FakeS3Client();
    vi.spyOn(S3Client.prototype, "send").mockImplementation(((
      command: unknown,
    ) => s3.send(command)) as never);
    config.logArchive.afterDays = 35;
    config.enterpriseFeatures.core = true;
    InteractionDeltaManager.reset();
  });

  afterEach(() => {
    config.logArchive.afterDays = original.afterDays;
    config.enterpriseFeatures.core = original.core;
    config.contentEncryption.secret = original.secret;
    _resetContentKeys();
  });

  describe("gates", () => {
    test("archives nothing without a blob provider, even with the age set", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
      expect(s3.keys()).toEqual([]);
    });

    test("archives nothing when the deployment sets no age, even with a provider", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      config.logArchive.afterDays = 0;

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
      expect(s3.keys()).toEqual([]);
    });

    test("archives nothing without the enterprise license", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      config.enterpriseFeatures.core = false;
      // Past the free tier's small-team allowance (test/setup.ts resets it).
      enterpriseTier.setUserCountForTesting(9999);

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
    });
  });

  describe("interactions", () => {
    test("moves an old row's content to the bucket and reads it back in full", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const old = await makeInteraction(agent.id, { createdAt: OLD() });
      const recent = await makeInteraction(agent.id, { createdAt: RECENT() });
      const before = await InteractionModel.findById(old.id);
      const providerId = await useArchive(org.id);

      await runLogArchive();

      const raw = await rawInteraction(old.id);
      expect(isLogArchived(raw.request)).toBe(true);
      expect(raw.processed_request).toBeNull();
      expect(raw.request).toMatchObject({
        __archive: { organizationId: org.id, blobProviderId: providerId },
      });
      // Metadata stays.
      expect(raw.model).toBe(before?.model);
      expect(isLogArchived((await rawInteraction(recent.id)).request)).toBe(
        false,
      );

      // Hive-style day folders, and a file that stands on its own.
      const [key] = s3.keys();
      expect(key).toMatch(
        new RegExp(
          `^log-archive/llm/date=\\d{4}-\\d{2}-\\d{2}/${old.id}\\.json\\.gz$`,
        ),
      );
      const object = JSON.parse(
        gunzipSync(s3.readBytes(key) ?? Buffer.alloc(0)).toString(),
      );
      expect(object.metadata).toEqual({
        organizationId: org.id,
        agentId: agent.id,
        userId: null,
        serviceAccountId: null,
        runId: null,
        sessionId: before?.sessionId ?? null,
        sessionSource: before?.sessionSource ?? null,
        source: before?.source ?? null,
        provider: before?.type,
        model: before?.model,
        durationMs: before?.durationMs ?? null,
        inputTokens: before?.inputTokens ?? null,
        outputTokens: before?.outputTokens ?? null,
        cacheReadTokens: before?.cacheReadTokens ?? null,
        cacheWriteTokens: before?.cacheWriteTokens ?? null,
        cost: before?.cost ?? null,
        failed: before?.failed ?? null,
        parentId: null,
      });

      const after = await InteractionModel.findById(old.id);
      expect(after?.request).toEqual(before?.request);
      expect(after?.response).toEqual(before?.response);

      const status = await logArchiveService.getStatus(org.id);
      expect(status).toMatchObject({
        blobProviderId: providerId,
        afterDays: 35,
        lastRunStatus: "success",
        lastRunError: null,
        archived: { interactions: 1, mcpToolCalls: 0 },
      });
    });

    test("a file names people and agents only by internal ID", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      // OpenAI's "user" field carries the caller's end user, e.g. an email.
      await db
        .update(schema.interactionsTable)
        .set({
          sessionId: "jane@example.com",
          sessionSource: "openai_user",
          externalAgentId: "janes-laptop",
        })
        .where(eq(schema.interactionsTable.id, row.id));
      await useArchive(org.id);

      await runLogArchive();

      const [key] = s3.keys();
      const object = JSON.parse(
        gunzipSync(s3.readBytes(key) ?? Buffer.alloc(0)).toString(),
      );
      expect(object.metadata).toMatchObject({
        agentId: agent.id,
        sessionId: null,
        sessionSource: "openai_user",
      });
      expect(object.metadata).not.toHaveProperty("externalAgentId");
      expect(JSON.stringify(object.metadata)).not.toMatch(/jane/);
    });

    test("a second run leaves archived rows alone", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      await runLogArchive();
      const first = await rawInteraction(row.id);

      // Rewind the cursor so the second run visits the row again.
      await db
        .update(schema.logArchiveTable)
        .set({ interactionsCursorCreatedAt: null, interactionsCursorId: null })
        .where(eq(schema.logArchiveTable.organizationId, org.id));
      await runLogArchive();

      expect(await rawInteraction(row.id)).toEqual(first);
      expect((await logArchiveService.getStatus(org.id)).archived).toEqual({
        interactions: 1,
        mcpToolCalls: 0,
      });
    });

    test("one run keeps taking batches until it has caught up", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const rows = [
        await makeInteraction(agent.id, { createdAt: OLD() }),
        await makeInteraction(agent.id, { createdAt: OLD() }),
        await makeInteraction(agent.id, { createdAt: OLD() }),
      ];
      await useArchive(org.id);

      await runLogArchive({ batchSize: 1 });

      for (const row of rows) {
        expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(
          true,
        );
      }
    });

    test("batches page in (created_at, id) order through rows that share a timestamp", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const other = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const otherAgent = await makeAgent({ organizationId: other.id });
      const tied = OLD();
      const earlier = new Date(tied.getTime() - 1000);
      const mine = [
        await makeInteraction(agent.id, { createdAt: earlier }),
        await makeInteraction(agent.id, { createdAt: tied }),
        await makeInteraction(agent.id, { createdAt: tied }),
        await makeInteraction(agent.id, { createdAt: tied }),
      ];
      await makeInteraction(otherAgent.id, { createdAt: tied });
      const expected = [
        mine[0].id,
        ...mine
          .slice(1)
          .map((row) => row.id)
          .sort(),
      ];

      const seen: string[] = [];
      let after: { createdAt: string; id: string } | null = null;
      for (;;) {
        const batch = await LogArchiveModel.interactionCandidates({
          organizationId: org.id,
          afterDays: 35,
          after,
          limit: 2,
        });
        if (batch.length === 0) break;
        seen.push(...batch.map((row) => row.id));
        after = batch[batch.length - 1];
      }

      expect(seen).toEqual(expected);
    });

    test("candidates carry their stored content size, and a large row is archived with the rest", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const small = await makeInteraction(agent.id, { createdAt: OLD() });
      const large = await makeInteraction(agent.id, { createdAt: OLD() });
      // Random text, so Postgres can't compress it away.
      const request = {
        ...(large.request as Record<string, unknown>),
        system: randomBytes(1024 * 1024).toString("base64"),
      };
      await db
        .update(schema.interactionsTable)
        .set({ request: request as never })
        .where(eq(schema.interactionsTable.id, large.id));

      const candidates = await LogArchiveModel.interactionCandidates({
        organizationId: org.id,
        afterDays: 35,
        after: null,
        limit: 10,
      });
      const bytes = new Map(candidates.map((row) => [row.id, row.bytes]));
      expect(bytes.get(large.id)).toBeGreaterThan(1024 * 1024);
      expect(bytes.get(small.id)).toBeLessThan(64 * 1024);

      await useArchive(org.id);
      await runLogArchive();

      for (const row of [small, large]) {
        expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(
          true,
        );
      }
      expect((await InteractionModel.findById(large.id))?.request).toEqual(
        request,
      );
    });

    test("a request body carrying the marker's fields is content, and is archived", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      // A client added the marker's fields to an otherwise valid request.
      const request = {
        ...(row.request as Record<string, unknown>),
        __redacted: "log_archive",
        __archive: { organizationId: org.id, blobProviderId: "x", key: "y" },
      };
      await db
        .update(schema.interactionsTable)
        .set({ request: request as never })
        .where(eq(schema.interactionsTable.id, row.id));
      await useArchive(org.id);

      await runLogArchive();

      expect(s3.keys()).toHaveLength(1);
      const read = await InteractionModel.findById(row.id);
      expect(read?.request).toEqual(request);
    });

    test("never touches another organization's rows", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const other = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const otherAgent = await makeAgent({ organizationId: other.id });
      const mine = await makeInteraction(agent.id, { createdAt: OLD() });
      const theirs = await makeInteraction(otherAgent.id, {
        createdAt: OLD(),
      });
      await useArchive(org.id);

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(mine.id)).request)).toBe(true);
      expect(isLogArchived((await rawInteraction(theirs.id)).request)).toBe(
        false,
      );
    });

    test("archives a delta chain leaf first and every row still reads in full", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one")];
      const msgs2 = [...msgs1, assistant("a1"), user("two")];
      const msgs3 = [...msgs2, assistant("a2"), user("three")];
      const sessionId = crypto.randomUUID();
      const inSession = (messages: unknown[], createdAt: Date) =>
        createInSession({
          profileId: agent.id,
          sessionId,
          messages,
          createdAt,
        });
      const r1 = await inSession(msgs1, OLD());
      const r2 = await inSession(msgs2, OLD());
      const r3 = await inSession(msgs3, OLD());
      expect(r3.parentId).toBe(r2.id);
      expect(r2.parentId).toBe(r1.id);
      await useArchive(org.id);

      await runLogArchive();

      for (const [row, messages] of [
        [r1, msgs1],
        [r2, msgs2],
        [r3, msgs3],
      ] as const) {
        const raw = await rawInteraction(row.id);
        expect(isLogArchived(raw.request)).toBe(true);
        expect(raw.thread_id).toBeNull();
        InteractionDeltaManager.reset();
        const read = await InteractionModel.findById(row.id);
        expect(
          (read?.request as { messages: unknown[] } | undefined)?.messages,
        ).toEqual(messages);
      }
      expect((await logArchiveService.getStatus(org.id)).archived).toEqual({
        interactions: 3,
        mcpToolCalls: 0,
      });
    });

    test("keeps a parent whose newer delta child is not due yet", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one")];
      const msgs2 = [...msgs1, assistant("a1"), user("two")];
      const sessionId = crypto.randomUUID();
      const inSession = (messages: unknown[], createdAt: Date) =>
        createInSession({
          profileId: agent.id,
          sessionId,
          messages,
          createdAt,
        });
      const r1 = await inSession(msgs1, OLD());
      const r2 = await inSession(msgs2, RECENT());
      expect(r2.parentId).toBe(r1.id);
      await useArchive(org.id);

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(r1.id)).request)).toBe(false);
      InteractionDeltaManager.reset();
      const read = await InteractionModel.findById(r2.id);
      expect(
        (read?.request as { messages: unknown[] } | undefined)?.messages,
      ).toEqual(msgs2);
      expect(s3.keys()).toEqual([]);
    });

    test("a held-back parent is archived once its child is, on a later run", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one")];
      const msgs2 = [...msgs1, assistant("a1"), user("two")];
      const sessionId = crypto.randomUUID();
      const r1 = await createInSession({
        profileId: agent.id,
        sessionId,
        messages: msgs1,
        createdAt: OLD(),
      });
      const r2 = await createInSession({
        profileId: agent.id,
        sessionId,
        messages: msgs2,
        createdAt: RECENT(),
      });
      await useArchive(org.id);
      // The first run passes the parent: its child still needs it.
      await runLogArchive();
      expect(isLogArchived((await rawInteraction(r1.id)).request)).toBe(false);

      // Time passes and the child becomes due, still after the cursor.
      await db
        .update(schema.interactionsTable)
        .set({ createdAt: new Date(Date.now() - 39 * DAY) })
        .where(eq(schema.interactionsTable.id, r2.id));
      await runLogArchive();

      for (const [row, messages] of [
        [r1, msgs1],
        [r2, msgs2],
      ] as const) {
        expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(
          true,
        );
        InteractionDeltaManager.reset();
        const read = await InteractionModel.findById(row.id);
        expect(
          (read?.request as { messages: unknown[] } | undefined)?.messages,
        ).toEqual(messages);
      }
    });

    test("never archives a child whose archived parent can't be read, so its own messages stay", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one"), assistant("a1"), user("two")];
      const msgs2 = [...msgs1, assistant("a2"), user("three")];
      const sessionId = crypto.randomUUID();
      await createInSession({
        profileId: agent.id,
        sessionId,
        messages: msgs1,
        createdAt: OLD(),
      });
      await useArchive(org.id);
      const encoded = await InteractionDeltaManager.encodeOnWrite({
        profileId: agent.id,
        sessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        type: "anthropic:messages",
        request: {
          model: "claude-test",
          max_tokens: 1024,
          messages: msgs2,
        } as unknown as InsertInteraction["request"],
        response: RESPONSE as unknown as InsertInteraction["response"],
      });
      await runLogArchive();
      const [r2] = await db
        .insert(schema.interactionsTable)
        .values({ ...encoded.values, createdAt: OLD() })
        .returning({ id: schema.interactionsTable.id });
      const stored = (await rawInteraction(r2.id)).request;
      InteractionDeltaManager.reset();

      // The bucket can't be read for a moment: the run fails and retries...
      const send = vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
        Object.assign(new Error("Access Denied"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
        }),
      );
      await runLogArchive();
      expect((await logArchiveService.getStatus(org.id)).lastRunStatus).toBe(
        "failed",
      );
      expect((await rawInteraction(r2.id)).request).toEqual(stored);
      // ...and opening the log reports the provider's error.
      await expect(InteractionModel.findById(r2.id)).rejects.toMatchObject({
        statusCode: 502,
      });

      // The parent's file is gone for good: the child keeps what it holds.
      s3 = new FakeS3Client();
      send.mockImplementation(((command: unknown) =>
        s3.send(command)) as never);
      InteractionDeltaManager.reset();
      await runLogArchive();
      expect((await rawInteraction(r2.id)).request).toEqual(stored);
    });

    test("a child of an archived parent whose file is gone reads as unavailable, not shortened", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one"), assistant("a1"), user("two")];
      const msgs2 = [...msgs1, assistant("a2"), user("three")];
      const sessionId = crypto.randomUUID();
      await createInSession({
        profileId: agent.id,
        sessionId,
        messages: msgs1,
        createdAt: OLD(),
      });
      await useArchive(org.id);
      const encoded = await InteractionDeltaManager.encodeOnWrite({
        profileId: agent.id,
        sessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        type: "anthropic:messages",
        request: {
          model: "claude-test",
          max_tokens: 1024,
          messages: msgs2,
        } as unknown as InsertInteraction["request"],
        response: RESPONSE as unknown as InsertInteraction["response"],
      });
      await runLogArchive();
      const [r2] = await db
        .insert(schema.interactionsTable)
        .values(encoded.values)
        .returning({ id: schema.interactionsTable.id });
      s3 = new FakeS3Client(); // a lifecycle rule emptied the bucket

      InteractionDeltaManager.reset();
      const read = await InteractionModel.findById(r2.id);
      expect(read?.request).toMatchObject({ unavailable: "object_missing" });
    });

    test("a child written against a parent the archive cleared meanwhile still reads in full", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const msgs1 = [user("one"), assistant("a1"), user("two")];
      const msgs2 = [...msgs1, assistant("a2"), user("three")];
      const sessionId = crypto.randomUUID();
      const r1 = await createInSession({
        profileId: agent.id,
        sessionId,
        messages: msgs1,
        createdAt: OLD(),
      });
      await useArchive(org.id);
      // A resumed session picks the old tip as its parent and encodes only
      // what is new since it...
      const encoded = await InteractionDeltaManager.encodeOnWrite({
        profileId: agent.id,
        sessionId,
        sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
        type: "anthropic:messages",
        request: {
          model: "claude-test",
          max_tokens: 1024,
          messages: msgs2,
        } as unknown as InsertInteraction["request"],
        response: RESPONSE as unknown as InsertInteraction["response"],
      });
      expect(encoded.values.parentId).toBe(r1.id);
      // ...while the archive clears that tip, which has no child yet...
      await runLogArchive();
      expect(isLogArchived((await rawInteraction(r1.id)).request)).toBe(true);
      // ...and the child lands after.
      const [r2] = await db
        .insert(schema.interactionsTable)
        .values(encoded.values)
        .returning({ id: schema.interactionsTable.id });

      InteractionDeltaManager.reset();
      const read = await InteractionModel.findById(r2.id);
      expect(
        (read?.request as { messages: unknown[] } | undefined)?.messages,
      ).toEqual(msgs2);
    });

    test("fills a missing session preview before archiving, instead of passing the row", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await createInSession({
        profileId: agent.id,
        sessionId: crypto.randomUUID(),
        messages: [user("what the session list shows")],
        createdAt: OLD(),
      });
      // As if the preview backfill had not reached it yet.
      await db
        .update(schema.interactionsTable)
        .set({ sessionPreview: null })
        .where(eq(schema.interactionsTable.id, row.id));
      await useArchive(org.id);

      await runLogArchive();

      const { rows } = await db.execute<{ session_preview: unknown }>(
        sql`SELECT session_preview FROM interactions WHERE id = ${row.id}::uuid`,
      );
      expect(JSON.stringify(rows[0].session_preview)).toContain(
        "what the session list shows",
      );
      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(true);
    });

    test("does not clear a row that changed after it was read", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      const blobProviderId = await useArchive(org.id);
      const read = await LogArchiveModel.findInteraction({
        organizationId: org.id,
        id: row.id,
        afterDays: 35,
      });
      if (!read) throw new Error("row not found");
      // A concurrent write (e.g. a cost backfill) bumps the row version.
      await db
        .update(schema.interactionsTable)
        .set({ cost: "1.23" })
        .where(eq(schema.interactionsTable.id, row.id));

      const cleared = await LogArchiveModel.clearInteraction({
        id: row.id,
        xmin: read.xmin,
        request: { __redacted: "log_archive" },
        response: { __redacted: "log_archive" },
        writtenTo: { organizationId: org.id, blobProviderId },
      });

      expect(cleared).toBe(false);
      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
    });

    test("does not clear a row once the archive moved to another provider", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      const first = await useArchive(org.id);
      const read = await LogArchiveModel.findInteraction({
        organizationId: org.id,
        id: row.id,
        afterDays: 35,
      });
      if (!read) throw new Error("row not found");
      // A provider delete moved the archive while this run was writing.
      await logArchiveService.update({
        organizationId: org.id,
        blobProviderId: await makeProvider(org.id),
      });

      const cleared = await LogArchiveModel.clearInteraction({
        id: row.id,
        xmin: read.xmin,
        request: { __redacted: "log_archive" },
        response: { __redacted: "log_archive" },
        writtenTo: { organizationId: org.id, blobProviderId: first },
      });

      expect(cleared).toBe(false);
      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
    });

    test("encrypts the archived object when content encryption is on", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      config.contentEncryption.secret = "a".repeat(64);
      _resetContentKeys();
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      const before = await InteractionModel.findById(row.id);
      await useArchive(org.id);

      await runLogArchive();

      const [key] = s3.keys();
      const object = JSON.parse(
        gunzipSync(s3.readBytes(key) ?? Buffer.alloc(0)).toString(),
      );
      expect(isContentEnvelope(object.request)).toBe(true);
      expect(JSON.stringify(object)).not.toContain("/etc/passwd");
      const after = await InteractionModel.findById(row.id);
      expect(after?.request).toEqual(before?.request);
    });

    test("archives uncompressed `v1:` envelopes for BigQuery while the database holds compressed ones", async ({
      makeOrganization,
      makeAgent,
    }) => {
      config.contentEncryption.secret = "a".repeat(64);
      _resetContentKeys();
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const request = {
        model: "claude-test",
        max_tokens: 10,
        messages: [{ role: "user", content: "a long question ".repeat(500) }],
      };
      // Through the model, the write path that compresses.
      const row = await InteractionModel.create({
        profileId: agent.id,
        type: "anthropic:messages",
        request: request as unknown as InsertInteraction["request"],
        response: RESPONSE as unknown as InsertInteraction["response"],
        createdAt: OLD(),
      });
      const call = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: { id: "call-1", name: "github__get", arguments: {} },
        toolResult: {
          content: [{ type: "text", text: "a long result ".repeat(500) }],
        },
      });
      await ageMcpToolCall(call.id);
      const envelopeOf = (value: unknown) =>
        isContentEnvelope(value) ? value.__encrypted.slice(0, 3) : null;
      expect(envelopeOf((await rawInteraction(row.id)).request)).toBe("v2:");
      expect(envelopeOf((await rawMcpToolCall(call.id)).tool_result)).toBe(
        "v2:",
      );
      await useArchive(org.id);

      await runLogArchive();

      const objects = s3
        .keys()
        .map((key) =>
          JSON.parse(
            gunzipSync(s3.readBytes(key) ?? Buffer.alloc(0)).toString(),
          ),
        );
      const interaction = objects.find(
        (object) => object.kind === "interaction",
      );
      const toolCall = objects.find(
        (object) => object.kind === "mcp_tool_call",
      );
      expect(envelopeOf(interaction.request)).toBe("v1:");
      expect(envelopeOf(interaction.response)).toBe("v1:");
      expect(envelopeOf(toolCall.toolCall)).toBe("v1:");
      expect(envelopeOf(toolCall.toolResult)).toBe("v1:");
      expect((await InteractionModel.findById(row.id))?.request).toEqual(
        request,
      );
      expect(
        JSON.stringify((await McpToolCallModel.findById(call.id))?.toolResult),
      ).toContain("a long result");
    });

    test("a provider that rejects writes fails the run and changes no row", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
        Object.assign(new Error("Access Denied"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
        }),
      );

      await runLogArchive();

      expect(isLogArchived((await rawInteraction(row.id)).request)).toBe(false);
      const status = await logArchiveService.getStatus(org.id);
      expect(status.lastRunStatus).toBe("failed");
      expect(status.lastRunError).toContain("s3:PutObject");
      const settings = await LogArchiveModel.findByOrganization(org.id);
      expect(settings?.interactionsCursorId).toBeNull();
    });
  });

  describe("groups archived at once", () => {
    const rows = (...bytes: number[]) =>
      bytes.map((size, index) => ({ id: String(index), bytes: size }));
    const ids = (groups: { id: string }[][]) =>
      groups.map((group) => group.map((row) => row.id));

    test("hold up to the row limit while the rows are small", () => {
      expect(
        ids(sizedGroups(rows(1, 1, 1, 1, 1), { rows: 2, bytes: 100 })),
      ).toEqual([["0", "1"], ["2", "3"], ["4"]]);
    });

    test("close before the byte budget would be passed", () => {
      expect(
        ids(sizedGroups(rows(40, 40, 40, 10), { rows: 8, bytes: 100 })),
      ).toEqual([
        ["0", "1"],
        ["2", "3"],
      ]);
    });

    test("a row bigger than the budget goes alone, in order", () => {
      expect(
        ids(sizedGroups(rows(1, 500, 1, 1), { rows: 8, bytes: 100 })),
      ).toEqual([["0"], ["1"], ["2", "3"]]);
    });

    test("no rows, no groups", () => {
      expect(sizedGroups([])).toEqual([]);
    });
  });

  describe("reading archived content", () => {
    test("is a 502 with the provider's explanation when the bucket can't be read", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      await runLogArchive();
      vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
        Object.assign(new Error("Access Denied"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
        }),
      );

      await expect(InteractionModel.findById(row.id)).rejects.toMatchObject({
        statusCode: 502,
        message: expect.stringContaining("s3:GetObject"),
      });
    });

    test("once a lifecycle rule removed the file, reads the row with its content flagged unavailable", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      await runLogArchive();
      s3 = new FakeS3Client(); // a lifecycle rule emptied the bucket

      const read = await InteractionModel.findById(row.id);
      expect(read?.model).toBe(row.model);
      for (const content of [read?.request, read?.response]) {
        expect(content).toMatchObject({ unavailable: "object_missing" });
      }
    });

    test("once the provider holding it is deleted, reads the row with its content flagged unavailable", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      const first = await useArchive(org.id);
      await runLogArchive();
      const second = await makeProvider(org.id);
      await blobProviderService.delete({
        id: first,
        organizationId: org.id,
        moveTo: second,
      });

      // Gone for good, so not an error: the rest of the log still shows.
      const read = await InteractionModel.findById(row.id);
      expect(read?.model).toBe(row.model);
      // As the detail endpoint serializes it, so no arm strips the flag.
      const served = SelectInteractionSchema.parse(read);
      for (const content of [served.request, served.response]) {
        expect(isLogArchived(content)).toBe(true);
        expect(content).toMatchObject({ unavailable: "provider_deleted" });
      }
      // Never stored: the row itself still holds the plain marker.
      expect(
        (await rawInteraction(row.id)).request as Record<string, unknown>,
      ).not.toHaveProperty("unavailable");
    });
  });

  describe("reading archived content on a list", () => {
    test("a bucket that can't be read marks the row instead of failing the list", async ({
      makeOrganization,
      makeAgent,
      makeInteraction,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const row = await makeInteraction(agent.id, { createdAt: OLD() });
      await useArchive(org.id);
      await runLogArchive();
      vi.spyOn(S3Client.prototype, "send").mockRejectedValue(
        Object.assign(new Error("Access Denied"), {
          name: "AccessDenied",
          $metadata: { httpStatusCode: 403 },
        }),
      );
      const raw = await rawInteraction(row.id);
      const listed = {
        id: row.id,
        request: raw.request,
        processedRequest: raw.processed_request,
      };

      await loadArchivedInteractionContent([listed], { readErrors: "flag" });

      expect(listed.request).toMatchObject({ unavailable: "read_failed" });
      await expect(
        loadArchivedInteractionContent([{ ...listed, request: raw.request }], {
          readErrors: "throw",
        }),
      ).rejects.toMatchObject({ statusCode: 502 });
    });
  });

  describe("mcp tool calls", () => {
    test("a marker a caller wrote into tool arguments of its own organization hides nothing", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const provider = await useArchive(org.id);
      const agent = await makeAgent({ organizationId: org.id });
      const forged = {
        __redacted: "log_archive",
        __archive: {
          organizationId: org.id,
          blobProviderId: provider,
          key: "log-archive/mcp/date=2026-01-01/missing.json.gz",
        },
      };
      const call = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: { id: "call-1", name: "github__get", arguments: forged },
        toolResult: { content: [{ type: "text", text: "what it returned" }] },
      });
      const send = vi.spyOn(S3Client.prototype, "send");
      send.mockClear();

      const read = await McpToolCallModel.findById(call.id);

      // Shown as the caller sent them, the result untouched; no bucket read.
      expect(read?.toolCall).toMatchObject({ arguments: forged });
      expect(JSON.stringify(read?.toolResult)).toContain("what it returned");
      expect(send).not.toHaveBeenCalled();
    });

    test("a marker a caller wrote into tool arguments does not keep the result from being archived", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const call = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: {
          id: "call-1",
          name: "github__get",
          arguments: {
            __redacted: "log_archive",
            __archive: {
              organizationId: org.id,
              blobProviderId: "x",
              key: "y",
            },
          },
        },
        toolResult: { content: [{ type: "text", text: "secret result" }] },
      });
      await ageMcpToolCall(call.id);
      await useArchive(org.id);

      await runLogArchive();

      const raw = await rawMcpToolCall(call.id);
      expect(isLogArchived(raw.tool_result)).toBe(true);
      expect(JSON.stringify(raw)).not.toContain("secret result");
      const read = await McpToolCallModel.findById(call.id);
      expect(JSON.stringify(read?.toolResult)).toContain("secret result");
    });

    test("a marker a caller wrote into tool arguments never reaches another organization's provider", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const victim = await makeOrganization();
      const victimProvider = await useArchive(victim.id);
      const attacker = await makeOrganization();
      const agent = await makeAgent({ organizationId: attacker.id });
      // Arguments are whatever the MCP client sent.
      const forged = {
        __redacted: "log_archive",
        __archive: {
          organizationId: victim.id,
          blobProviderId: victimProvider,
          key: "log-archive/llm/date=2026-01-01/secret.json.gz",
        },
      };
      const call = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: { id: "call-1", name: "github__get", arguments: forged },
        toolResult: { content: [{ type: "text", text: "ok" }] },
      });
      const send = vi.spyOn(S3Client.prototype, "send");
      send.mockClear();

      const read = await McpToolCallModel.findById(call.id);

      expect(read?.toolCall).toMatchObject({ arguments: forged });
      expect(send).not.toHaveBeenCalled();
    });

    test("moves arguments and result, keeping the tool name and outcome", async ({
      makeOrganization,
      makeAgent,
    }) => {
      const org = await makeOrganization();
      const agent = await makeAgent({ organizationId: org.id });
      const call = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: {
          id: "call-1",
          name: "github__create_issue",
          arguments: { title: "secret title" },
        },
        toolResult: {
          isError: true,
          content: [{ type: "text", text: "secret failure" }],
        },
      });
      const builtIn = await McpToolCallModel.create({
        agentId: agent.id,
        mcpServerName: "archestra",
        method: "tools/call",
        toolCall: { id: "call-2", name: "archestra__whoami", arguments: {} },
        toolResult: { content: [{ type: "text", text: "you" }] },
      });
      await ageMcpToolCall(call.id);
      await ageMcpToolCall(builtIn.id);
      const before = await McpToolCallModel.findById(call.id);
      await useArchive(org.id);

      await runLogArchive();

      const raw = await rawMcpToolCall(call.id);
      expect(raw.tool_name).toBe("github__create_issue");
      expect(raw.is_error).toBe(true);
      expect(raw.tool_call).toMatchObject({
        id: "call-1",
        name: "github__create_issue",
      });
      expect(isLogArchived(raw.tool_call.arguments)).toBe(true);
      expect(isLogArchived(raw.tool_result)).toBe(true);
      expect(raw.tool_result).toMatchObject({ isError: true });
      expect(JSON.stringify(raw)).not.toContain("secret");
      expect(s3.keys()).toEqual([
        expect.stringMatching(
          /^log-archive\/mcp\/date=\d{4}-\d{2}-\d{2}\/.*\.json\.gz$/,
        ),
      ]);
      const object = JSON.parse(
        gunzipSync(s3.readBytes(s3.keys()[0]) ?? Buffer.alloc(0)).toString(),
      );
      expect(object.metadata).toMatchObject({
        organizationId: org.id,
        agentId: agent.id,
        mcpServerName: "github",
        method: "tools/call",
        toolName: "github__create_issue",
        isError: true,
      });

      const after = await McpToolCallModel.findById(call.id);
      expect(after?.toolCall).toEqual(before?.toolCall);
      expect(after?.toolResult).toEqual(before?.toolResult);

      const builtInRaw = await rawMcpToolCall(builtIn.id);
      expect(isLogArchived(builtInRaw.tool_result)).toBe(false);
    });
  });

  describe("settings and blob provider deletion", () => {
    test("rejects a provider from another organization", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const other = await makeOrganization();
      const foreign = await makeProvider(other.id);

      await expect(
        logArchiveService.update({
          organizationId: org.id,
          blobProviderId: foreign,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    test("deleting the archive's provider needs a provider to move to", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const used = await useArchive(org.id);

      await expect(
        blobProviderService.delete({ id: used, organizationId: org.id }),
      ).rejects.toMatchObject({ statusCode: 409 });
      await expect(
        blobProviderService.delete({
          id: used,
          organizationId: org.id,
          moveTo: used,
        }),
      ).rejects.toMatchObject({ statusCode: 400 });
    });

    test("moving on delete repoints the archive and the cost exports", async ({
      makeOrganization,
    }) => {
      const org = await makeOrganization();
      const used = await useArchive(org.id);
      const target = await makeProvider(org.id);
      await CostExportModel.create({
        organizationId: org.id,
        blobProviderId: used,
        name: "finops",
        enabled: true,
        format: "focus_csv",
        schedule: "hourly",
        pathPrefix: "archestra/costs",
        exportedThrough: new Date(),
      });
      const listed = await blobProviderService.list(org.id);
      expect(listed.find((p) => p.id === used)?.usedBy).toMatchObject({
        costExports: ["finops"],
        logArchive: true,
      });

      await blobProviderService.delete({
        id: used,
        organizationId: org.id,
        moveTo: target,
      });

      expect(
        (await LogArchiveModel.findByOrganization(org.id))?.blobProviderId,
      ).toBe(target);
      expect(await CostExportModel.countByBlobProvider(target)).toBe(1);
      expect(
        await BlobProviderModel.findById({ id: used, organizationId: org.id }),
      ).toBeNull();
    });
  });
});

// === helpers ===

function user(text: string) {
  return { role: "user", content: text };
}
function assistant(text: string) {
  return { role: "assistant", content: text };
}

function createInSession(params: {
  profileId: string;
  sessionId: string;
  messages: unknown[];
  createdAt: Date;
}) {
  const { profileId, sessionId, messages, createdAt } = params;
  return InteractionModel.create({
    profileId,
    sessionId,
    sessionSource: CLAUDE_METADATA_SESSION_SOURCE,
    type: "anthropic:messages",
    request: {
      model: "claude-test",
      max_tokens: 1024,
      messages,
    } as unknown as InsertInteraction["request"],
    response: RESPONSE as unknown as InsertInteraction["response"],
    createdAt,
  });
}

async function makeProvider(organizationId: string): Promise<string> {
  const row = await BlobProviderModel.create({
    organizationId,
    name: `bucket-${crypto.randomUUID()}`,
    config: {
      type: "s3",
      bucket: "archive",
      region: "us-east-1",
      keyPrefix: "",
      endpoint: null,
      forcePathStyle: false,
      authMethod: "default_chain",
      roleArn: null,
      externalId: null,
    },
    secretId: null,
  });
  return row.id;
}

/** Give the organization a provider and pick it for the archive. */
async function useArchive(organizationId: string): Promise<string> {
  const id = await makeProvider(organizationId);
  await logArchiveService.update({ organizationId, blobProviderId: id });
  return id;
}

async function rawInteraction(id: string) {
  const { rows } = await db.execute<{
    request: unknown;
    processed_request: unknown;
    response: unknown;
    thread_id: string | null;
    model: string | null;
  }>(
    sql`SELECT request, processed_request, response, thread_id, model FROM interactions WHERE id = ${id}::uuid`,
  );
  return rows[0];
}

async function rawMcpToolCall(id: string) {
  const { rows } = await db.execute<{
    tool_call: { arguments?: unknown } & Record<string, unknown>;
    tool_result: unknown;
    tool_name: string | null;
    is_error: boolean | null;
  }>(
    sql`SELECT tool_call, tool_result, tool_name, is_error FROM mcp_tool_calls WHERE id = ${id}::uuid`,
  );
  return rows[0];
}

async function ageMcpToolCall(id: string) {
  await db
    .update(schema.mcpToolCallsTable)
    .set({ createdAt: OLD() })
    .where(eq(schema.mcpToolCallsTable.id, id));
}
