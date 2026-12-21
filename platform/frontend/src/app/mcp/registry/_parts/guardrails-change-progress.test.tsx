import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import {
  useServerRulesDeletions,
  useServerRulesMoveProgress,
} from "@/lib/openappa-github-sync.query";
import {
  GuardrailsChangeProgress,
  GuardrailsDeletionsProgress,
} from "./guardrails-change-progress";

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/openappa-github-sync.query")
  >()),
  useServerRulesMoveProgress: vi.fn(),
  useServerRulesDeletions: vi.fn(),
}));

type Progress = NonNullable<
  ReturnType<typeof useServerRulesMoveProgress>["data"]
>;

const PULL = { number: 21, url: "https://github.com/acme/policies/pull/21" };

function progress(data: Progress | null) {
  vi.mocked(useServerRulesMoveProgress).mockReturnValue({
    data,
    isFetched: true,
  } as ReturnType<typeof useServerRulesMoveProgress>);
}

describe("GuardrailsChangeProgress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
  });

  it("says a rename's pull request is on its way, and shows its progress again", async () => {
    progress({
      state: "opened",
      pullRequest: PULL,
      change: { kind: "rename", from: "parcels", to: "parcels_eu" },
    });
    render(<GuardrailsChangeProgress catalogId="cat-1" server="parcels_eu" />);

    expect(screen.getByText("Guardrails rules are on their way")).toBeVisible();
    expect(
      screen.getByText(
        "Pull request #21 carries parcels_eu's Guardrails rules to its new name. It merges by itself once its checks pass.",
      ),
    ).toBeVisible();

    await userEvent.click(
      screen.getByRole("button", { name: "Show progress" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Renaming parcels to parcels_eu",
    });
    expect(dialog).toHaveTextContent("parcels renamed to parcels_eu");
    expect(dialog).toHaveTextContent("Pull request #21");
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
  });

  it("on a clone's pages, says the pull request that copies its source's rules to it is on its way, and shows its progress again", async () => {
    progress({
      state: "opened",
      pullRequest: PULL,
      change: { kind: "clone", from: "parcels", to: "parcels_copy" },
    });
    render(
      <GuardrailsChangeProgress catalogId="clone-1" server="parcels_copy" />,
    );
    expect(
      screen.getByText(
        "Pull request #21 copies parcels's Guardrails rules to parcels_copy. It merges by itself once its checks pass.",
      ),
    ).toBeVisible();

    await userEvent.click(
      screen.getByRole("button", { name: "Show progress" }),
    );
    const dialog = screen.getByRole("dialog", {
      name: "Cloning parcels as parcels_copy",
    });
    expect(dialog).toHaveTextContent("parcels_copy added");
    expect(dialog).toHaveTextContent("Pull request #21");
    expect(dialog).toHaveTextContent("Git sync applies it");
  });

  it("names where a move's rules go, and says nothing once Git sync has applied them", () => {
    progress({
      state: "merged",
      pullRequest: PULL,
      change: { kind: "move", from: "Main", to: "Launch" },
    });
    const view = render(
      <GuardrailsChangeProgress catalogId="cat-1" server="orders" />,
    );
    expect(
      screen.getByText("Pull request #21 merged. Git sync applies it next."),
    ).toBeVisible();

    progress({
      state: "applied",
      pullRequest: PULL,
      change: { kind: "move", from: "Main", to: "Launch" },
    });
    view.rerender(
      <GuardrailsChangeProgress catalogId="cat-1" server="orders" />,
    );
    expect(
      screen.queryByText("Guardrails rules are on their way"),
    ).not.toBeInTheDocument();
  });
});

describe("GuardrailsDeletionsProgress", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useFeature).mockReturnValue(true);
  });

  it("on the registry, says each deleted server's pull request that deletes its rules is on its way, and shows its progress again", async () => {
    const deleting = {
      state: "opened" as const,
      pullRequest: PULL,
      change: { kind: "delete" as const, from: "notes", to: "Launch" },
    };
    vi.mocked(useServerRulesDeletions).mockReturnValue({
      data: [{ catalogId: "gone-1", progress: deleting }],
    } as ReturnType<typeof useServerRulesDeletions>);
    progress(deleting);
    render(<GuardrailsDeletionsProgress />);

    expect(
      screen.getByText("notes's Guardrails rules are being deleted"),
    ).toBeVisible();
    expect(
      screen.getByText(
        "Pull request #21 deletes notes's Guardrails rules. It merges by itself once its checks pass.",
      ),
    ).toBeVisible();
    expect(vi.mocked(useServerRulesMoveProgress)).toHaveBeenCalledWith(
      expect.objectContaining({ catalogId: "gone-1" }),
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Show progress" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Deleting notes" });
    expect(dialog).toHaveTextContent("notes deleted");
    expect(dialog).toHaveTextContent("Pull request #21");
  });

  it("on the next registry, draws the same notice and progress with the kit", async () => {
    const deleting = {
      state: "opened" as const,
      pullRequest: PULL,
      held: "a required review is missing",
      change: { kind: "delete" as const, from: "notes", to: "Launch" },
    };
    vi.mocked(useServerRulesDeletions).mockReturnValue({
      data: [{ catalogId: "gone-1", progress: deleting }],
    } as ReturnType<typeof useServerRulesDeletions>);
    progress(deleting);
    render(<GuardrailsDeletionsProgress variant="kit" />);

    const notice = screen
      .getByText("notes's Guardrails rules are being deleted")
      .closest("[data-slot=notice]");
    expect(notice).toHaveAttribute("data-kit");
    expect(notice).toHaveTextContent(
      "Pull request #21 did not merge by itself: a required review is missing.",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Show progress" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Deleting notes" });
    expect(dialog).toHaveAttribute("data-kit");
    expect(dialog).toHaveTextContent("notes deleted");
    expect(dialog).toHaveTextContent(
      "The pull request did not merge by itself: a required review is missing.",
    );
  });

  it("on the next registry, leaves no row for a deletion that is no longer on its way", () => {
    const applied = {
      state: "applied" as const,
      pullRequest: PULL,
      change: { kind: "delete" as const, from: "notes", to: "Launch" },
    };
    vi.mocked(useServerRulesDeletions).mockReturnValue({
      data: [{ catalogId: "gone-1", progress: applied }],
    } as ReturnType<typeof useServerRulesDeletions>);
    progress(applied);
    const { container } = render(<GuardrailsDeletionsProgress variant="kit" />);
    expect(container.firstElementChild).toBeEmptyDOMElement();
    expect(container.firstElementChild).toHaveClass("empty:hidden");
  });

  it("shows nothing when no deletion's pull request is on its way", () => {
    vi.mocked(useServerRulesDeletions).mockReturnValue({
      data: [],
    } as unknown as ReturnType<typeof useServerRulesDeletions>);
    const { container } = render(<GuardrailsDeletionsProgress />);
    expect(container).toBeEmptyDOMElement();
  });
});
