import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { CONNECTION_SETUP_REVISION } from "@archestra/shared/connect";
import { INSTALLER_CLIENT_IDS } from "@archestra/shared/connection-setup";
import config from "@/config";
import OrganizationModel from "@/models/organization";
import { CONNECT_PLAN_BUILDERS } from "@/services/agent-connection-setup/plans";
import { afterEach, beforeEach, describe, expect, test, vi } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

// The route is rate limited per IP.
setupTestCacheManager();

describe("GET /api/archestra-cli/connect-manifest", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);
  // A test may stand in its own builder; the registered one comes back after each.
  const claudeCodeBuilder = CONNECT_PLAN_BUILDERS["claude-code"];
  let downloadDir: string;

  beforeEach(async () => {
    downloadDir = await mkdtemp(path.join(tmpdir(), "archestra-cli-"));
    await writeFile(
      path.join(downloadDir, "archestra-linux-x86_64"),
      "program for Linux x86_64",
    );
    await writeFile(
      path.join(downloadDir, "manifest.json"),
      JSON.stringify({ version: "0.2.1" }),
    );
    config.archestraCli.downloadDir = downloadDir;
  });
  afterEach(async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = claudeCodeBuilder;
    vi.unstubAllEnvs();
    await rm(downloadDir, { recursive: true, force: true });
  });

  test("says the release version of the deployment, and none for a build that is no release", async () => {
    const url = "/api/archestra-cli/connect-manifest?platform=linux";
    vi.stubEnv("ARCHESTRA_VERSION", "1.6.0-rc.1");
    expect((await ctx.app.inject({ url })).json().platformVersion).toBe(
      "1.6.0-rc.1",
    );
    // A build from a commit has the commit as its version.
    vi.stubEnv("ARCHESTRA_VERSION", "0c1f3a9d2b7e");
    expect((await ctx.app.inject({ url })).json().platformVersion).toBeNull();
  });

  test("lists every app with how to find it, and the served program's version and hash", async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = ({ plan }) => ({
      ...plan,
      needsGit: false,
      steps: [],
      ending: { parts: [], signIn: null, launch: null, notes: [] },
    });
    await OrganizationModel.patch(ctx.organizationId, {
      connectionShownClientIds: ["claude-code"],
    });
    const organization = await OrganizationModel.getFirst();

    const response = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest?platform=linux&target=Linux-amd64",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const manifest = response.json();
    expect(manifest).toMatchObject({
      format: 1,
      deploymentId: organization?.analyticsInstanceId,
      programVersion: "0.2.1",
      programSha256: createHash("sha256")
        .update("program for Linux x86_64")
        .digest("hex"),
      minProgramVersion: "0.2.0",
    });
    expect(typeof manifest.appName).toBe("string");
    expect(typeof manifest.mcpToolPrefix).toBe("string");
    // The program sends the parts and the sign-in with a result only when
    // this lists both.
    expect(manifest.resultFields).toEqual(["parts", "signIn"]);
    // The program sends the parts an app leaves out only when this lists it.
    expect(manifest.startFields).toEqual(["exclude"]);
    expect(manifest.grantFields).toEqual(["lifetimeSeconds"]);
    // A setup of this deployment connects again with its token.
    expect(manifest.setupRefresh).toBe(true);
    // The program shows no icon of the deployment: the manifest names none.
    expect(manifest).not.toHaveProperty("icon");
    expect(manifest.apps.map((app: { id: string }) => app.id)).toEqual([
      ...INSTALLER_CLIENT_IDS,
    ]);
    const claude = manifest.apps.find(
      (app: { id: string }) => app.id === "claude-code",
    );
    expect(claude).toMatchObject({
      label: "Claude Code",
      enabled: true,
      hasPlan: true,
      revision: CONNECTION_SETUP_REVISION["claude-code"],
      minProgramVersion: "0.2.0",
      command: "claude",
      quitsApp: false,
    });
    expect(claude.detect).toContainEqual({ kind: "command", name: "claude" });
    expect(claude.footprint.length).toBeGreaterThan(0);
    expect(
      manifest.apps.find((app: { id: string }) => app.id === "cursor"),
    ).toMatchObject({ enabled: false, hasPlan: false, revision: 0 });
  });

  test("says whether Antigravity's LLM proxy has the admin's key it needs", async ({
    makeLlmProviderApiKey,
    makeSecret,
  }) => {
    const proxies = async () => {
      const response = await ctx.app.inject({
        url: "/api/archestra-cli/connect-manifest?platform=macos",
      });
      return response
        .json()
        .apps.filter((app: { proxy?: string }) => app.proxy !== undefined)
        .map((app: { id: string; proxy: string }) => [app.id, app.proxy]);
    };
    await OrganizationModel.patch(ctx.organizationId, {
      connectionLlmProxyEnabled: true,
    });
    expect(await proxies()).toEqual([["antigravity", "needsKey"]]);

    const secret = await makeSecret();
    const key = await makeLlmProviderApiKey(ctx.organizationId, secret.id, {
      provider: "gemini",
    });
    await OrganizationModel.patch(ctx.organizationId, {
      connectionClientProviderKeys: {
        antigravity: [{ provider: "gemini", providerApiKeyId: key.id }],
      },
    });
    expect(await proxies()).toEqual([["antigravity", "ready"]]);

    await OrganizationModel.patch(ctx.organizationId, {
      connectionLlmProxyEnabled: false,
    });
    expect(await proxies()).toEqual([]);
  });

  test("every app is enabled while the admin shows all; no target, no hash", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest?platform=macos",
    });

    expect(response.statusCode, response.body).toBe(200);
    const manifest = response.json();
    expect(manifest.programVersion).toBe("0.2.1");
    expect(manifest.programSha256).toBeNull();
    expect(
      manifest.apps.every((app: { enabled: boolean }) => app.enabled),
    ).toBe(true);
    expect(
      manifest.apps.map((app: { id: string; hasPlan: boolean }) => [
        app.id,
        app.hasPlan,
      ]),
    ).toEqual(
      // The served program is 0.2.1: it runs Claude Code's plan alone.
      INSTALLER_CLIENT_IDS.map((id) => [id, id === "claude-code"]),
    );
  });

  test("an app has a plan only for a program that can run it: the one that asks, else the served one", async () => {
    const url = "/api/archestra-cli/connect-manifest?platform=macos";
    const plans = async (userAgent?: string) => {
      const response = await ctx.app.inject({
        url,
        headers: userAgent ? { "user-agent": userAgent } : {},
      });
      return response
        .json()
        .apps.filter((app: { hasPlan: boolean }) => app.hasPlan)
        .map((app: { id: string }) => app.id);
    };
    // A program from before ChatGPT's plan: a tray icon of that version
    // would try the connect and fail at each check.
    expect(await plans("archestra/0.5.12")).toEqual(["claude-code", "codex"]);
    const withPlan = INSTALLER_CLIENT_IDS.filter(
      (id) => CONNECT_PLAN_BUILDERS[id],
    );
    expect(await plans("archestra/0.5.15")).toEqual(withPlan);
    expect(withPlan).toContain("antigravity");
    // A program from before Antigravity's plan.
    const earlier = withPlan.filter((id) => id !== "antigravity");
    expect(await plans("archestra/0.5.13")).toEqual(earlier);
    // A browser asks for the Connect page, which gives the served program.
    expect(await plans("Mozilla/5.0")).toEqual(["claude-code"]);
    await writeFile(
      path.join(downloadDir, "manifest.json"),
      JSON.stringify({ version: "0.5.13" }),
    );
    expect(await plans()).toEqual(earlier);
    // Antigravity connects on each system.
    for (const platform of ["macos", "linux", "windows"]) {
      const response = await ctx.app.inject({
        url: `/api/archestra-cli/connect-manifest?platform=${platform}`,
        headers: { "user-agent": "archestra/0.5.15" },
      });
      const antigravity = response
        .json()
        .apps.find((app: { id: string }) => app.id === "antigravity");
      expect(antigravity.hasPlan, platform).toBe(true);
    }
    // ChatGPT's plan is for macOS: on Windows the app may run Codex in WSL.
    const windows = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest?platform=windows",
      headers: { "user-agent": "archestra/0.5.13" },
    });
    expect(
      windows
        .json()
        .apps.filter((app: { hasPlan: boolean }) => app.hasPlan)
        .map((app: { id: string }) => app.id),
    ).toEqual(["claude-code", "codex"]);
    // An older program is not told to update for it: no update brings it.
    const older = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest?platform=windows",
      headers: { "user-agent": "archestra/0.5.12" },
    });
    expect(
      older.json().apps.find((app: { id: string }) => app.id === "chatgpt"),
    ).toMatchObject({ hasPlan: false, minProgramVersion: null });
  });

  test("lists the Macs it serves the app for: none for a release from before the app", async () => {
    const url = "/api/archestra-cli/connect-manifest?platform=macos";
    expect((await ctx.app.inject({ url })).json().appTargets).toEqual([]);

    await writeFile(path.join(downloadDir, "Archestra-darwin-x86_64.dmg"), "");
    expect((await ctx.app.inject({ url })).json().appTargets).toEqual([
      "darwin-x86_64",
    ]);

    await writeFile(path.join(downloadDir, "Archestra-darwin-arm64.dmg"), "");
    expect((await ctx.app.inject({ url })).json().appTargets).toEqual([
      "darwin-arm64",
      "darwin-x86_64",
    ]);
  });

  test("the platform is required", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest",
    });
    expect(response.statusCode).toBe(400);
  });
});
