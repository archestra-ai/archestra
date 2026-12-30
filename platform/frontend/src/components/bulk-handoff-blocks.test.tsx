import { archestraApiSdk } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useBulkHandoffBlocks } from "./bulk-handoff-blocks";

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  getMemberOwnedResources: vi.fn(),
}));

const getMemberOwnedResources = vi.mocked(
  archestraApiSdk.getMemberOwnedResources,
);

const TARGETS = [
  { id: "user-1", name: "Alice Example" },
  { id: "user-2", name: "Bob Example" },
];

function Probe({ enabled }: { enabled: boolean }) {
  const blocks = useBulkHandoffBlocks({
    kind: "member",
    targets: TARGETS,
    enabled,
  });
  return (
    <div>
      {blocks.notice}
      <button type="button" disabled={blocks.allBlocked}>
        Remove users
      </button>
    </div>
  );
}

function renderProbe(enabled: boolean) {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Probe enabled={enabled} />
    </QueryClientProvider>,
  );
}

function answer(blockedUserIds: string[]) {
  getMemberOwnedResources.mockImplementation((async (options: {
    path: { userId: string };
  }) => ({
    data: {
      shared: [],
      personal: [],
      blockedReason: blockedUserIds.includes(options.path.userId)
        ? "Ask an administrator."
        : null,
    },
    error: undefined,
  })) as unknown as typeof archestraApiSdk.getMemberOwnedResources);
}

describe("useBulkHandoffBlocks", () => {
  beforeEach(() => {
    getMemberOwnedResources.mockReset();
  });

  it("names the ones the caller may not remove and leaves the rest removable", async () => {
    answer(["user-1"]);
    renderProbe(true);

    expect(
      await screen.findByText("You can't remove 1 of these users"),
    ).toBeVisible();
    expect(screen.getByText(/Alice Example has things/)).toBeVisible();
    expect(screen.queryByText(/Bob Example/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove users" })).toBeEnabled();
  });

  it("turns the confirmation off when none of them may be removed", async () => {
    answer(["user-1", "user-2"]);
    renderProbe(true);

    expect(
      await screen.findByText("You can't remove 2 of these users"),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Remove users" })).toBeDisabled();
  });

  it("asks nothing until the confirmation is open", () => {
    answer(["user-1"]);
    renderProbe(false);

    expect(getMemberOwnedResources).not.toHaveBeenCalled();
  });
});
