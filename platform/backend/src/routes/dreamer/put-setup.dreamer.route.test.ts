import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("PUT /api/dreamer/setup", () => {
  const ctx = useDreamerTestApp();

  const put = (user: { id: string }, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/setup",
      headers: ctx.as(user),
      payload,
    });

  test("a second setup replaces the caller's first, and no one else's", async () => {
    const first = await put(ctx.alice, {
      ruleFiles: [
        { label: "~/.claude/CLAUDE.md (personal, every repo)", text: "old" },
      ],
      skills: [],
    });
    expect(first.statusCode, first.body).toBe(200);
    await put(ctx.bob, {
      ruleFiles: [],
      skills: [
        {
          name: "release",
          scope: { repo: "demo" },
          description: "Release the app",
          path: "~/code/demo/.claude/skills/release/SKILL.md",
          text: "# Release",
        },
      ],
      repoRoots: { demo: "~/code/demo" },
    });

    const second = await put(ctx.alice, {
      ruleFiles: [],
      skills: [
        {
          name: "notes",
          scope: "personal",
          description: "",
          path: "~/.claude/skills/notes/SKILL.md",
          text: "# Notes",
        },
      ],
      repoRoots: { demo: "/work/demo" },
    });

    expect(second.statusCode, second.body).toBe(200);
    const rows = await db.select().from(schema.dreamerSetupsTable);
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.userId === ctx.alice.id)?.setup).toEqual({
      ruleFiles: [],
      skills: [
        {
          name: "notes",
          scope: "personal",
          description: "",
          path: "~/.claude/skills/notes/SKILL.md",
          text: "# Notes",
        },
      ],
      repoRoots: { demo: "/work/demo" },
    });
    expect(rows.find((row) => row.userId === ctx.bob.id)?.setup).toEqual(
      expect.objectContaining({ repoRoots: { demo: "~/code/demo" } }),
    );
  });

  test("refuses a skill scope the core does not know", async () => {
    const response = await put(ctx.alice, {
      ruleFiles: [],
      skills: [
        {
          name: "notes",
          scope: "everyone",
          description: "",
          path: "",
          text: "",
        },
      ],
    });

    expect(response.statusCode).toBe(400);
  });
});
