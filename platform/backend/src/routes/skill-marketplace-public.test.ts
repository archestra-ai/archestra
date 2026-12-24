import { spawn, spawnSync } from "node:child_process";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { vi } from "vitest";
import { withDbTransaction } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  ConnectionSetupModel,
  MemberModel,
  OAuthAccessTokenModel,
  PluginModel,
  SkillMarketplaceCredentialModel,
  SkillMarketplaceRepoModel,
  SkillModel,
  SkillShareLinkModel,
  UserTokenModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { marketplaceMaterializer } from "@/skills/marketplace";
import { MarketplaceMaterializer } from "@/skills/marketplace/materialize";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  type TestAccess,
  test,
} from "@/test";

async function seedSkill(params: {
  organizationId: string;
  name: string;
  content?: string;
  access?: TestAccess;
  authorId?: string;
}) {
  const skill = await SkillModel.createWithFiles({
    skill: {
      organizationId: params.organizationId,
      authorId: params.authorId ?? null,
      name: params.name,
      description: `${params.name} description`,
      content: params.content ?? `# ${params.name}\n\nbody`,
      metadata: {},
      sourceType: "manual",
    },
    files: [],
    ...accessGrants(params.access ?? "org"),
  });
  if (!skill) throw new Error("failed to seed skill");
  return skill;
}

async function buildApp(): Promise<FastifyInstanceWithZod> {
  const app = createFastifyInstance();
  const { default: skillMarketplacePublicRoutes } =
    await import("./skill-marketplace-public");
  await app.register(skillMarketplacePublicRoutes);
  return app;
}

const GIT_HTTP_BACKEND_AVAILABLE = (() => {
  // Probe by running `git http-backend` with empty CGI env; presence is enough
  // to flip the integration test on. Errors → backend missing, skip cleanly.
  try {
    const result = spawnSync("git", ["http-backend"], {
      env: { PATH: process.env.PATH ?? "" },
    });
    if (result.error) return false;
    // git http-backend errors loudly when CGI env is missing; the binary
    // existing is all we need.
    const stderr = (result.stderr ?? Buffer.from("")).toString();
    return !/is not a git command/.test(stderr);
  } catch {
    return false;
  }
})();

describe("skill marketplace public route — token validation", () => {
  let app: FastifyInstanceWithZod;
  let cacheDir: string;

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(
      path.join(tmpdir(), "archestra-marketplace-routes-"),
    );
    marketplaceMaterializer.reset();
    vi.spyOn(marketplaceMaterializer, "get").mockReturnValue(
      new MarketplaceMaterializer({ cacheDir }),
    );
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    marketplaceMaterializer.reset();
  });

  test("unknown token returns 404", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/skills/m/archestra_skl_unknown/repo.git/info/refs?service=git-upload-pack",
    });
    expect(response.statusCode).toBe(404);
  });

  test("GET info/refs without service=git-upload-pack returns 403", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/skills/m/archestra_skl_unknown/repo.git/info/refs",
    });
    expect(response.statusCode).toBe(403);
  });

  test("GET info/refs with service=git-receive-pack returns 403", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/skills/m/archestra_skl_unknown/repo.git/info/refs?service=git-receive-pack",
    });
    expect(response.statusCode).toBe(403);
  });

  test("POST git-receive-pack returns 403", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/skills/m/archestra_skl_unknown/repo.git/git-receive-pack",
      headers: { "content-type": "application/x-git-receive-pack-request" },
      payload: "",
    });
    expect(response.statusCode).toBe(403);
  });

  test("revoked link returns 404 (same shape as miss — no leak)", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const skill = await seedSkill({
      organizationId: org.id,
      name: "revoke-me",
    });

    const { link, rawToken } = await SkillShareLinkModel.create({
      organizationId: org.id,
      createdByUserId: user.id,
      skillIds: [skill.id],
      marketplaceName: "org-test-skills",
    });
    await SkillShareLinkModel.revoke({ id: link.id, organizationId: org.id });

    const response = await app.inject({
      method: "GET",
      url: `/skills/m/${rawToken}/repo.git/info/refs?service=git-upload-pack`,
    });
    expect(response.statusCode).toBe(404);
  });

  test("expired link returns 404", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const skill = await seedSkill({
      organizationId: org.id,
      name: "expire-me",
    });

    const { rawToken } = await SkillShareLinkModel.create({
      organizationId: org.id,
      createdByUserId: user.id,
      skillIds: [skill.id],
      marketplaceName: "org-test-skills",
      expiresAt: new Date(Date.now() - 1000),
    });

    const response = await app.inject({
      method: "GET",
      url: `/skills/m/${rawToken}/repo.git/info/refs?service=git-upload-pack`,
    });
    expect(response.statusCode).toBe(404);
  });
});

