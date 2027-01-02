import type { Permissions } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");

vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useMcpCatalogCredentialPreflight: () => ({ data: [] }),
  useReinstallInternalMcpCatalogItem: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}));
vi.mock("@/app/mcp/registry/_parts/catalog-edit-access", () => ({
  useCanModifyCatalogItem: () => ({ canModify: false, isLoading: false }),
}));
vi.mock("@/app/mcp/registry/_parts/use-chat-with-catalog-item", () => ({
  useChatWithCatalogItem: () => ({ startChatById: vi.fn(), isCreating: false }),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpServersAssignedAgents: () => ({
    agentsByServerId: new Map(),
    isPending: false,
    isError: false,
  }),
  useDismissMcpServerAlerts: () => ({ mutateAsync: vi.fn(), isPending: false }),
  useRestoreMcpServerAlerts: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteMcpServer: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import type {
  InstalledServer,
  RegistryListItem,
} from "@/app/mcp/registry/_parts/mcp-server-card";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import type { McpServerIssue } from "@/lib/mcp/mcp-server-issues";
import { useAppearanceSettings } from "@/lib/organization.query";
import { RegistryRowActions } from "./registry-row-actions";

const VIEWER_ID = "user-me";

const install = {
  id: "srv-1",
  catalogId: "cat-1",
  name: "some-local-server",
  serverType: "local",
  scope: "personal",
  teamId: null,
  reinstallRequired: false,
  createdAt: new Date().toISOString(),
};

function renderRow({
  servers,
  installedForViewer,
  awaitingApproval = false,
}: {
  servers: InstalledServer[];
  installedForViewer: boolean;
  awaitingApproval?: boolean;
}) {
  const item = {
    id: "cat-1",
    name: "some-local-server",
    serverType: "local",
    toolCount: 0,
    imageApprovalRequired: awaitingApproval,
    install: {
      visibleCount: servers.length,
      installedForViewer,
      primaryServerId: servers[0]?.id ?? null,
    },
  } as unknown as RegistryListItem;
  const issues = servers.map((server): McpServerIssue => ({
    kind: "failed-to-start",
    audience: "you",
    catalogId: item.id,
    serverId: server.id,
    detail: null,
    since: null,
    fingerprint: `v1:failed-to-start:${server.id}`,
    muted: false,
    mutedReason: null,
  }));
  const onInstall = vi.fn();
  const onReinstall = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <RegistryRowActions
        item={item}
        servers={servers}
        issues={issues}
        isInstalling={false}
        desktopState={null}
        onInstall={onInstall}
        onReinstall={onReinstall}
        onCancelInstallation={vi.fn()}
      />
    </QueryClientProvider>,
  );
  return { item, onInstall, onReinstall };
}

describe("RegistryRowActions", () => {
  beforeEach(() => {
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: VIEWER_ID } },
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(useFeature).mockReturnValue(
      true as unknown as ReturnType<typeof useFeature>,
    );
    vi.mocked(useAppearanceSettings).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useAppearanceSettings>);
    vi.mocked(useHasPermissions).mockImplementation(
      (_permissions: Permissions) =>
        ({ data: true }) as unknown as ReturnType<typeof useHasPermissions>,
    );
  });

  it("offers Install beside removing a colleague's failing install, and names its owner", async () => {
    const user = userEvent.setup();
    const { item, onInstall } = renderRow({
      servers: [
        {
          ...install,
          ownerId: "colleague",
          ownerEmail: "colleague@example.com",
        } as unknown as InstalledServer,
      ],
      installedForViewer: false,
    });

    await user.click(
      screen.getByRole("button", { name: "Install some-local-server" }),
    );
    expect(onInstall).toHaveBeenCalledWith(item);

    await user.click(
      screen.getByRole("button", {
        name: "More actions for some-local-server",
      }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Remove this connection" }),
    );
    expect(
      await screen.findByText(
        /uninstall colleague@example\.com's connection to "some-local-server"\?/,
      ),
    ).toBeInTheDocument();
  });

  it("offers a pending reinstall in the row, and in the menu with the reason when it can't be taken", async () => {
    const user = userEvent.setup();
    const servers = [
      {
        ...install,
        ownerId: VIEWER_ID,
        reinstallRequired: true,
        reinstallReason: "restart",
      } as unknown as InstalledServer,
    ];
    const { item, onReinstall } = renderRow({
      servers,
      installedForViewer: true,
    });
    await user.click(
      screen.getByRole("button", { name: "Reinstall some-local-server" }),
    );
    expect(onReinstall).toHaveBeenCalledWith(item, [
      { id: "srv-1", name: "some-local-server" },
    ]);

    cleanup();
    renderRow({ servers, installedForViewer: true, awaitingApproval: true });
    expect(
      screen.queryByRole("button", { name: "Reinstall some-local-server" }),
    ).toBeNull();
    await user.click(
      screen.getByRole("button", {
        name: "More actions for some-local-server",
      }),
    );
    expect(
      await screen.findByRole("menuitem", { name: /^Reinstall/ }),
    ).toHaveTextContent("The Docker image needs admin approval first");
  });

  it("offers Uninstall in place of Install for the viewer's own install", async () => {
    const user = userEvent.setup();
    renderRow({
      servers: [
        { ...install, ownerId: VIEWER_ID } as unknown as InstalledServer,
      ],
      // Their own install rules out a second one, usable or not.
      installedForViewer: false,
    });

    expect(
      screen.queryByRole("button", { name: "Install some-local-server" }),
    ).toBeNull();
    await user.click(
      screen.getByRole("button", {
        name: "More actions for some-local-server",
      }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: "Uninstall" }),
    );
    expect(
      await screen.findByText(/uninstall "some-local-server"\?/),
    ).toBeInTheDocument();
  });
});
