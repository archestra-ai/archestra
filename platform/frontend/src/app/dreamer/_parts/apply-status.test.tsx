import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppName } from "@/lib/hooks/use-app-name";
import { ApplyStatus } from "./apply-status";
import { type DreamerProposal, waitsForComputer } from "./dreamer.query";

vi.mock("sonner");
vi.mock("@/lib/hooks/use-app-name");

type Variant = "row" | "detail";

type Fields = Pick<DreamerProposal, "sink" | "apply"> &
  Partial<Pick<DreamerProposal, "fromViewer">>;

/** The proposal's apply as `fields` has it; the viewer's own unless told. */
function renderStatus(fields: Fields, variant: Variant) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ApplyStatus
        proposal={{ id: "p-1", fromViewer: true, ...fields }}
        variant={variant}
      />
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
    fields: Fields;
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
      fields: { sink: "archestra_cli", apply: onComputer("done") },
      buttons: { row: ["Undo"], detail: ["Undo"] },
      click: { button: "Undo", path: "undo" },
    },
    {
      name: "applied on the computer, the undo failed",
      fields: {
        sink: "archestra_cli",
        apply: { ...onComputer("done"), error: "disk full" },
      },
      buttons: { row: ["Undo"], detail: ["Try again"] },
      click: { button: "Try again", path: "undo" },
    },
    {
      name: "applied on the computer, superseded since",
      fields: { sink: null, apply: onComputer("done") },
      buttons: { row: [], detail: [] },
    },
    {
      name: "failed, a Sink still takes it",
      fields: { sink: "pull_request", apply: pullRequest("failed") },
      buttons: { row: ["Try again"], detail: ["Try again"] },
      click: { button: "Try again", path: "apply" },
    },
    {
      name: "failed, no Sink takes it any more",
      fields: { sink: null, apply: pullRequest("failed") },
      buttons: { row: [], detail: [] },
    },
    {
      name: "not applied, on another person's computer",
      fields: { sink: "archestra_cli", apply: null, fromViewer: false },
      buttons: { row: [], detail: [] },
    },
    {
      name: "applied on another person's computer",
      fields: {
        sink: "archestra_cli",
        apply: onComputer("done"),
        fromViewer: false,
      },
      buttons: { row: [], detail: [] },
    },
    {
      name: "failed on another person's computer",
      fields: {
        sink: "archestra_cli",
        apply: onComputer("failed"),
        fromViewer: false,
      },
      buttons: { row: [], detail: [] },
    },
    {
      name: "not applied, a pull request of other people's sessions",
      fields: { sink: "pull_request", apply: null, fromViewer: false },
      buttons: { row: ["Apply"], detail: ["Open pull request"] },
      click: { button: "Apply", path: "apply" },
    },
    {
      name: "waiting for the computer",
      fields: {
        sink: "archestra_cli",
        apply: onComputer("running"),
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

  it("a computer's apply superseded while it waited neither waits nor polls", () => {
    const waiting = {
      sink: "archestra_cli",
      apply: onComputer("running"),
    } as const;
    const superseded = { sink: null, apply: onComputer("running") } as const;
    expect(waitsForComputer(waiting)).toBe(true);
    expect(waitsForComputer(superseded)).toBe(false);
    expect(waitsForComputer({ sink: null, apply: onComputer("undoing") })).toBe(
      false,
    );
    for (const variant of ["row", "detail"] as const) {
      const shown = renderStatus(waiting, variant);
      expect(shown.container).not.toBeEmptyDOMElement();
      shown.unmount();
      const gone = renderStatus(superseded, variant);
      expect(gone.container).toBeEmptyDOMElement();
      gone.unmount();
    }
  });

  it("links an opened pull request by its repo and number", () => {
    const opened = {
      sink: null,
      apply: {
        ...APPLY_FIELDS,
        sink: "pull_request",
        state: "done",
        url: "https://github.com/acme/tools/pull/7",
        pullRequestState: "open",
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

  it("says when the pull request was merged or closed", () => {
    const shown = {
      row: { open: null, merged: "Merged", closed: "Closed" },
      detail: {
        open: "Pull request opened:",
        merged: "Pull request merged:",
        closed: "Pull request closed:",
      },
    } as const;
    for (const variant of ["row", "detail"] as const) {
      for (const state of ["open", "merged", "closed"] as const) {
        const { unmount } = renderStatus(
          {
            sink: null,
            apply: {
              ...APPLY_FIELDS,
              sink: "pull_request",
              state: "done",
              url: "https://github.com/acme/tools/pull/7",
              pullRequestState: state,
            },
          },
          variant,
        );
        const label = shown[variant][state];
        for (const other of ["Merged", "Closed"]) {
          if (other !== label) {
            expect(screen.queryByText(other)).not.toBeInTheDocument();
          }
        }
        if (label) expect(screen.getByText(label)).toBeInTheDocument();
        unmount();
      }
    }
  });
});

// === internal ===

type DreamerApply = NonNullable<DreamerProposal["apply"]>;

const APPLY_FIELDS = {
  error: null,
  createdAt: "2026-12-16T00:00:00Z",
  updatedAt: "2026-12-16T00:00:00Z",
};

function onComputer(
  state: Extract<DreamerApply, { sink: "archestra_cli" }>["state"],
): DreamerApply {
  return {
    ...APPLY_FIELDS,
    sink: "archestra_cli",
    state,
    url: null,
    pullRequestState: null,
  };
}

function pullRequest(state: "running" | "failed"): DreamerApply {
  return {
    ...APPLY_FIELDS,
    sink: "pull_request",
    state,
    url: null,
    pullRequestState: null,
  };
}
