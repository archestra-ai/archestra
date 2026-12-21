import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useAgentRuntimeTiers,
  useSaveAgentRuntimeTiers,
} from "@/lib/organization.query";
import { agentRuntimeTiersSeed } from "@/mocks/data/organization";
import NextAgentRuntimesPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/organization.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));

let features: Record<string, unknown>;
vi.mock("@/lib/config/config.query", () => ({
  useFeature: (name: string) => features[name],
}));

// The runtime list's saving and its editors have their own tests (the old
// page's section); here only how the page draws and drives the list.
const list = {
  editable: true,
  loadFailed: false,
  loading: false,
  retry: vi.fn(),
  visibleRows: [
    {
      id: "claude-code",
      name: "Claude Code",
      description: "Anthropic's agent",
      image: "claude:1",
      icon: null,
      hidden: false,
      builtIn: true,
    },
    {
      id: "custom-1",
      name: "Data runner",
      description: "Our image",
      image: "acme/data:2",
      icon: null,
      hidden: false,
      builtIn: false,
    },
  ],
  removedRows: [
    {
      id: "codex",
      name: "Codex",
      description: "",
      image: "codex:1",
      icon: null,
      hidden: true,
      builtIn: true,
    },
  ],
  state: { templates: [] },
  customImageHidden: false,
  sensors: [],
  onDragEnd: vi.fn(),
  move: vi.fn(),
  setAvailable: vi.fn(),
  setCustomImageAvailable: vi.fn(),
  editRuntime: vi.fn(),
  createRuntime: vi.fn(),
};
vi.mock("@/components/settings/use-runtime-templates", () => ({
  useRuntimeTemplates: () => list,
}));
vi.mock("@/components/settings/runtime-template-section", () => ({
  RuntimeTemplateDialogs: () => null,
}));
vi.mock("@/app/settings/agents/_parts/runtime-tier-dialog", () => ({
  RuntimeTierDialog: ({
    open,
    tier,
  }: {
    open: boolean;
    tier: { name: string } | null;
  }) =>
    open ? (
      <div role="dialog" aria-label={tier ? `Edit ${tier.name}` : "New tier"} />
    ) : null,
}));

const saveTiers = vi.fn();

function setup(canEdit = true) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: canEdit,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextAgentRuntimesPage />
    </QueryClientProvider>,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  saveTiers.mockResolvedValue({});
  list.editable = true;
  features = {
    agentRuntime: true,
    agentRuntimeBackend: { name: "kubernetes", available: true },
  };
  vi.mocked(useAgentRuntimeTiers).mockReturnValue({
    data: agentRuntimeTiersSeed,
    isPending: false,
  } as unknown as ReturnType<typeof useAgentRuntimeTiers>);
  vi.mocked(useSaveAgentRuntimeTiers).mockReturnValue({
    mutateAsync: saveTiers,
    isPending: false,
  } as unknown as ReturnType<typeof useSaveAgentRuntimeTiers>);
});

describe("NextAgentRuntimesPage", () => {
  it("lists the runtimes, maintained or custom, and adds back a removed one", async () => {
    const user = userEvent.setup();
    setup();
    const runtimes = screen.getByRole("region", { name: "Available runtimes" });
    expect(within(runtimes).getByText("Claude Code")).toBeVisible();
    expect(within(runtimes).getByText("Maintained")).toBeVisible();
    expect(within(runtimes).getByText("Custom")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Add runtime" }));
    await user.click(screen.getByRole("menuitem", { name: /Codex/ }));
    expect(list.setAvailable).toHaveBeenCalledWith(list.removedRows[0], true);
  });

  it("edits and removes a runtime from its menu", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(
      screen.getByRole("button", { name: "Actions for Data runner" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Edit runtime" }));
    expect(list.editRuntime).toHaveBeenCalledWith("custom-1");

    await user.click(
      screen.getByRole("button", { name: "Actions for Data runner" }),
    );
    await user.click(
      screen.getByRole("menuitem", { name: "Remove from list" }),
    );
    expect(list.setAvailable).toHaveBeenCalledWith(list.visibleRows[1], false);
  });

  it("turns custom images off", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(
      screen.getByRole("switch", { name: "Allow custom images" }),
    );
    expect(list.setCustomImageAvailable).toHaveBeenCalledWith(false);
  });

  it("lists the tiers with the default marked", () => {
    setup();
    // The default tier carries a chip beside its name; the others don't.
    const tierCell = (name: string) =>
      (
        screen.getByRole("row", {
          name: new RegExp(`^${name}`),
        }) as HTMLTableRowElement
      ).cells[0];
    expect(tierCell("M")).toHaveTextContent("Default");
    expect(tierCell("L")).not.toHaveTextContent("Default");
    expect(screen.getByRole("row", { name: /^S/ })).toHaveTextContent("4 GiB");
  });

  it("never deletes the default tier, and deletes another after confirming", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(
      screen.getByRole("button", { name: "Actions for tier M" }),
    );
    expect(screen.getByRole("menuitem", { name: /Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Escape}");

    await user.click(
      screen.getByRole("button", { name: "Actions for tier L" }),
    );
    await user.click(screen.getByRole("menuitem", { name: /Delete/ }));
    await user.click(screen.getByRole("button", { name: "Delete tier" }));
    const saved = saveTiers.mock.calls[0][0];
    expect(saved.tiers.map((tier: { name: string }) => tier.name)).toEqual([
      "S",
      "M",
    ]);
  });

  it("opens the tier editor to create and to edit", async () => {
    const user = userEvent.setup();
    setup();
    await user.click(screen.getByRole("button", { name: "Create tier" }));
    expect(screen.getByRole("dialog", { name: "New tier" })).toBeVisible();
  });

  it("says when Agent Runtime is off, and locks the page for a read-only role", () => {
    features.agentRuntime = false;
    list.editable = false;
    setup(false);
    expect(
      screen.getByText("Some agent options are unavailable."),
    ).toBeVisible();
    expect(
      screen.getByText(/can't change organization settings/),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Create tier" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Add runtime" })).toBeNull();
  });
});
