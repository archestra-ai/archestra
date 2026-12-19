import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { ApplyStatus } from "./apply-status";
import type { DreamerProposal } from "./dreamer.query";

type Fields = Pick<DreamerProposal, "sink" | "apply">;

const DONE_PULL_REQUEST = {
  sink: "pull_request",
  state: "done",
  url: "https://github.com/example/widgets/pull/1",
  pullRequestState: "open",
  error: null,
  createdAt: "2026-12-18T00:00:00.000Z",
  updatedAt: "2026-12-18T00:00:00.000Z",
} as const;

function renderStatus(fields: Fields, variant: "row" | "detail") {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <LocalModeProvider>
        <ApplyStatus
          proposal={{ id: "p-1", fromViewer: true, ...fields }}
          variant={variant}
        />
      </LocalModeProvider>
    </QueryClientProvider>,
  );
}

describe("ApplyStatus in the local app", () => {
  let post: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    post = vi.spyOn(archestraApiClient, "post").mockResolvedValue({
      data: null,
      error: undefined,
    } as never);
  });

  it.each(["row", "detail"] as const)(
    "offers no Apply on a repository proposal (%s)",
    (variant) => {
      const { container } = renderStatus(
        { sink: "pull_request", apply: null },
        variant,
      );
      expect(screen.queryAllByRole("button")).toEqual([]);
      expect(container).toBeEmptyDOMElement();
    },
  );

  it.each(["row", "detail"] as const)(
    "shows no pull request state (%s)",
    (variant) => {
      renderStatus({ sink: "pull_request", apply: DONE_PULL_REQUEST }, variant);
      expect(screen.queryByRole("link")).toBeNull();
      expect(screen.queryByText(/pull request/i)).toBeNull();
    },
  );

  it("applies a personal proposal on this computer", async () => {
    renderStatus({ sink: "archestra_cli", apply: null }, "detail");
    fireEvent.click(
      screen.getByRole("button", { name: "Apply on my computer" }),
    );
    await waitFor(() =>
      expect(post).toHaveBeenCalledWith({
        url: "/api/dreamer/proposals/p-1/apply",
      }),
    );
  });

  it("does not wait for a tray icon while it applies", () => {
    renderStatus(
      {
        sink: "archestra_cli",
        apply: {
          ...DONE_PULL_REQUEST,
          sink: "archestra_cli",
          state: "running",
          url: null,
          pullRequestState: null,
        },
      },
      "detail",
    );
    expect(screen.getByText("Applying…")).toBeInTheDocument();
    expect(screen.queryByText(/tray icon/)).toBeNull();
  });
});
