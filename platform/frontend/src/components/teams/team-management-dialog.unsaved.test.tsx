import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useAllPermissions, useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useMemberSearch } from "@/lib/member.query";
import { useRoles } from "@/lib/role.query";
import { TeamManagementDialog } from "./team-management-dialog";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/member.query");
vi.mock("@/lib/config/config", () => ({
  default: { enterpriseFeatures: { core: false } },
}));
vi.mock("@/lib/teams/team.query", () => ({
  useTeams: () => ({ data: [] }),
}));

// Escape, a click outside, the X and Cancel used to close "Create Team" at
// once and drop a typed name without a word.
describe("TeamManagementDialog — unsaved work", () => {
  const onOpenChange = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useAllPermissions).mockReturnValue({ data: {} } as ReturnType<
      typeof useAllPermissions
    >);
    vi.mocked(useRoles).mockReturnValue({
      data: [],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    vi.mocked(useFeature).mockReturnValue(
      false as ReturnType<typeof useFeature>,
    );
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useMemberSearch).mockReturnValue({
      users: [],
      isSearching: false,
      onSearchQueryChange: vi.fn(),
      emptyMessage: "",
      // oxlint-disable-next-line typescript/no-explicit-any -- partial hook result stub
    } as any);
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <TeamManagementDialog mode="create" open onOpenChange={onOpenChange} />
      </QueryClientProvider>,
    );
  });

  const pressEscape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, {
      key: "Escape",
    });

  it("asks before Escape or Cancel drops a typed team name, and keeps it on Keep editing", async () => {
    const name = screen.getByLabelText(/Team name/);
    await userEvent.type(name, "Platform");

    pressEscape();
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(name).toHaveValue("Platform");

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await userEvent.click(
      await screen.findByRole("button", { name: "Discard" }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("closes at once when nothing was typed, or only spaces", async () => {
    await userEvent.type(screen.getByLabelText(/Team name/), "   ");

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });
});
