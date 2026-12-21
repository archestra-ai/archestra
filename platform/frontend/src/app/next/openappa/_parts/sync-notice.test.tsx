import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import { SyncNotice } from "./sync-notice";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", () => ({
  useAppaGithubSync: vi.fn(),
}));
vi.mock("@/app/openappa/_parts/finish-setup-dialog", async (original) => ({
  ...(await original<
    typeof import("@/app/openappa/_parts/finish-setup-dialog")
  >()),
  useFinishSetupPieces: () => null,
}));
vi.mock(
  "@/app/openappa/_parts/github-managed-policy-notice",
  async (original) => ({
    ...(await original<
      typeof import("@/app/openappa/_parts/github-managed-policy-notice")
    >()),
    useSyncFailureShown: () => false,
  }),
);

const PULL = { number: 18, url: "https://github.com/example/policies/pull/18" };

function sync(environmentFolders: object | undefined) {
  vi.mocked(useAppaGithubSync).mockReturnValue({
    data: {
      enabled: true,
      githubWebUrl: "https://github.com",
      provider: "github",
      source: { repo: "example/policies", ref: "main", path: "appa.toml" },
      ...(environmentFolders ? { environmentFolders } : {}),
    },
  } as unknown as ReturnType<typeof useAppaGithubSync>);
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useFeature).mockImplementation(
    ((flag: string) => flag === "openappaEnabled") as never,
  );
});

describe("SyncNotice", () => {
  it("shows the environments' folders pull request on a healthy sync, with its progress", async () => {
    sync({
      state: "pull_open",
      changes: [],
      pull: PULL,
      autoMerge: true,
      checkedAt: "2026-12-15T10:00:00.000Z",
    });
    const user = userEvent.setup();
    render(<SyncNotice />);
    expect(
      screen.getByText("Environments' guardrails are updating"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Pull request #18 on the policy repository merges by itself once its checks pass.",
      ),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show progress" }));
    expect(
      screen.getByRole("dialog", {
        name: "Environments' folders on the policy repository",
      }),
    ).toHaveTextContent("#18");
  });

  it("stays under the repository's notice where the page shows a healthy sync", () => {
    sync({
      state: "pull_open",
      changes: [],
      pull: PULL,
      autoMerge: true,
      checkedAt: "2026-12-15T10:00:00.000Z",
    });
    render(<SyncNotice healthy />);
    expect(screen.getByText("Managed in GitHub")).toBeVisible();
    expect(
      screen.getByText("Environments' guardrails are updating"),
    ).toBeVisible();
  });

  it("leaves nothing on the page when the sync is fine and the folders are in line", () => {
    sync({
      state: "current",
      changes: [],
      autoMerge: true,
      checkedAt: "2026-12-15T10:00:00.000Z",
    });
    const { container } = render(<SyncNotice />);
    expect(container.firstElementChild).toBeEmptyDOMElement();
    expect(
      screen.queryByText("Environments' guardrails are updating"),
    ).toBeNull();
  });
});
