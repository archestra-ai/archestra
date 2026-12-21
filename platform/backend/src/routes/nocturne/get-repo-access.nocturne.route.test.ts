import { GithubAppConfigModel } from "@/models";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("GET /api/nocturne/settings/repo-access", () => {
  const ctx = useNocturneTestApp();

  const get = (user: { id: string }, url: string) =>
    ctx.app.inject({ method: "GET", url, headers: ctx.as(user) });

  test("only admins read it; the settings every member reads leave it out", async () => {
    const app = await GithubAppConfigModel.create({
      organizationId: ctx.organizationId,
      name: "Reader",
      appId: "1",
      installationId: "2",
    });
    await NocturneSettingsModel.putRepoAccess({
      organizationId: ctx.organizationId,
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });

    const admin = await get(ctx.admin, "/api/nocturne/settings/repo-access");
    const member = await get(ctx.member, "/api/nocturne/settings/repo-access");
    const editor = await get(ctx.alice, "/api/nocturne/settings/repo-access");
    const settings = await get(ctx.member, "/api/nocturne/settings");

    expect(admin.statusCode, admin.body).toBe(200);
    expect(admin.json()).toEqual({
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });
    expect(member.statusCode).toBe(403);
    expect(editor.statusCode).toBe(403);
    expect(settings.statusCode, settings.body).toBe(200);
    expect(settings.json()).not.toHaveProperty("githubAppConfigId");
    expect(settings.json()).not.toHaveProperty("repoAllowlist");
  });

  test("reads public repositories only, with any repository, before it is set", async () => {
    const response = await get(ctx.admin, "/api/nocturne/settings/repo-access");

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      githubAppConfigId: null,
      repoAllowlist: null,
    });
  });
});
