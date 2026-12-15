import config from "@/config";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DreamerSetupModel from "@/models/dreamer-setup";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  bearer,
  signedInDevice,
  sessionBody,
  sessionFile,
  sessionUploadApp,
  sha256,
} from "./session-upload.test-helpers";

describe("PUT /api/session-uploads/setup", () => {
  let app: FastifyInstanceWithZod;
  const dreamerWasOn = config.dreamer.enabled;
  beforeEach(async () => {
    app = await sessionUploadApp();
  });
  afterEach(async () => {
    config.dreamer.enabled = dreamerWasOn;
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

  test("gives the dreamer the setup, each file whole, with the checkout of each repo, where the dreamer is on", async ({
    makeUser,
    makeOrganization,
  }) => {
    config.dreamer.enabled = true;
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const { token } = await signedInDevice({ organizationId, userId });
    const transcript = sessionFile("s1.jsonl", "one\n");
    await app.inject({
      method: "PUT",
      url: "/api/session-uploads/sessions/claude-code/s1",
      headers: bearer(token),
      payload: sessionBody([transcript.entry]),
    });

    await put(token, [
      rule("x".repeat(25_000)),
      agents("Run the tests."),
      skill(),
    ]);

    const [held] = await DreamerSetupModel.findForUsers({
      organizationId,
      userIds: [userId],
    });
    expect(held.setup).toEqual({
      ruleFiles: [
        {
          label: "~/.claude/CLAUDE.md (personal, every repo)",
          text: "x".repeat(25_000),
        },
        {
          label: "demo: AGENTS.md (shared with the team)",
          text: "Run the tests.",
        },
      ],
      skills: [
        {
          name: "deploy",
          scope: { repo: "demo" },
          description: "Use when deploying.",
          path: "~/code/demo/.claude/skills/deploy/SKILL.md",
          text: "Steps.",
        },
      ],
      repoRoots: { demo: "~/code/demo" },
    });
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

function skill() {
  return {
    kind: "skill",
    path: "~/code/demo/.claude/skills/deploy/SKILL.md",
    label: "demo: deploy",
    name: "deploy",
    scope: { repo: "demo" },
    description: "Use when deploying.",
    sha256: sha256("Steps."),
    text: "Steps.",
  };
}

function withoutText<T extends { text: string }>(item: T): Omit<T, "text"> {
  const { text: _, ...rest } = item;
  return rest;
}
