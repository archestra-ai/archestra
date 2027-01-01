import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogItemFrameParts } from "@/app/mcp/registry/[id]/page.client";
import { useHasPermissions } from "@/lib/auth/auth.query";
import NextMcpServerPage from "./page";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/navigation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/navigation")>()),
  useParams: () => ({ id: "cat-1" }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => "/next/mcp/registry/cat-1",
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock("@/lib/organization.query", () => ({
  useDefaultEnvironment: () => ({ name: "Default" }),
  useOrganization: () => ({ data: organization.current }),
}));
const organization = vi.hoisted(() => ({
  current: null as null | { iacManagedLabel: { key: string; value: string } },
}));
vi.mock("@/lib/environment.query", () => ({
  useEnvironments: () => ({ data: undefined }),
  useDefaultEnvironmentIdForResource: () => ({
    environmentId: null,
    isResolved: true,
  }),
}));
vi.mock("@/lib/auth/identity-provider-read.query", () => ({
  useIdentityProviders: () => ({ data: [] }),
}));
vi.mock("@/lib/mcp/use-mcp-deployment-permission", () => ({
  useMcpDeploymentPermission: () => ({ data: true, isLoading: false }),
}));
vi.mock("@/lib/mcp/use-orchestrator", () => ({
  useOrchestrator: () => ({ workload: "pod" }),
}));

const update = vi.hoisted(() => vi.fn());
vi.mock("@/lib/mcp/internal-mcp-catalog.query", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/mcp/internal-mcp-catalog.query")
  >()),
  useUpdateInternalMcpCatalogItem: () => ({
    mutateAsync: update,
    isPending: false,
  }),
  useApproveCatalogItemImage: () => ({ mutate: vi.fn(), isPending: false }),
}));
const item = vi.hoisted(() => ({
  id: "cat-1",
  name: "Docs",
  description: "Team docs",
  icon: null,
  serverType: "remote",
  serverUrl: "https://example.com/mcp",
  labels: [] as { key: string; value: string }[],
  teams: [],
  scope: "org",
  environmentId: null,
  effectiveActions: ["read", "use", "update"],
}));
vi.mock("@/lib/mcp/mcp-registry.query", () => ({
  useInternalMcpCatalogItem: () => ({ data: item, isPending: false }),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpServers: () => ({ data: [{ id: "srv-1", catalogId: "cat-1" }] }),
}));
vi.mock("../_parts/list-order", () => ({ useRegistryNeighbours: () => null }));
vi.mock("../_parts/registry-status", () => ({ RegistryStatus: () => null }));
vi.mock("../_parts/server-tools", () => ({ ServerTools: () => null }));
// The sections have their own fields; this is about the page around them.
vi.mock("../_parts/server-connection-section", () => ({
  ServerConnectionSection: () => null,
}));
vi.mock("../_parts/server-settings-sections", () => ({
  ServerSettingsSections: () => null,
}));
vi.mock("@/components/agent-labels", () => ({ ProfileLabels: () => null }));
vi.mock("@/components/agent-icon-picker", () => ({
  AgentIconPicker: () => null,
}));
vi.mock("@/app/mcp/registry/[id]/page.client", () => ({
  CatalogItemDetails: ({
    frame,
  }: {
    frame: (parts: CatalogItemFrameParts) => React.ReactNode;
  }) =>
    frame({
      item,
      tabs: [],
      activeTab: "overview",
      install: install.current,
      edit: { lockedReason: null },
      state: { issues: [] },
      overview: {
        spec: { serverType: "remote" },
        issues: null,
        connections: null,
        access: null,
        browsers: null,
      },
    } as unknown as CatalogItemFrameParts),
}));

const install = vi.hoisted(() => ({
  current: null as null | {
    label: string;
    busy: boolean;
    reason: string | null;
    start: () => void;
  },
}));

const nameField = () => screen.getByRole("textbox", { name: "Name" });

describe("MCP server page", () => {
  beforeEach(() => {
    install.current = null;
    organization.current = null;
    item.labels = [];
    item.effectiveActions = ["read", "use", "update"];
    update.mockReset().mockResolvedValue({});
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isLoading: false,
    } as ReturnType<typeof useHasPermissions>);
  });

  it("asks before a rename, and keeps the draft when it is cancelled", async () => {
    const user = userEvent.setup();
    render(<NextMcpServerPage />);

    await user.type(nameField(), " two");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const question = await screen.findByRole("dialog", {
      name: /Rename server/,
    });
    expect(update).not.toHaveBeenCalled();
    await user.click(within(question).getByRole("button", { name: "Cancel" }));

    expect(nameField()).toHaveValue("Docs two");
    expect(update).not.toHaveBeenCalled();
  });

  it("saves the new name once the rename is confirmed", async () => {
    const user = userEvent.setup();
    render(<NextMcpServerPage />);

    await user.type(nameField(), " two");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await user.click(
      await screen.findByRole("button", { name: "Save and rename" }),
    );

    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: "cat-1",
        data: expect.objectContaining({ name: "Docs two" }),
      }),
    );
  });

  it("saves a description without asking, and discards one", async () => {
    const user = userEvent.setup();
    render(<NextMcpServerPage />);
    const section = () => screen.getByRole("region", { name: "Description" });
    const type = async (text: string) => {
      await user.click(within(section()).getByRole("button", { name: "Edit" }));
      await user.type(within(section()).getByRole("textbox"), text);
    };

    await type(" and guides");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(within(section()).getByText("Team docs")).toBeInTheDocument();

    await type(" here");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: "cat-1",
        data: expect.objectContaining({ description: "Team docs here" }),
      }),
    );
  });

  it("says when the viewer may not change the server", () => {
    const { unmount } = render(<NextMcpServerPage />);
    expect(screen.queryByText("Read-only")).not.toBeInTheDocument();
    unmount();

    item.effectiveActions = ["read", "use"];
    render(<NextMcpServerPage />);
    expect(screen.getByText("Read-only")).toBeInTheDocument();
  });

  it("says when the server is managed as code", () => {
    const label = { key: "managed-by", value: "terraform" };
    organization.current = { iacManagedLabel: label };
    item.labels = [label];
    render(<NextMcpServerPage />);
    expect(screen.getByText("Managed as code, read-only")).toBeInTheDocument();
  });

  it("leads with Install until the server serves the viewer", async () => {
    const start = vi.fn();
    install.current = { label: "Install", busy: false, reason: null, start };
    const { rerender } = render(<NextMcpServerPage />);
    const setup = screen.getByRole("region", { name: "Complete setup" });
    await userEvent.click(
      within(setup).getByRole("button", { name: "Install" }),
    );
    expect(start).toHaveBeenCalledOnce();

    install.current = { ...install.current, reason: "Not allowed here" };
    rerender(<NextMcpServerPage key="refused" />);
    await userEvent.click(screen.getByRole("button", { name: "Install" }));
    expect(start).toHaveBeenCalledOnce();

    install.current = null;
    rerender(<NextMcpServerPage key="installed" />);
    expect(
      screen.queryByRole("region", { name: "Complete setup" }),
    ).not.toBeInTheDocument();
  });
});