describe("static skill marketplace route", () => {
  let app: FastifyInstanceWithZod;
  let cacheDir: string;

  const REFS_URL = "/skills/marketplace.git/info/refs?service=git-upload-pack";

  beforeEach(async () => {
    cacheDir = await fs.mkdtemp(
      path.join(tmpdir(), "archestra-marketplace-static-"),
    );
    marketplaceMaterializer.reset();
    vi.spyOn(marketplaceMaterializer, "get").mockReturnValue(
      new MarketplaceMaterializer({ cacheDir }),
    );
    app = await buildApp();
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(cacheDir, { recursive: true, force: true });
    vi.restoreAllMocks();
    marketplaceMaterializer.reset();
  });

  test("without credentials it challenges so git prompts for a token", async ({
    makeOrganization,
  }) => {
    await makeOrganization();

    const response = await app.inject({ method: "GET", url: REFS_URL });

    expect(response.statusCode).toBe(401);
    expect(response.headers["www-authenticate"]).toMatch(/^Basic realm=/);
  });

  test("receive-pack is rejected before any credential work", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/skills/marketplace.git/git-receive-pack",
      headers: { "content-type": "application/x-git-receive-pack-request" },
      payload: "",
    });
    expect(response.statusCode).toBe(403);
  });

  test("a personal token serves the caller's marketplace", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    await seedSkill({ organizationId: org.id, name: "shared-skill" });
    const { value: token } = await UserTokenModel.create(user.id, org.id);

    const response = await app.inject({
      method: "GET",
      url: REFS_URL,
      headers: { authorization: basicAuth(token) },
    });

    expect(response.statusCode).toBe(200);
    expect(response.headers["content-type"]).toBe(
      "application/x-git-upload-pack-advertisement",
    );

    // the viewer's repo row is created lazily by that first request
    const repo = await SkillMarketplaceRepoModel.findForViewer({
      organizationId: org.id,
      userId: user.id,
    });
    expect(repo).not.toBeNull();
  });

  test("a viewer with no visible skills gets 404 instead of an empty marketplace", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const { value: token } = await UserTokenModel.create(user.id, org.id);

    const response = await app.inject({
      method: "GET",
      url: REFS_URL,
      headers: { authorization: basicAuth(token) },
    });

    expect(response.statusCode).toBe(404);
  });

  test("anonymous clones are served only where the organization publishes them", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization({
      skillMarketplaceAnonymousAccess: true,
    });
    await seedSkill({ organizationId: org.id, name: "public-skill" });

    const response = await app.inject({ method: "GET", url: REFS_URL });

    expect(response.statusCode).toBe(200);
    const repo = await SkillMarketplaceRepoModel.findForViewer({
      organizationId: org.id,
      userId: null,
    });
    expect(repo).not.toBeNull();
  });
});

