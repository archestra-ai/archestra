import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAppName } from "@/lib/hooks/use-app-name";
import { ApplyStatus } from "./apply-status";
import { type NocturneProposal, waitsForComputer } from "./nocturne.query";

vi.mock("sonner");
vi.mock("@/lib/hooks/use-app-name");

type Fields = Pick<NocturneProposal, "sink" | "apply"> &
  Partial<Pick<NocturneProposal, "fromViewer">>;

/** The proposal's apply as `fields` has it; the viewer's own unless told. */
function renderStatus(fields: Fields) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <ApplyStatus proposal={{ id: "p-1", fromViewer: true, ...fields }} />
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

  it.each([
    [
      "a pull request",
      { sink: "pull_request", apply: null },
      ["Open pull request"],
      "apply",
    ],
    [
      "the computer",
      { sink: "archestra_cli", apply: null },
      ["Apply on my computer"],
      "apply",
    ],
    [
      "a pull request of other people's sessions",
      { sink: "pull_request", apply: null, fromViewer: false },
      ["Open pull request"],
      "apply",
    ],
    [
      "applied on the computer",
      { sink: "archestra_cli", apply: onComputer("done") },
      ["Undo"],
      "undo",
    ],
    [
      "the undo failed",
      {
        sink: "archestra_cli",
        apply: { ...onComputer("done"), error: "disk full" },
      },
      ["Try again"],
      "undo",
    ],
    [
      "failed, a Sink still takes it",
      { sink: "pull_request", apply: pullRequest("failed") },
      ["Try again"],
      "apply",
    ],
  ] as const)(
    "%s offers its button, which posts to the endpoint",
    async (_name, fields, names, endpoint) => {
      renderStatus(fields);
      expect(buttonNames()).toEqual(names);
      fireEvent.click(screen.getByRole("button"));
      await waitFor(() =>
        expect(post).toHaveBeenCalledWith(
          expect.objectContaining({
            url: `/api/nocturne/proposals/p-1/${endpoint}`,
          }),
        ),
      );
    },
  );

  it.each([
    ["not applied, no Sink takes it", { sink: null, apply: null }],
    ["applied, superseded since", { sink: null, apply: onComputer("done") }],
    [
      "failed, no Sink takes it any more",
      { sink: null, apply: pullRequest("failed") },
    ],
    [
      "waiting for the computer",
      { sink: "archestra_cli", apply: onComputer("running") },
    ],
    [
      "not applied, on another person's computer",
      { sink: "archestra_cli", apply: null, fromViewer: false },
    ],
    [
      "applied on another person's computer",
      { sink: "archestra_cli", apply: onComputer("done"), fromViewer: false },
    ],
    [
      "failed on another person's computer",
      { sink: "archestra_cli", apply: onComputer("failed"), fromViewer: false },
    ],
  ] as const)("%s offers no button", (_name, fields) => {
    renderStatus(fields);
    expect(buttonNames()).toEqual([]);
  });

  it("a computer's apply or undo superseded while it waited stops polling but stays shown, with no action", () => {
    expect(
      waitsForComputer({ sink: "archestra_cli", apply: onComputer("running") }),
    ).toBe(true);
    for (const state of ["running", "undoing"] as const) {
      const superseded = { sink: null, apply: onComputer(state) } as const;
      expect(waitsForComputer(superseded)).toBe(false);
      const applied = renderStatus({ sink: null, apply: onComputer("done") });
      const appliedHtml = applied.container.innerHTML;
      applied.unmount();
      const shown = renderStatus(superseded);
      expect(shown.container).not.toBeEmptyDOMElement();
      expect(shown.container.innerHTML).not.toEqual(appliedHtml);
      expect(buttonNames()).toEqual([]);
      shown.unmount();
    }
  });

  it.each([
    ["open", "Pull request opened:"],
    ["merged", "Pull request merged:"],
    ["closed", "Pull request closed:"],
  ] as const)(
    "an opened pull request, %s, links by repo and number",
    (pullRequestState, label) => {
      renderStatus({
        sink: null,
        apply: {
          ...APPLY_FIELDS,
          sink: "pull_request",
          state: "done",
          url: "https://github.com/acme/tools/pull/7",
          pullRequestState,
        },
      });
      expect(
        screen.getByRole("link", { name: "acme/tools#7" }),
      ).toHaveAttribute("href", "https://github.com/acme/tools/pull/7");
      expect(screen.getByText(label)).toBeInTheDocument();
    },
  );
});

// === internal ===

type NocturneApply = NonNullable<NocturneProposal["apply"]>;

const APPLY_FIELDS = {
  error: null,
  createdAt: "2026-12-16T00:00:00Z",
  updatedAt: "2026-12-16T00:00:00Z",
};

function onComputer(
  state: Extract<NocturneApply, { sink: "archestra_cli" }>["state"],
): NocturneApply {
  return {
    ...APPLY_FIELDS,
    sink: "archestra_cli",
    state,
    url: null,
    pullRequestState: null,
  };
}

function pullRequest(state: "running" | "failed"): NocturneApply {
  return {
    ...APPLY_FIELDS,
    sink: "pull_request",
    state,
    url: null,
    pullRequestState: null,
  };
}
