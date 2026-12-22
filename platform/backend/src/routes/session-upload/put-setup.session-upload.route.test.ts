import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  signedInDevice,
  sessionUploadApp,
  sha256,
} from "./session-upload.test-helpers";

describe("PUT /api/session-uploads/setup", () => {
  let app: FastifyInstanceWithZod;
  beforeEach(async () => {
    app = await sessionUploadApp();
  });
  afterEach(async () => {
    await app.close();
  });

  test("replaces the set; a file sent without its text keeps the text the deployment has", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { token } = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const first = await put(token, [
      rule("Answer briefly."),
      agents("Run the tests."),
    ]);
    expect(first.json()).toEqual({ missing: [] });

    // CLAUDE.md is the same, AGENTS.md was deleted on the computer.
    const second = await put(token, [withoutText(rule("Answer briefly."))]);
    expect(second.json()).toEqual({ missing: [] });

    const items = await db
      .select({
        path: schema.agentSetupItemsTable.path,
        text: schema.agentSetupItemsTable.text,
      })
      .from(schema.agentSetupItemsTable);
    expect(items).toEqual([
      { path: "~/.claude/CLAUDE.md", text: "Answer briefly." },
    ]);
  });

  test("keeps the device time an upload reads with each text, and none when an upload carries none", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { token } = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const deviceMtime = async () =>
      (
        await db
          .select({ deviceMtime: schema.agentSetupItemsTable.deviceMtime })
          .from(schema.agentSetupItemsTable)
      ).map((item) => item.deviceMtime?.toISOString() ?? null);

    await put(token, [
      { ...rule("Answer briefly."), mtime: "2026-01-03T08:00:00Z" },
    ]);
    expect(await deviceMtime()).toEqual(["2026-01-03T08:00:00.000Z"]);

    // The same text, touched later.
    await put(token, [
      {
        ...withoutText(rule("Answer briefly.")),
        mtime: "2026-01-05T09:00:00Z",
      },
    ]);
    expect(await deviceMtime()).toEqual(["2026-01-05T09:00:00.000Z"]);

    // A program that sends no time leaves the text with none.
    await put(token, [rule("Answer at length.")]);
    expect(await deviceMtime()).toEqual([null]);
  });

  test("names a file sent without text that the deployment lacks, and then changes nothing", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { token } = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    await put(token, [rule("Answer briefly.")]);

    const response = await put(token, [withoutText(rule("Answer at length."))]);

    expect(response.json()).toEqual({ missing: ["~/.claude/CLAUDE.md"] });
    const [item] = await db.select().from(schema.agentSetupItemsTable);
    expect(item.text).toBe("Answer briefly.");
  });

  test("refuses a text that is not its hash", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const { token } = await signedInDevice({
      organizationId,
      userId: (await makeUser()).id,
    });
    const response = await put(token, [
      { ...rule("Answer briefly."), text: "Something else." },
    ]);
    expect(response.statusCode, response.body).toBe(422);
  });

  function put(token: string, items: unknown[]) {
    return app.inject({
      method: "PUT",
      url: "/api/session-uploads/setup",
      headers: bearer(token),
      payload: { items },
    });
  }
});

function rule(text: string) {
  return {
    kind: "rule",
    path: "~/.claude/CLAUDE.md",
    label: "~/.claude/CLAUDE.md (personal, every repo)",
    scope: "personal",
    sha256: sha256(text),
    text,
  };
}

function agents(text: string) {
  return {
    kind: "rule",
    path: "~/code/demo/AGENTS.md",
    label: "demo: AGENTS.md (shared with the team)",
    scope: { repo: "demo" },
    sha256: sha256(text),
    text,
  };
}

function withoutText<T extends { text: string }>(item: T): Omit<T, "text"> {
  const { text: _, ...rest } = item;
  return rest;
}
