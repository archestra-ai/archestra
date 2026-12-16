import { describe, expect, test } from "vitest";
import {
  programChanges,
  type RequestedApp,
  rowStart,
  rowStartsFrom,
  rowStatus,
  shownRequestApps,
} from "./program-request.utils";

describe("rowStart", () => {
  test("an app without an earlier setup starts from the Connect page defaults", () => {
    // Cursor keeps its own models unless someone routes them.
    expect(rowStart(app("cursor")).exclude).toEqual(["proxy"]);
    expect(rowStart(app("claude-code")).exclude).toEqual([]);
  });

  test("an earlier setup's lists stay as they were: a default list stays open", () => {
    const start = rowStart(
      app("claude-code", {
        provider: "anthropic",
        model: "claude-sonnet",
        includeSkills: true,
        skillIds: null,
        pluginIds: ["plugin-1"],
      }),
    );
    expect(start).toEqual({
      exclude: [],
      preset: {
        model: { provider: "anthropic", id: "claude-sonnet" },
        skillIds: null,
        pluginIds: ["plugin-1"],
      },
      gatewayId: "gw-earlier",
      provider: "anthropic",
      pluginSlugs: null,
    });
  });

  test("the Connect page's choices win over the earlier setup's", () => {
    const start = rowStart({
      ...app("claude-code", {
        provider: "anthropic",
        model: "claude-sonnet",
        includeSkills: false,
        pluginIds: [],
      }),
      // Skills turned on, the LLM proxy left out, and one plugin kept.
      fromPage: {
        exclude: ["proxy"],
        gateway: "gw-page",
        plugins: ["review"],
      },
    });
    expect(start).toMatchObject({
      exclude: ["proxy"],
      gatewayId: "gw-page",
      pluginSlugs: ["review"],
      preset: { pluginIds: null },
    });
    // A page that left out nothing gets everything, whatever the setup had.
    expect(
      rowStart({
        ...app("claude-code", { includeSkills: false, pluginIds: [] }),
        fromPage: { exclude: [], gateway: null, plugins: null },
      }),
    ).toMatchObject({
      exclude: [],
      gatewayId: "gw-earlier",
      pluginSlugs: null,
    });
  });

  test("the parts the program asks for start from the earlier setup", () => {
    // The person turned the LLM proxy on in the terminal; skills stay off.
    const start = rowStart({
      ...app("claude-code", {
        provider: null,
        model: null,
        includeSkills: false,
        skillIds: null,
        pluginIds: ["plugin-1"],
      }),
      fromProgram: { exclude: ["skills"] },
    });
    expect(start).toEqual({
      exclude: ["skills"],
      // The proxy was off: nothing of it was picked before.
      preset: { model: null, skillIds: null, pluginIds: ["plugin-1"] },
      gatewayId: "gw-earlier",
      provider: null,
      pluginSlugs: null,
    });
    // The Connect page's choices win.
    expect(
      rowStart({
        ...app("claude-code", { includeSkills: false }),
        fromPage: { exclude: [], gateway: null, plugins: null },
        fromProgram: { exclude: ["skills", "proxy"] },
      }).exclude,
    ).toEqual([]);
  });
});

test("a current app shows only when its setup was revoked or the page chose other parts", () => {
  const apps = [
    { ...app("codex"), mode: "current" as const },
    {
      ...app("claude-code"),
      mode: "current" as const,
      revokedInArchestra: true,
    },
    app("cursor"),
    // A click on the Connect page asked for other parts than the kept setup.
    {
      ...app("opencode"),
      mode: "current" as const,
      fromPage: { exclude: ["proxy" as const], gateway: null, plugins: null },
    },
  ];
  expect(shownRequestApps(apps).map((shown) => shown.clientId)).toEqual([
    "claude-code",
    "cursor",
    "opencode",
  ]);
});

test("a connected app the page chose other parts for says so", () => {
  const chosen = {
    ...app("claude-code"),
    mode: "current" as const,
    fromPage: { exclude: ["proxy" as const], gateway: null, plugins: null },
  };
  expect(rowStatus(chosen, "Claude Code")).toBe("Connected");
  expect(
    rowStartsFrom({
      app: chosen,
      label: "Claude Code",
      deviceName: null,
      appName: "Archestra",
    }),
  ).toBe("Starts from your choices on the Connect page.");
});

test("on Windows the details name the paths as Windows writes them", () => {
  const changes = programChanges({
    clientId: "claude-code",
    label: "Claude Code",
    platform: "windows",
    deviceName: null,
  });
  expect(changes.lead).toBe("Archestra may change these on that computer:");
  expect(changes.items.map((item) => item.text)).toEqual([
    "~\\.claude.json",
    "~\\.claude\\settings.json",
    "~\\.claude\\plugins\\",
    "~\\.archestra\\",
    "Your PowerShell profiles",
  ]);
});

test("Codex's changes name its folder, and say where CODEX_HOME moves it", () => {
  const changes = programChanges({
    clientId: "codex",
    label: "Codex",
    platform: "macos",
    deviceName: "laptop",
  });
  expect(changes.items.map((item) => item.text)).toEqual([
    "~/.codex/config.toml",
    "~/.codex/.tmp/",
    "~/.codex/plugins/",
    "~/.archestra/",
    "Your bash and zsh profiles",
  ]);
  expect(changes.note).toBe(
    "If CODEX_HOME is set on laptop, Codex's files are in that folder instead.",
  );
});

/** An earlier setup's fields; the server sends a null provider too. */
type EarlierSetup = Partial<
  Omit<NonNullable<RequestedApp["previous"]>, "provider"> & {
    provider: NonNullable<RequestedApp["previous"]>["provider"] | null;
  }
>;

function app(
  clientId: RequestedApp["clientId"],
  previous?: EarlierSetup,
): RequestedApp {
  return {
    clientId,
    mode: previous ? "update" : "new",
    previous: previous
      ? ({
          setupId: "0f5b8f3a-1111-4c6d-8e7f-9a0b1c2d3e4f",
          source: "receipt",
          mcpGatewayId: "gw-earlier",
          provider: null,
          proxyAuth: "provider-key",
          model: null,
          baseUrl: "http://localhost:9000/v1",
          includeSkills: true,
          skillIds: null,
          pluginIds: null,
          ...previous,
        } as RequestedApp["previous"])
      : null,
    fromPage: null,
    revokedInArchestra: false,
  };
}
