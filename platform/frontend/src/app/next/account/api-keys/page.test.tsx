import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useApiKeys,
  useBulkDeleteApiKeys,
  useDeleteApiKey,
} from "@/lib/api-key.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextAccountApiKeysPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/api-key.query");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("../_parts/account-tabs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../_parts/account-tabs")>()),
  useAccountPageTabs: () => ({
    "aria-label": "Personal Settings",
    value: "api-keys",
    items: [],
  }),
}));
vi.mock("../_parts/create-api-key-dialog", () => ({
  CreateApiKeyDialog: () => <div role="dialog" aria-label="Create API key" />,
}));

const deleteKey = vi.fn();
const routerReplace = vi.fn();

function key(id: string, name: string, enabled = true) {
  return {
    id,
    name,
    start: `arch_${id}`,
    enabled,
    createdAt: "2026-01-01T00:00:00Z",
    lastRequest: null,
    expiresAt: null,
  };
}

function setSearch(query: string) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as unknown as ReturnType<typeof useSearchParams>,
  );
}

function setPermissions(granted: { read?: boolean; delete?: boolean }) {
  vi.mocked(useHasPermissions).mockImplementation((permissions) => {
    const action = permissions.apiKey?.[0];
    const data =
      action === "read"
        ? (granted.read ?? true)
        : action === "delete"
          ? (granted.delete ?? true)
          : true;
    return { data, isPending: false } as ReturnType<typeof useHasPermissions>;
  });
}

describe("Personal Settings → API Keys", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setSearch("");
    vi.mocked(usePathname).mockReturnValue("/next/account/api-keys");
    vi.mocked(useRouter).mockReturnValue({
      replace: routerReplace,
      push: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    setPermissions({});
    vi.mocked(useApiKeys).mockReturnValue({
      data: [key("k1", "CI token"), key("k2", "Laptop", false)],
      isPending: false,
      isLoadingError: false,
    } as unknown as ReturnType<typeof useApiKeys>);
    vi.mocked(useDeleteApiKey).mockReturnValue({
      mutateAsync: deleteKey,
      isPending: false,
    } as unknown as ReturnType<typeof useDeleteApiKey>);
    vi.mocked(useBulkDeleteApiKeys).mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useBulkDeleteApiKeys>);
    deleteKey.mockResolvedValue({});
  });

  it("lists your keys, marking a disabled one", () => {
    render(<NextAccountApiKeysPage />);

    expect(screen.getByText("CI token")).toBeVisible();
    expect(screen.getByText("arch_k1…")).toBeInTheDocument();
    expect(screen.getByText("Disabled")).toBeVisible();
  });

  it("filters by the name in the search", () => {
    setSearch("search=lap");
    render(<NextAccountApiKeysPage />);

    expect(screen.queryByText("CI token")).toBeNull();
    expect(screen.getByText("Laptop")).toBeVisible();
  });

  it("offers a way back when nothing matches", () => {
    setSearch("search=nothing");
    render(<NextAccountApiKeysPage />);

    expect(screen.getByText("No API keys match your filters")).toBeVisible();
  });

  it("opens Create API key", async () => {
    const user = userEvent.setup();
    render(<NextAccountApiKeysPage />);

    await user.click(screen.getByRole("button", { name: "Create API key" }));
    expect(
      screen.getByRole("dialog", { name: "Create API key" }),
    ).toBeVisible();
  });

  it("deletes a key after asking", async () => {
    const user = userEvent.setup();
    render(<NextAccountApiKeysPage />);

    await user.click(screen.getByRole("button", { name: "Delete CI token" }));
    expect(
      screen.getByRole("dialog", { name: "Delete API key?" }),
    ).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete" }));

    await waitFor(() => expect(deleteKey).toHaveBeenCalledWith("k1"));
  });

  it("offers no delete without apiKey:delete", () => {
    setPermissions({ delete: false });
    render(<NextAccountApiKeysPage />);

    expect(
      screen.queryByRole("button", { name: "Delete CI token" }),
    ).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("says so without apiKey:read", () => {
    setPermissions({ read: false });
    render(<NextAccountApiKeysPage />);

    expect(screen.getByText("You can't use API keys")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Create API key" })).toBeNull();
  });
});
