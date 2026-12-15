import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import { useServerRulesMoveProgress } from "@/lib/openappa-github-sync.query";
import { GuardrailsChangeProgress } from "./guardrails-change-progress";

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/openappa-github-sync.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/openappa-github-sync.query")
  >()),
  useServerRulesMoveProgress: vi.fn(),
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
