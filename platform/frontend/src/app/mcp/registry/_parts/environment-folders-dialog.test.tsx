import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import { useAppaGithubSync } from "@/lib/openappa-github-sync.query";
import {
  EnvironmentFoldersDialog,
  EnvironmentFoldersProgress,
} from "./environment-folders-dialog";

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", () => ({
  useAppaGithubSync: vi.fn(),
}));

const PULL = { number: 18, url: "https://github.com/acme/policies/pull/18" };
const OPEN = {
  state: "pull_open" as const,
  changes: ["Creates environments/review for the Review environment."],
  pull: PULL,
  autoMerge: true,
  checkedAt: "2026-12-15T10:00:00.000Z",
};

function folders(environmentFolders: object | undefined) {
  vi.mocked(useAppaGithubSync).mockReturnValue({
    data: environmentFolders ? { environmentFolders } : undefined,
  } as ReturnType<typeof useAppaGithubSync>);
}

describe("EnvironmentFoldersDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
  });

  it("follows the folders' pull request once the environment is created, and only its own button closes it", async () => {
    folders(OPEN);
    const onDone = vi.fn();
    const user = userEvent.setup();
    render(
      <EnvironmentFoldersDialog
        open
        name="Review"
        preview={{
          delivery: "pull_request",
          outcome: "moves",
          changes: OPEN.changes,
          documents: [],
        }}
        run={{ state: "saved", before: "2026-12-15T09:00:00.000Z" }}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDone={onDone}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Creating Review" });
    expect(dialog).toHaveTextContent("Review created");
    expect(dialog).toHaveTextContent("#18");
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(dialog).toHaveTextContent(
      "You can close this window. Environment guardrails keep updating in the background.",
    );
    await user.keyboard("{Escape}");
    expect(onDone).not.toHaveBeenCalled();
    const close = within(dialog)
      .getAllByRole("button", { name: "Close" })
      .find((button) => !button.querySelector(".sr-only"));
    if (!close) throw new Error("The dialog has no Close button in its footer");
    await user.click(close);
    expect(onDone).toHaveBeenCalledOnce();
  });
});

describe("EnvironmentFoldersProgress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
  });

  it("says the folders' pull request is open above the environments, and shows its progress again", async () => {
    folders(OPEN);
    const user = userEvent.setup();
    render(<EnvironmentFoldersProgress />);
    expect(
      screen.getByText("Environments' guardrails are updating"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Pull request #18 on the policy repository merges by itself once its checks pass.",
      ),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Show progress" }));
    const dialog = screen.getByRole("dialog", {
      name: "Environments' folders on the policy repository",
    });
    expect(dialog).toHaveTextContent("#18");
  });

  it("says nothing once the folders are in line, or without Guardrails", () => {
    folders({ ...OPEN, state: "current", pull: undefined });
    const { container, rerender } = render(<EnvironmentFoldersProgress />);
    expect(container).toBeEmptyDOMElement();
    folders(OPEN);
    vi.mocked(useFeature).mockReturnValue(false);
    rerender(<EnvironmentFoldersProgress />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("kit variant, for the next pages", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
  });

  it("asks before a rename, with the kit's dialog and buttons", async () => {
    folders(OPEN);
    const onConfirm = vi.fn();
    const onCancel = vi.fn();
    const user = userEvent.setup();
    render(
      <EnvironmentFoldersDialog
        open
        variant="kit"
        from="Public"
        name="Public tools"
        preview={{
          delivery: "pull_request",
          outcome: "moves",
          changes: [
            "Renames environments/public to environments/public-tools.",
          ],
          documents: [],
        }}
        run={{ state: "idle" }}
        onCancel={onCancel}
        onConfirm={onConfirm}
        onDone={vi.fn()}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Rename Public to Public tools?",
    });
    expect(dialog).toHaveAttribute("data-kit");
    expect(dialog).toHaveTextContent(
      "Renames environments/public to environments/public-tools.",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Rename environment" }),
    );
    expect(onConfirm).toHaveBeenCalledOnce();
    // Before it is confirmed, Escape cancels it.
    await user.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it("follows the pull request once saved, and Escape leaves it open", async () => {
    folders(OPEN);
    const onDone = vi.fn();
    const user = userEvent.setup();
    render(
      <EnvironmentFoldersDialog
        open
        variant="kit"
        name="Review"
        preview={undefined}
        run={{ state: "saved", before: "2026-12-15T09:00:00.000Z" }}
        onCancel={vi.fn()}
        onConfirm={vi.fn()}
        onDone={onDone}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Creating Review" });
    expect(dialog).toHaveTextContent("Review created");
    expect(dialog).toHaveTextContent("#18");
    await user.keyboard("{Escape}");
    expect(onDone).not.toHaveBeenCalled();
  });

  it("draws the notice above the environments with the kit", () => {
    folders(OPEN);
    render(<EnvironmentFoldersProgress variant="kit" />);
    expect(
      screen
        .getByText("Environments' guardrails are updating")
        .closest("[data-slot=notice]"),
    ).toHaveAttribute("data-kit");
  });
});
