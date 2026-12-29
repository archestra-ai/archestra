import { GithubAppConfigModel } from "@/models";
import AuditLogModel from "@/models/audit-log";
import GithubPatModel from "@/models/github-pat";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { describe, expect, test, vi } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("PUT /api/nocturne/settings/repo-access", () => {
  const ctx = useNocturneTestApp();

  const put = (user: { id: string }, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/nocturne/settings/repo-access",
      headers: ctx.as(user),
      payload,
    });

  const read = async () => {
    const row = await NocturneSettingsModel.find(ctx.organizationId);
    return {
      githubAppConfigId: row?.githubAppConfigId ?? null,
      repoAllowlist: row?.repoAllowlist ?? null,
    };
  };

  const makeApp = (organizationId: string, name = "Reader") =>
    GithubAppConfigModel.create({
      organizationId,
      name,
      appId: "1",
      installationId: "2",
    });

  test("an admin sets the App and the allowlist, stored canonical", async () => {
    const app = await makeApp(ctx.organizationId);

    const response = await put(ctx.admin, {
      githubAppConfigId: app.id,
      repoAllowlist: [
        "github.com/Acme/API",
        "git@github.com:acme/api.git",
        "github.com/acme/API.GIT",
        " https://github.com/acme/web ",
      ],
    });

    expect(response.statusCode, response.body).toBe(200);
    const expected = {
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api", "github.com/acme/web"],
    };
    expect(response.json()).toEqual(expected);
    expect(await read()).toEqual(expected);
    await vi.waitFor(async () => {
      const rows = await AuditLogModel.findPaginated({
        organizationId: ctx.organizationId,
        limit: 20,
        offset: 0,
      });
      expect(
        rows.data.some(
          (row) =>
            row.action === "organization.nocturne_settings_updated" &&
            row.resourceId === ctx.organizationId &&
            row.after?.githubAppConfigId === app.id,
        ),
      ).toBe(true);
    });
  });

  test("an empty allowlist stays deny-all, apart from none", async () => {
    const app = await makeApp(ctx.organizationId);

    const response = await put(ctx.admin, {
      githubAppConfigId: app.id,
      repoAllowlist: [],
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(await read()).toEqual({
      githubAppConfigId: app.id,
      repoAllowlist: [],
    });
  });

  test("members and editors may neither set nor clear it", async () => {
    const app = await makeApp(ctx.organizationId);
    await NocturneSettingsModel.putRepoAccess({
      organizationId: ctx.organizationId,
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });

    for (const user of [ctx.member, ctx.alice]) {
      const clear = await put(user, {
        githubAppConfigId: null,
        repoAllowlist: null,
      });
      expect(clear.statusCode, clear.body).toBe(403);
    }
    expect(await read()).toEqual({
      githubAppConfigId: app.id,
      repoAllowlist: ["github.com/acme/api"],
    });
  });

  test("an admin may choose a GitHub token instead of an App", async () => {
    const token = await GithubPatModel.create({
      organizationId: ctx.organizationId,
      name: "Token",
    });

    const response = await put(ctx.admin, {
      githubAppConfigId: token.id,
      repoAllowlist: ["github.com/acme/api"],
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(await read()).toEqual({
      githubAppConfigId: token.id,
      repoAllowlist: ["github.com/acme/api"],
    });
  });

  test("refuses another organization's App or token, and a name that is no repository", async ({
    makeOrganization,
  }) => {
    const elsewhereId = (await makeOrganization()).id;
    const elsewhere = await makeApp(elsewhereId);
    const elsewhereToken = await GithubPatModel.create({
      organizationId: elsewhereId,
      name: "Token",
    });

    const responses = [
      await put(ctx.admin, {
        githubAppConfigId: elsewhere.id,
        repoAllowlist: null,
      }),
      await put(ctx.admin, {
        githubAppConfigId: elsewhereToken.id,
        repoAllowlist: null,
      }),
      await put(ctx.admin, {
        githubAppConfigId: null,
        repoAllowlist: ["github.com/acme/api", "api"],
      }),
    ];

    for (const response of responses) {
      expect(response.statusCode, response.body).toBe(400);
    }
    expect(await NocturneSettingsModel.find(ctx.organizationId)).toBeNull();
  });
});