describe.skipIf(!GIT_HTTP_BACKEND_AVAILABLE)(
  "skill marketplace public route — git clone integration",
  () => {
    let app: FastifyInstanceWithZod;
    let cacheDir: string;
    let cloneDir: string;
    let baseUrl: string;

    beforeEach(async () => {
      cacheDir = await fs.mkdtemp(
        path.join(tmpdir(), "archestra-marketplace-int-"),
      );
      cloneDir = await fs.mkdtemp(
        path.join(tmpdir(), "archestra-marketplace-clone-"),
      );
      marketplaceMaterializer.reset();
      vi.spyOn(marketplaceMaterializer, "get").mockReturnValue(
        new MarketplaceMaterializer({ cacheDir }),
      );
      app = await buildApp();
      await app.listen({ host: "127.0.0.1", port: 0 });
      const address = app.server.address();
      if (!address || typeof address === "string") {
        throw new Error("failed to bind test server");
      }
      baseUrl = `http://127.0.0.1:${address.port}`;
    });

    afterEach(async () => {
      await app.close();
      await fs.rm(cacheDir, { recursive: true, force: true });
      await fs.rm(cloneDir, { recursive: true, force: true });
      vi.restoreAllMocks();
      marketplaceMaterializer.reset();
    });

    test("git clone fetches a valid marketplace repo for a single skill", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const skill = await seedSkill({
        organizationId: org.id,
        name: "Clone Me",
        content: "# Clone Me\n\nDoes things.",
      });

      const { rawToken } = await SkillShareLinkModel.create({
        organizationId: org.id,
        createdByUserId: user.id,
        skillIds: [skill.id],
        marketplaceName: "org-test-skills",
      });

      const cloneUrl = `${baseUrl}/skills/m/${rawToken}/repo.git`;
      const target = path.join(cloneDir, "out");
      // must be async spawn — spawnSync blocks the event loop in this same
      // process, which prevents the in-process Fastify server from servicing
      // the incoming git request and deadlocks the test.
      const result = await runGitClone(cloneUrl, target);
      if (result.code !== 0) {
        throw new Error(
          `git clone failed (${result.code}, signal=${result.signal ?? "none"}): ${result.stderr}`,
        );
      }

      const claudeManifest = JSON.parse(
        await fs.readFile(
          path.join(target, ".claude-plugin/marketplace.json"),
          "utf8",
        ),
      );
      expect(claudeManifest.name).toBe("org-test-skills");
      // single skills plugin named after the marketplace; individual skills
      // live as subdirs under that plugin's skills/ directory.
      expect(claudeManifest.plugins).toHaveLength(1);
      expect(claudeManifest.plugins[0].name).toBe("org-test-skills");
      expect(claudeManifest.plugins[0].source).toBe(
        "./plugins/org-test-skills",
      );

      const codexManifest = JSON.parse(
        await fs.readFile(
          path.join(target, ".agents/plugins/marketplace.json"),
          "utf8",
        ),
      );
      expect(codexManifest.plugins[0].source).toEqual({
        source: "local",
        path: "./plugins/org-test-skills",
      });

      const cursorManifest = JSON.parse(
        await fs.readFile(
          path.join(target, ".cursor-plugin/marketplace.json"),
          "utf8",
        ),
      );
      expect(cursorManifest.plugins).toHaveLength(1);
      expect(cursorManifest.plugins[0].source).toBe(
        "./plugins/org-test-skills",
      );

      const skillMd = await fs.readFile(
        path.join(target, "plugins/org-test-skills/skills/clone-me/SKILL.md"),
        "utf8",
      );
      expect(skillMd).toContain("name: clone-me");
      expect(skillMd).toContain("# Clone Me");
    }, 30_000);

    for (const withSkills of [false, true]) {
      test(`ChatGPT clone contains the connection plugin with shared skills: ${withSkills}`, async ({
        makeOrganization,
        makeUser,
        makeMember,
        makeAgent,
      }) => {
        const org = await makeOrganization();
        const user = await makeUser();
        await makeMember(user.id, org.id);
        const gateway = await makeAgent({
          organizationId: org.id,
          agentType: "mcp_gateway",
          name: "Team Gateway",
        });
        const { setup, rawToken: setupToken } =
          await ConnectionSetupModel.create({
            organizationId: org.id,
            userId: user.id,
            clientId: "chatgpt",
            baseUrl: `${baseUrl}/v1`,
            mcpGatewayId: gateway.id,
            includeSkills: withSkills,
            expiresAt: new Date(Date.now() + 60_000),
          });
        const params = {
          organizationId: org.id,
          createdByUserId: user.id,
          skillIds: [] as string[],
          marketplaceName: "org-connection",
          connectionSetupId: setup.id,
        };
        await expect(SkillShareLinkModel.create(params)).rejects.toThrow(
          "claimed ChatGPT setup",
        );
        await ConnectionSetupModel.claimByToken({ rawToken: setupToken });
        if (withSkills)
          params.skillIds.push(
            (
              await seedSkill({
                organizationId: org.id,
                name: "connection-setup",
              })
            ).id,
          );
        const { link, rawToken } = await SkillShareLinkModel.create(params);
        await withDbTransaction((tx) =>
          ConnectionSetupModel.attachSkillShareLink({
            connectionSetupId: setup.id,
            skillShareLinkId: link.id,
            tx,
          }),
        );
        const target = path.join(cloneDir, "connection");
        const result = await runGitClone(
          `${baseUrl}/skills/m/${rawToken}/repo.git`,
          target,
        );
        expect(result.code).toBe(0);
        const root = path.join(target, "plugins/org-connection");
        const manifest = JSON.parse(
          await fs.readFile(
            path.join(root, ".codex-plugin/plugin.json"),
            "utf8",
          ),
        );
        expect(manifest.interface.displayName).toBe("Archestra");
        const mcp = JSON.parse(
          await fs.readFile(path.join(root, ".mcp.json"), "utf8"),
        );
        expect(mcp.mcpServers.team_gateway.url).toBe(
          `${baseUrl}/v1/mcp/${gateway.slug ?? gateway.id}`,
        );
        const onboarding = await fs.readFile(
          path.join(root, manifest.extensions["com.openai"].onboardingSkill),
          "utf8",
        );
        expect(onboarding).toContain("approved terminal installer");
        expect(
          await fs.readFile(path.join(root, "assets/logo.svg"), "utf8"),
        ).toContain("<svg");
        if (withSkills) {
          expect(
            await fs.readFile(
              path.join(root, "skills/connection-setup/SKILL.md"),
              "utf8",
            ),
          ).toContain("# connection-setup");

          const key = {
            organizationId: org.id,
            resource: "skill" as const,
            scope: params.skillIds[0],
          };
          const policy = await ResourcePermissionPolicyModel.find(key);
          if (!policy) throw new Error("Missing skill policy");
          await ResourcePermissionPolicyModel.replace({
            ...key,
            revision: policy.revision,
            grants: [],
          });
          const response = await fetch(
            `${baseUrl}/skills/m/${rawToken}/repo.git/info/refs?service=git-upload-pack`,
          );
          expect(response.status).toBe(404);
        }
      }, 30_000);
    }

    test("git clone preserves hookless Claude plugin components and executable modes", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const manifestBytes =
        '  { "name": "session-attribution", "agents": "./agents" }  \n';
      const mcpBytes = '{ "mcpServers": { "local": { "command": "tool" } } }\n';
      const plugin = await PluginModel.create({
        organizationId: org.id,
        userId: user.id,
        input: {
          displayName: "Session attribution",
          description: "Attributes sessions",
          clientType: "claude-code",
          files: [
            {
              path: ".claude-plugin/plugin.json",
              content: manifestBytes,
              encoding: "utf8",
              mode: "100644",
            },
            {
              path: ".mcp.json",
              content: mcpBytes,
              encoding: "utf8",
              mode: "100644",
            },
            {
              path: "agents/reviewer.md",
              content: "Review changes.\n",
              encoding: "utf8",
              mode: "100644",
            },
            {
              path: "scripts/run.sh",
              content: "#!/bin/sh\ntrue\n",
              encoding: "utf8",
              mode: "100755",
            },
          ],
        },
      });
      if (!plugin) throw new Error("failed to seed plugin");

      const { rawToken } = await SkillShareLinkModel.create({
        organizationId: org.id,
        createdByUserId: user.id,
        skillIds: [],
        pluginIds: [plugin.id],
        pluginClientType: "claude-code",
        pluginPlatform: "posix",
        marketplaceName: "org-test-skills",
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const target = path.join(cloneDir, "plugin-out");
      const result = await runGitClone(
        `${baseUrl}/skills/m/${rawToken}/repo.git`,
        target,
      );
      if (result.code !== 0) throw new Error(result.stderr);

      const pluginName = plugin.pluginSlug;
      const marketplace = JSON.parse(
        await fs.readFile(
          path.join(target, ".claude-plugin/marketplace.json"),
          "utf8",
        ),
      );
      expect(
        marketplace.plugins.map((plugin: { name: string }) => plugin.name),
      ).toContain(pluginName);
      expect(
        await fs.readFile(
          path.join(
            target,
            "plugins",
            pluginName,
            ".claude-plugin/plugin.json",
          ),
          "utf8",
        ),
      ).toBe(manifestBytes);
      expect(
        await fs.readFile(
          path.join(target, "plugins", pluginName, ".mcp.json"),
          "utf8",
        ),
      ).toBe(mcpBytes);
      const scriptStat = await fs.stat(
        path.join(target, "plugins", pluginName, "scripts/run.sh"),
      );
      expect(scriptStat.mode & 0o111).not.toBe(0);
    }, 30_000);

    test("a Claude Desktop link serves its plugins in the Claude marketplace, and not Claude Code's", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const seed = async (clientType: "claude-code" | "claude-desktop") => {
        const plugin = await PluginModel.create({
          organizationId: org.id,
          userId: user.id,
          input: {
            displayName: `${clientType} only`,
            description: `For ${clientType}`,
            clientType,
            supportedPlatforms: ["posix"],
            files: [
              {
                path: "skills/brief/SKILL.md",
                content: "---\nname: brief\ndescription: Brief.\n---\nBrief.\n",
                encoding: "utf8",
                mode: "100644",
              },
            ],
          },
        });
        if (!plugin) throw new Error("failed to seed plugin");
        return plugin;
      };
      const desktopPlugin = await seed("claude-desktop");
      const codePlugin = await seed("claude-code");

      const { rawToken } = await SkillShareLinkModel.create({
        organizationId: org.id,
        createdByUserId: user.id,
        skillIds: [],
        pluginIds: [desktopPlugin.id],
        pluginClientType: "claude-desktop",
        pluginPlatform: "posix",
        marketplaceName: "org-desktop-plugins",
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const target = path.join(cloneDir, "desktop-plugin-out");
      const result = await runGitClone(
        `${baseUrl}/skills/m/${rawToken}/repo.git`,
        target,
      );
      if (result.code !== 0) throw new Error(result.stderr);

      const marketplace = JSON.parse(
        await fs.readFile(
          path.join(target, ".claude-plugin/marketplace.json"),
          "utf8",
        ),
      );
      const listed = marketplace.plugins.map(
        (plugin: { name: string }) => plugin.name,
      );
      expect(listed).toContain(desktopPlugin.pluginSlug);
      expect(listed).not.toContain(codePlugin.pluginSlug);
      const manifest = JSON.parse(
        await fs.readFile(
          path.join(
            target,
            "plugins",
            desktopPlugin.pluginSlug,
            ".claude-plugin/plugin.json",
          ),
          "utf8",
        ),
      );
      expect(manifest.name).toBe(desktopPlugin.pluginSlug);
      expect(
        await fs.readFile(
          path.join(
            target,
            "plugins",
            desktopPlugin.pluginSlug,
            "skills/brief/SKILL.md",
          ),
          "utf8",
        ),
      ).toContain("name: brief");
    }, 30_000);

    test("public materialization rejects a plugin outside the link platform", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const plugin = await PluginModel.create({
        organizationId: org.id,
        userId: user.id,
        input: {
          displayName: "POSIX-only hook",
          description: "Must not appear in Windows links",
          clientType: "claude-code",
          supportedPlatforms: ["posix"],
          files: [
            {
              path: "hooks/hooks.json",
              content: "{}\n",
              encoding: "utf8",
              mode: "100644",
            },
          ],
        },
      });
      if (!plugin) throw new Error("failed to seed plugin");

      const { rawToken } = await SkillShareLinkModel.create({
        organizationId: org.id,
        createdByUserId: user.id,
        skillIds: [],
        pluginIds: [plugin.id],
        pluginClientType: "claude-code",
        pluginPlatform: "windows",
        marketplaceName: "platform-mismatch-skills",
        expiresAt: new Date(Date.now() + 86_400_000),
      });

      const result = await runGitClone(
        `${baseUrl}/skills/m/${rawToken}/repo.git`,
        path.join(cloneDir, "platform-mismatch"),
      );
      expect(result.code).not.toBe(0);
    }, 30_000);

    test("a setup's address gives what its person may use now, and ends with the setup", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const [author, user] = [await makeUser(), await makeUser()];
      await makeMember(author.id, org.id);
      await makeMember(user.id, org.id);
      const seed = async (displayName: string, userId: string) => {
        const plugin = await PluginModel.create({
          organizationId: org.id,
          userId,
          input: {
            displayName,
            description: "For Antigravity",
            clientType: "antigravity",
            supportedPlatforms: ["posix"],
            files: [
              {
                path: "plugin.json",
                content: "{}\n",
                encoding: "utf8",
                mode: "100644",
              },
            ],
          },
        });
        if (!plugin) throw new Error("failed to seed plugin");
        return plugin;
      };
      const own = await seed("Own", user.id);
      const notShared = await seed("Not shared", author.id);
      const link = (pluginIds: string[], expiresAt: Date | null = null) =>
        SkillShareLinkModel.create({
          expiresAt,
          organizationId: org.id,
          createdByUserId: user.id,
          skillIds: [],
          pluginIds,
          pluginClientType: "antigravity",
          pluginPlatform: "posix",
          marketplaceName: "org-plugins",
        });
      const ofSetup = await link([own.id, notShared.id]);
      const { setup, rawToken: setupToken } = await ConnectionSetupModel.create(
        {
          organizationId: org.id,
          userId: user.id,
          clientId: "antigravity",
          baseUrl: `${baseUrl}/v1`,
          pluginIds: [own.id, notShared.id],
          expiresAt: new Date(Date.now() + 60_000),
        },
      );
      await ConnectionSetupModel.claimByToken({ rawToken: setupToken });
      await withDbTransaction((tx) =>
        ConnectionSetupModel.attachSkillShareLink({
          connectionSetupId: setup.id,
          skillShareLinkId: ofSetup.link.id,
          tx,
        }),
      );
      const clone = (token: string, name: string) =>
        runGitClone(
          `http://token:${token}@127.0.0.1:${new URL(baseUrl).port}/skills/m/setup/repo.git`,
          path.join(cloneDir, name),
        );

      const first = await clone(ofSetup.rawToken, "first");
      expect(first.code, first.stderr).toBe(0);
      const given = await fs.readdir(path.join(cloneDir, "first/plugins"));
      expect(given).toContain(own.pluginSlug);
      expect(given).not.toContain(notShared.pluginSlug);
      // A link that someone shared by hand is not one of a setup.
      const shared = await link([own.id], new Date(Date.now() + 60_000));
      expect((await clone(shared.rawToken, "shared")).code).not.toBe(0);
      const sharedClone = await runGitClone(
        `${baseUrl}/skills/m/${shared.rawToken}/repo.git`,
        path.join(cloneDir, "shared-by-hand"),
      );
      expect(sharedClone.code, sharedClone.stderr).toBe(0);

      await ResourcePermissionPolicyModel.removeUserGrants({
        userId: user.id,
        organizationId: org.id,
      });
      expect((await clone(ofSetup.rawToken, "withdrawn")).code).not.toBe(0);
    }, 30_000);

    test("a setup's address stops with the setup and with the membership", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const ask = async (end: "nothing" | "setup" | "membership") => {
        const user = await makeUser();
        await makeMember(user.id, org.id);
        const plugin = await PluginModel.create({
          organizationId: org.id,
          userId: user.id,
          input: {
            displayName: `Until the end of ${end}`,
            description: "For Antigravity",
            clientType: "antigravity",
            supportedPlatforms: ["posix"],
            files: [
              {
                path: "plugin.json",
                content: "{}\n",
                encoding: "utf8",
                mode: "100644",
              },
            ],
          },
        });
        if (!plugin) throw new Error("failed to seed plugin");
        const { link, rawToken } = await SkillShareLinkModel.create({
          organizationId: org.id,
          createdByUserId: user.id,
          skillIds: [],
          pluginIds: [plugin.id],
          pluginClientType: "antigravity",
          pluginPlatform: "posix",
          marketplaceName: "org-plugins",
        });
        const { setup } = await ConnectionSetupModel.create({
          organizationId: org.id,
          userId: user.id,
          clientId: "antigravity",
          baseUrl: `${baseUrl}/v1`,
          pluginIds: [plugin.id],
          expiresAt: new Date(Date.now() + 60_000),
        });
        await withDbTransaction(async (tx) => {
          await ConnectionSetupModel.attachSkillShareLink({
            connectionSetupId: setup.id,
            skillShareLinkId: link.id,
            tx,
          });
          if (end === "setup")
            await ConnectionSetupModel.revokeById({ id: setup.id, tx });
        });
        if (end === "membership")
          await MemberModel.deleteByMemberOrUserId(user.id, org.id);
        const ofSetup = await app.inject({
          method: "GET",
          url: "/skills/m/setup/repo.git/info/refs?service=git-upload-pack",
          headers: {
            authorization: `Basic ${Buffer.from(`token:${rawToken}`).toString("base64")}`,
          },
        });
        // The address of other links has none of these checks.
        const ofLink = await app.inject({
          method: "GET",
          url: `/skills/m/${rawToken}/repo.git/info/refs?service=git-upload-pack`,
        });
        return [ofSetup.statusCode, ofLink.statusCode];
      };
      expect(await ask("nothing")).toEqual([200, 404]);
      expect(await ask("setup")).toEqual([404, 404]);
      expect(await ask("membership")).toEqual([404, 404]);
    }, 30_000);

    test("the static URL clones with the token as the URL password", async ({
      makeOrganization,
      makeUser,
      makeMember,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      await seedSkill({ organizationId: org.id, name: "Team Wide" });
      const { rawToken } = await SkillMarketplaceCredentialModel.create({
        organizationId: org.id,
        userId: user.id,
      });

      // The form the installer gets: username `token`, marketplace token as
      // password.
      const cloneUrl = `http://token:${encodeURIComponent(rawToken)}@127.0.0.1:${new URL(baseUrl).port}/skills/marketplace.git`;
      const target = path.join(cloneDir, "static-setup-credential");
      const result = await runGitClone(cloneUrl, target);
      if (result.code !== 0) {
        throw new Error(`git clone failed (${result.code}): ${result.stderr}`);
      }
      const manifest = JSON.parse(
        await fs.readFile(
          path.join(target, ".claude-plugin/marketplace.json"),
          "utf8",
        ),
      );
      const pluginRoot = path.join(target, manifest.plugins[0].source);
      expect(await fs.readdir(path.join(pluginRoot, "skills"))).toEqual([
        "team-wide",
      ]);
    }, 30_000);

    for (const credentialKind of ["personal", "oauth"] as const) {
      test(`the static URL clones what a ${credentialKind} caller may read, and updates in place`, async ({
        makeOrganization,
        makeUser,
        makeMember,
        makeOAuthClient,
        makeOAuthAccessToken,
      }) => {
        const org = await makeOrganization();
        const user = await makeUser();
        await makeMember(user.id, org.id);
        const other = await makeUser({ email: "other@test.com" });
        await makeMember(other.id, org.id);

        await seedSkill({ organizationId: org.id, name: "Team Wide" });
        await seedSkill({
          organizationId: org.id,
          name: "Someone Elses",
          access: "personal",
          authorId: other.id,
        });
        const token =
          credentialKind === "personal"
            ? (await UserTokenModel.create(user.id, org.id)).value
            : crypto.randomUUID();
        if (credentialKind === "oauth") {
          const client = await makeOAuthClient({ scopes: ["mcp"] });
          await makeOAuthAccessToken(client.clientId, user.id, {
            token: OAuthAccessTokenModel.hashTokenForLookup(token),
          });
        }

        // credentials in the URL keep the clone non-interactive; a real user
        // types the same token at git's password prompt
        const cloneUrl = `http://archestra:${token}@127.0.0.1:${new URL(baseUrl).port}/skills/marketplace.git`;
        const target = path.join(cloneDir, "static");
        const result = await runGitClone(cloneUrl, target);
        if (result.code !== 0) {
          throw new Error(
            `git clone failed (${result.code}): ${result.stderr}`,
          );
        }

        const manifest = JSON.parse(
          await fs.readFile(
            path.join(target, ".claude-plugin/marketplace.json"),
            "utf8",
          ),
        );
        const pluginRoot = path.join(target, manifest.plugins[0].source);
        const installedSkills = await fs.readdir(
          path.join(pluginRoot, "skills"),
        );
        expect(installedSkills).toEqual(["team-wide"]);

        // a later skill change lands as a new commit on the same history, so
        // `git pull` fast-forwards instead of hitting unrelated histories
        const headBefore = await gitHead(target);
        await seedSkill({ organizationId: org.id, name: "Added Later" });
        const pull = await runGit(target, ["pull", "--quiet"]);
        expect(pull.code).toBe(0);
        expect(await gitHead(target)).not.toBe(headBefore);
        expect(
          (await fs.readdir(path.join(pluginRoot, "skills"))).sort(),
        ).toEqual(["added-later", "team-wide"]);
      }, 60_000);
    }
  },
);

async function gitHead(cwd: string): Promise<string> {
  const result = await runGit(cwd, ["rev-parse", "HEAD"]);
  return result.stdout.trim();
}

function basicAuth(token: string): string {
  return `Basic ${Buffer.from(`archestra:${token}`).toString("base64")}`;
}

async function runGitClone(
  cloneUrl: string,
  target: string,
): Promise<GitResult> {
  return runGit(process.cwd(), ["clone", "--quiet", cloneUrl, target]);
}

interface GitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

/**
 * Async spawn on purpose: spawnSync would block this process's event loop,
 * which also serves the in-process Fastify server the git call talks to.
 */
async function runGit(cwd: string, args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    const child = spawn("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: "0",
        // pull needs an identity configured even for a fast-forward
        GIT_AUTHOR_NAME: "Test",
        GIT_AUTHOR_EMAIL: "test@example.com",
        GIT_COMMITTER_NAME: "Test",
        GIT_COMMITTER_EMAIL: "test@example.com",
      },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const killTimer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 20_000);
    child.once("close", (code, signal) => {
      clearTimeout(killTimer);
      resolve({ code, signal, stdout, stderr });
    });
  });
}
