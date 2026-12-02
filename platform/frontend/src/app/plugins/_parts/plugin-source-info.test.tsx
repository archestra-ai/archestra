import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { PluginSourceInfo } from "./plugin-source-info";

describe("PluginSourceInfo", () => {
  it("exposes a pending update and scheduled sync through keyboard focus", async () => {
    const user = userEvent.setup();
    renderInfo({ pendingSourceSha: "new-commit", githubSyncInterval: "1h" });

    await user.tab();

    expect(
      screen.getByRole("button", { name: "GitHub source: update available" }),
    ).toHaveFocus();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Synced every hour from GitHub");
    expect(tooltip).toHaveTextContent(
      "Update available. A new source commit is waiting for review",
    );
    expect(tooltip).toHaveTextContent("example/policy-plugin");
  });

  it("names GitLab and its host for a plugin synced from gitlab.com", async () => {
    const user = userEvent.setup();
    renderInfo({ sourceProvider: "gitlab", githubSyncInterval: "1d" });

    await user.hover(
      screen.getByRole("button", { name: "GitLab source details" }),
    );

    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("gitlab.com/example/policy-plugin");
    expect(tooltip).toHaveTextContent("Synced once a day from GitLab");
    expect(tooltip).not.toHaveTextContent("GitHub");
  });
});

function renderInfo(
  overrides: Partial<Parameters<typeof PluginSourceInfo>[0]["plugin"]> = {},
) {
  return render(
    <PluginSourceInfo
      plugin={{
        sourceKind: "github",
        sourceRepo: "example/policy-plugin",
        sourceMarketplaceRepo: null,
        sourceProvider: "github",
        sourceOrigin: null,
        githubSyncInterval: null,
        lastSyncedAt: null,
        pendingSourceSha: null,
        fileCount: 13,
        updatedAt: "2026-08-23T18:00:00.000Z",
        ...overrides,
      }}
    />,
  );
}
