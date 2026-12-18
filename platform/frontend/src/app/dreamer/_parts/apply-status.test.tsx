import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppName } from "@/lib/hooks/use-app-name";
import { ApplyStatus } from "./apply-status";
import type { DreamerProposal } from "./dreamer.query";

vi.mock("sonner");
vi.mock("@/lib/hooks/use-app-name");

type Variant = "row" | "detail";

function renderStatus(
  fields: Pick<DreamerProposal, "sink" | "apply">,
  variant: Variant,
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ApplyStatus proposal={proposal(fields)} variant={variant} />
    </QueryClientProvider>,
  );
}

function buttonNames(): string[] {
  return screen
    .queryAllByRole("button")
    .map((button) => button.textContent ?? "");
}

describe("ApplyStatus", () => {
  let post: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    post = vi.spyOn(archestraApiClient, "post").mockResolvedValue({
      data: null,
      error: undefined,
    } as never);
  });

  const cases: {
    name: string;
    fields: Pick<DreamerProposal, "sink" | "apply">;
    buttons: Record<Variant, string[]>;
    /** The button whose click is checked, and the endpoint it posts to. */
    click?: { button: string; path: "apply" | "undo" };
  }[] = [
    {
      name: "not applied, a pull request",
      fields: { sink: "pull_request", apply: null },
      buttons: { row: ["Apply"], detail: ["Open pull request"] },
      click: { button: "Apply", path: "apply" },
    },
    {
      name: "not applied, on the computer",
      fields: { sink: "archestra_cli", apply: null },
      buttons: { row: ["Apply"], detail: ["Apply on my computer"] },
      click: { button: "Apply on my computer", path: "apply" },
    },
    {
      name: "not applied, no Sink takes it",
      fields: { sink: null, apply: null },
      buttons: { row: [], detail: [] },
    },
    {
      name: "applied on the computer",
      fields: { sink: "archestra_cli", apply: apply("archestra_cli", "done") },
      buttons: { row: ["Undo"], detail: ["Undo"] },
      click: { button: "Undo", path: "undo" },
    },
    {
      name: "applied on the computer, the undo failed",
      fields: {
        sink: "archestra_cli",
        apply: { ...apply("archestra_cli", "done"), error: "disk full" },
      },
      buttons: { row: ["Undo"], detail: ["Try again"] },
      click: { button: "Try again", path: "undo" },
    },
    {
      name: "applied on the computer, superseded since",
      fields: { sink: null, apply: apply("archestra_cli", "done") },
      buttons: { row: [], detail: [] },
    },
    {
      name: "failed, a Sink still takes it",
      fields: { sink: "pull_request", apply: apply("pull_request", "failed") },
      buttons: { row: ["Try again"], detail: ["Try again"] },
      click: { button: "Try again", path: "apply" },
    },
    {
      name: "failed, no Sink takes it any more",
      fields: { sink: null, apply: apply("pull_request", "failed") },
      buttons: { row: [], detail: [] },
    },
    {
      name: "waiting for the computer",
      fields: {
        sink: "archestra_cli",
        apply: apply("archestra_cli", "running"),
      },
      buttons: { row: [], detail: [] },
    },
  ];

  for (const variant of ["row", "detail"] as const) {
    for (const { name, fields, buttons, click } of cases) {
      it(`${variant}: ${name}`, async () => {
        renderStatus(fields, variant);
        expect(buttonNames()).toEqual(buttons[variant]);
        if (!click || !buttons[variant].includes(click.button)) return;

        fireEvent.click(screen.getByRole("button", { name: click.button }));
        await waitFor(() =>
          expect(post).toHaveBeenCalledWith(
            expect.objectContaining({
              url: `/api/dreamer/proposals/p-1/${click.path}`,
            }),
          ),
        );
      });
    }
  }

  it("links an opened pull request by its repo and number", () => {
    const opened = {
      sink: null,
      apply: {
        ...apply("pull_request", "done"),
        url: "https://github.com/acme/tools/pull/7",
      },
    } as const;
    for (const variant of ["row", "detail"] as const) {
      const { unmount } = renderStatus(opened, variant);
      expect(
        screen.getByRole("link", { name: "acme/tools#7" }),
      ).toHaveAttribute("href", "https://github.com/acme/tools/pull/7");
      unmount();
    }
  });

  it("says Failed in a row for a pull request that never got its link", () => {
    renderStatus({ sink: null, apply: apply("pull_request", "done") }, "row");
    expect(screen.getByText("Failed")).toBeInTheDocument();
  });
});

// === internal ===

type DreamerApply = NonNullable<DreamerProposal["apply"]>;

function apply(
  sink: DreamerApply["sink"],
  state: DreamerApply["state"],
): DreamerApply {
  return {
    sink,
    state,
    url: null,
    error: null,
    createdAt: "2026-12-16T00:00:00Z",
    updatedAt: "2026-12-16T00:00:00Z",
  };
}

function proposal(
  fields: Pick<DreamerProposal, "sink" | "apply">,
): DreamerProposal {
  return {
    id: "p-1",
    runId: "r-1",
    changeKind: "rule",
    scope: "team",
    repo: null,
    target: "AGENTS.md",
    body: {
      rationale: "People asked before every push.",
      to: { scope: "team", path: "AGENTS.md", destination: "AGENTS.md" },
      edits: [{ old: "", new: "- Ask before pushing.\n" }],
      grounding: [],
      weight: 1,
      budget: 20,
      fit: { changed_lines: 1, positive_net: 1 },
      new_skill: null,
    },
    supportPieces: 1,
    corpusPieces: 10,
    peopleCount: 1,
    label: null,
    ...fields,
  };
}
