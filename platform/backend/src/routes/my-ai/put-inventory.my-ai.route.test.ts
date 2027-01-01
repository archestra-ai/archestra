import { SkillModel, SkillVersionModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import {
  bearer,
  signedInDevice,
} from "../session-upload/session-upload.test-helpers";
import routes from "./my-ai.routes";

describe("PUT /api/my-ai/inventory", () => {
  const ctx = useRouteTestApp(routes);
  let token: string;

  beforeEach(async ({ makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId);
    ({ token } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: ctx.user.id,
    }));
  });

  const put = (body: Record<string, unknown>, key = token) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/my-ai/inventory",
      headers: bearer(key),
      payload: body,
    });
  const read = async () =>
    (await ctx.app.inject({ method: "GET", url: "/api/my-ai" })).json();

  test("adds the person's own skill to Skills with its files, and lists a plugin's skill without adding it", async () => {
    const response = await put(
      inventory({
        skills: [
          userSkill("investigate", "Find the root cause."),
          {
            harness: "codex",
            source: "plugin",
            sourceRef: "superpowers",
            name: "brainstorm",
            description: "Think in options",
            digest: "b".repeat(64),
          },
        ],
      }),
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({ skills: 2, skillsUploaded: 1 });
    const [skill] = await SkillModel.findAllByName(
      ctx.organizationId,
      "investigate",
    );
    expect(skill).toMatchObject({
      authorId: ctx.user.id,
      description: "Find the root cause.",
    });
    expect(
      await SkillVersionModel.findFiles(
        (await SkillVersionModel.findBySkillAndVersion(skill.id, 1))?.id ?? "",
      ),
    ).toEqual([
      expect.objectContaining({
        path: "scripts/check.py",
        content: "print(1)",
      }),
    ]);
    expect(
      await SkillModel.findAllByName(ctx.organizationId, "brainstorm"),
    ).toEqual([]);

    const view = await read();
    expect(view.skills).toEqual([
      expect.objectContaining({
        name: "brainstorm",
        marketplace: { status: "not_uploaded", reason: "Comes with a plugin." },
      }),
      expect.objectContaining({
        name: "investigate",
        marketplace: { status: "uploaded", skillId: skill.id },
      }),
    ]);
  });

  test("an unchanged skill keeps its version, a changed one gets a new version", async () => {
    await put(inventory({ skills: [userSkill("investigate", "First.")] }));
    const again = await put(
      inventory({ skills: [userSkill("investigate", "First.")] }),
    );
    expect(again.json()).toMatchObject({
      skillsUploaded: 0,
      skillsUnchanged: 1,
    });

    const changed = await put(
      inventory({
        skills: [
          {
            ...userSkill("investigate", "Second.", "c".repeat(64)),
            content:
              "---\nname: investigate\ndescription: Second.\n---\n\nOther steps.\n",
          },
        ],
      }),
    );

    expect(changed.json()).toMatchObject({ skillsUploaded: 1 });
    const [skill] = await SkillModel.findAllByName(
      ctx.organizationId,
      "investigate",
    );
    expect(skill).toMatchObject({ latestVersion: 2, description: "Second." });
  });

  test("a skill Skills refuses is reported with its reason, and the rest of the inventory is kept", async () => {
    const response = await put(
      inventory({
        skills: [
          {
            ...userSkill("broken", "x", "d".repeat(64)),
            content: "no frontmatter here",
          },
          userSkill("investigate", "Find the root cause."),
        ],
      }),
    );

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toMatchObject({
      skillsUploaded: 1,
      skillsFailed: 1,
    });
    const broken = (await read()).skills.find(
      (s: { name: string }) => s.name === "broken",
    );
    expect(broken.marketplace).toEqual({
      status: "failed",
      reason: expect.stringContaining("frontmatter"),
    });
  });

  test("a report replaces the last one, and the page merges a server found in both harnesses", async () => {
    await put(
      inventory({
        mcpServers: [server({ name: "old", url: "https://old.example/mcp" })],
      }),
    );
    await put(
      inventory({
        mcpServers: [
          server({ harness: "codex", name: "linear" }),
          server({ harness: "claude_code", name: "Linear" }),
        ],
      }),
    );

    const view = await read();
    expect(view.device).toEqual({ hostname: "work-laptop", platform: "macos" });
    expect(view.servers).toEqual([
      expect.objectContaining({
        name: "Linear",
        sources: [
          expect.objectContaining({ harness: "claude_code" }),
          expect.objectContaining({ harness: "codex" }),
        ],
        config: {
          type: "http",
          url: "https://mcp.linear.app/mcp",
          headers: { Authorization: { secret: "linear-authorization" } },
        },
      }),
    ]);
  });

  test("says which servers the registry has, and which the person has already", async ({
    makeInternalMcpCatalog,
    makeMcpServer,
    makeUser,
  }) => {
    const author = await makeUser();
    const entry = (name: string, connection: Record<string, unknown>) =>
      makeInternalMcpCatalog({
        organizationId: ctx.organizationId,
        authorId: author.id,
        access: "org",
        name,
        ...connection,
      });
    const linear = await entry("Linear MCP", {
      serverType: "remote",
      serverUrl: "https://mcp.linear.app/mcp/",
    });
    const files = await entry("Files", {
      serverType: "local",
      localConfig: { command: "npx", arguments: ["-y", "files-mcp"] },
    });
    await makeMcpServer({
      catalogId: files.id,
      ownerId: ctx.user.id,
      scope: "personal",
    });
    await entry("unshared", {
      serverType: "remote",
      serverUrl: "https://private.example/mcp",
      access: "personal",
    });
    await put(
      inventory({
        mcpServers: [
          server({ name: "a linear" }),
          server({
            name: "b files",
            transport: "stdio",
            url: undefined,
            command: "npx",
            args: ["files-mcp"],
          }),
          // The registry's name alone is no match.
          server({ name: "Files", url: "https://files.example/mcp" }),
          server({ name: "private", url: "https://private.example/mcp" }),
        ],
      }),
    );

    const found = Object.fromEntries(
      (await read()).servers.map(
        (each: { name: string; registry: unknown }) => [
          each.name,
          each.registry,
        ],
      ),
    );
    expect(found).toEqual({
      "a linear": { id: linear.id, inList: false },
      "b files": { id: files.id, inList: true },
      Files: null,
      private: null,
    });
  });

  test("refuses a caller without the app's device key, and stores nothing", async () => {
    const response = await put(inventory({}), "not-a-device-key");

    expect(response.statusCode).toBe(401);
    expect(await read()).toEqual({
      device: null,
      harnesses: [],
      reportedAt: null,
      servers: [],
      skills: [],
    });
  });
});

// === helpers ===

function inventory(params: { mcpServers?: unknown[]; skills?: unknown[] }) {
  return {
    device: { hostname: "work-laptop", platform: "macos" },
    harnesses: [
      { id: "claude_code", version: "2.1.353" },
      { id: "codex", version: "0.80.0" },
    ],
    mcpServers: params.mcpServers ?? [],
    skills: params.skills ?? [],
  };
}

function server(overrides: Record<string, unknown>) {
  return {
    harness: "claude_code",
    scope: "user",
    name: "linear",
    transport: "http",
    url: "https://mcp.linear.app/mcp",
    headerKeys: ["Authorization"],
    enabled: true,
    ...overrides,
  };
}

function userSkill(name: string, description: string, digest = "a".repeat(64)) {
  return {
    harness: "claude_code",
    source: "user",
    name,
    description,
    digest,
    content: `---\nname: ${name}\ndescription: ${description}\n---\n\nSteps.\n`,
    files: [
      { path: "scripts/check.py", content: "print(1)", encoding: "utf8" },
    ],
  };
}
