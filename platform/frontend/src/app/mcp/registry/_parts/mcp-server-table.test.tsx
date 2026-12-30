import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { cloneElement, type ReactElement } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");

const { routerPush } = vi.hoisted(() => ({ routerPush: vi.fn() }));

vi.mock("@/lib/navigation", () => ({
  useRouter: () => ({ push: routerPush, replace: vi.fn() }),
}));

vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useMcpCatalogCredentialPreflight: () => ({ data: [] }),
  useReinstallInternalMcpCatalogItem: () => ({
    mutate: vi.fn(),
    isPending: false,
  }),
}));

const canModifyCatalogItem = vi.fn(() => ({
  canModify: false,
  isLoading: false,
}));
vi.mock("./catalog-edit-access", () => ({
  useCanModifyCatalogItem: () => canModifyCatalogItem(),
}));

const serverRulesHref = vi.fn<() => string | null>(() => null);
vi.mock("./server-rules-launch", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./server-rules-launch")>()),
  useServerRulesHref: () => serverRulesHref(),
}));

vi.mock("./use-chat-with-catalog-item", () => ({
  useChatWithCatalogItem: () => ({
    startChat: vi.fn(),
    startChatById: vi.fn(),
    isCreating: false,
  }),
}));

// The page's installs reach the rows through the list's page-scoped request.
vi.mock("./registry-page-servers", () => ({
  useRegistryPageServers: () => useMcpServersMock().data,
}));

const {
  dismissMutateAsync,
  restoreMutate,
  restoreMutateAsync,
  useMcpServersMock,
} = vi.hoisted(() => ({
  dismissMutateAsync: vi.fn(),
  restoreMutate: vi.fn(),
  restoreMutateAsync: vi.fn(),
  useMcpServersMock: vi.fn(),
}));

vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useBulkUninstallMcpServers: () => ({ mutate: vi.fn(), isPending: false }),
  useMcpServers: useMcpServersMock,
  useMcpServersAssignedAgents: () => ({
    agentsByServerId: new Map(),
    isPending: false,
    isError: false,
  }),
  useDismissMcpServerAlerts: () => ({
    mutateAsync: dismissMutateAsync,
    isPending: false,
  }),
  useRestoreMcpServerAlerts: () => ({
    mutate: restoreMutate,
    mutateAsync: restoreMutateAsync,
    isPending: false,
  }),
  useDeleteMcpServer: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

import type { Permissions } from "@archestra/shared";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import type { McpServerIssue } from "@/lib/mcp/mcp-server-issues";
import { useAppearanceSettings } from "@/lib/organization.query";
import type { InstalledServer, RegistryListItem } from "./mcp-server-card";
import { McpServerTable } from "./mcp-server-table";

const CURRENT_USER_ID = "user-me";

const itemFields = {
  id: "cat-1",
  name: "some-remote-server",
  serverType: "remote",
  icon: null,
  iconUrl: null,
  description: null,
  toolCount: 0,
  environmentId: null,
  imageApprovalRequired: false,
  multitenant: false,
  catalogReinstallRequired: false,
  bindsCredential: false,
  enterpriseManaged: false,
};

/**
 * A registry list row. The server summarizes each row's installs; here the
 * summary follows whatever installs the test hands the page.
 */
function registryRow(fields: Record<string, unknown>): RegistryListItem {
  const row = { ...fields } as unknown as RegistryListItem;
  Object.defineProperty(row, "install", {
    enumerable: true,
    get: () => {
      const servers = (useMcpServersMock.getMockImplementation()?.()?.data ??
        []) as InstalledServer[];
      const own = servers.filter((server) => server.catalogId === row.id);
      return {
        visibleCount: own.length,
        installedForViewer: own.some((server) => server.canUseCredential),
        primaryServerId: own[0]?.id ?? null,
      };
    },
  });
  return row;
}

const item = registryRow(itemFields);

const personalInstall = {
  id: "srv-1",
  catalogId: "cat-1",
  name: "some-remote-server",
  ownerId: CURRENT_USER_ID,
  teamId: null,
  scope: "personal",
  canUseCredential: true,
  serverType: "remote",
  reinstallRequired: false,
  assignedAgents: [],
  users: [CURRENT_USER_ID],
  createdAt: new Date().toISOString(),
} as unknown as InstalledServer;

const renderTable = (ui: ReactElement) =>
  render(
    <QueryClientProvider client={new QueryClient()}>{ui}</QueryClientProvider>,
  );

/** Grant every permission except the ones named. */
const grantAllExcept = (denied: Permissions) => {
  const deniedKeys = Object.entries(denied).flatMap(([resource, actions]) =>
    (actions ?? []).map((action: string) => `${resource}:${action}`),
  );
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions: Permissions) =>
      ({
        data: !Object.entries(permissions ?? {}).some(([resource, actions]) =>
          (actions ?? []).some((action: string) =>
            deniedKeys.includes(`${resource}:${action}`),
          ),
        ),
      }) as unknown as ReturnType<typeof useHasPermissions>,
  );
};

const table = (
  <McpServerTable
    items={[item]}
    getServerInfo={() => ({ installedServer: personalInstall })}
    envLabelByCatalog={new Map()}
    issuesByCatalog={new Map()}
    deploymentFeedState="ready"
    deploymentStatuses={{}}
    installingItemId={null}
    onInstall={vi.fn()}
    onReinstall={vi.fn()}
  />
);

describe("McpServerTable uninstall permission", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: CURRENT_USER_ID } },
    } as unknown as ReturnType<typeof useSession>);
    vi.mocked(useFeature).mockReturnValue(
      false as unknown as ReturnType<typeof useFeature>,
    );
    vi.mocked(useAppearanceSettings).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useAppearanceSettings>);
    useMcpServersMock.mockReturnValue({ data: [personalInstall] });
    dismissMutateAsync.mockResolvedValue({ succeeded: [], failed: [] });
    // clearAllMocks keeps return values: a viewer who may not edit, by default.
    canModifyCatalogItem.mockReturnValue({
      canModify: false,
      isLoading: false,
    });
    serverRulesHref.mockReturnValue(null);
    grantAllExcept({});
  });

  it("opens the uninstall dialog for a user who may delete their connection", async () => {
    const user = userEvent.setup();
    renderTable(table);

    await user.click(
      screen.getByRole("button", { name: "Uninstall some-remote-server" }),
    );

    expect(await screen.findByText("Uninstall MCP Server")).toBeInTheDocument();
  });

  it("refuses the uninstall for a user without the delete permission", async () => {
    const user = userEvent.setup();
    grantAllExcept({ mcpServerInstallation: ["delete"] });
    renderTable(table);

    const uninstall = screen.getByRole("button", { name: /Uninstall/ });
    expect(uninstall).toHaveAttribute("aria-disabled", "true");

    await user.click(uninstall);

    expect(screen.queryByText("Uninstall MCP Server")).not.toBeInTheDocument();
  });

  it("reads Installed without an Install action when an organization connection serves the viewer", () => {
    const orgInstall = {
      ...personalInstall,
      ownerId: "someone-else",
      scope: "org",
      canUseCredential: true,
    } as InstalledServer;
    useMcpServersMock.mockReturnValue({ data: [orgInstall] });
    renderTable(
      cloneElement(table, {
        getServerInfo: () => ({ installedServer: orgInstall }),
      }),
    );

    expect(screen.getByText("Installed")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Install some-remote-server" }),
    ).toBeNull();
  });

  it("offers Install, not Installed, when only a colleague's connection exists", () => {
    const colleagueInstall = {
      ...personalInstall,
      ownerId: "colleague",
      canUseCredential: false,
    } as InstalledServer;
    useMcpServersMock.mockReturnValue({ data: [colleagueInstall] });
    renderTable(
      cloneElement(table, {
        getServerInfo: () => ({ installedServer: colleagueInstall }),
      }),
    );

    expect(screen.queryByText("Installed")).toBeNull();
    expect(
      screen.getByRole("button", { name: "Install some-remote-server" }),
    ).toBeInTheDocument();
  });

  it("offers Install beside removing a colleague's failing install, and names its owner", async () => {
    const user = userEvent.setup();
    vi.mocked(useFeature).mockReturnValue(
      true as unknown as ReturnType<typeof useFeature>,
    );
    const localItem = registryRow({
      ...itemFields,
      id: "cat-local",
      name: "some-local-server",
      serverType: "local",
    });
    const colleagueInstall = {
      ...personalInstall,
      id: "srv-colleague",
      catalogId: localItem.id,
      name: localItem.name,
      serverType: "local",
      ownerId: "colleague",
      ownerEmail: "colleague@example.com",
      canUseCredential: false,
      users: ["colleague"],
    } as InstalledServer;
    const issue = {
      kind: "failed-to-start",
      audience: "you",
      catalogId: localItem.id,
      serverId: colleagueInstall.id,
      detail: null,
      since: null,
      fingerprint: "v1:failed-to-start:test",
      muted: false,
      mutedReason: null,
    } satisfies McpServerIssue;
    const onInstall = vi.fn();
    useMcpServersMock.mockReturnValue({ data: [colleagueInstall] });
    renderTable(
      cloneElement(table, {
        items: [localItem],
        getServerInfo: () => ({ installedServer: colleagueInstall }),
        issuesByCatalog: new Map([[localItem.id, [issue]]]),
        onInstall,
      }),
    );

    await user.click(
      screen.getByRole("button", { name: "Install some-local-server" }),
    );
    expect(onInstall).toHaveBeenCalledWith(localItem);

    await user.click(
      screen.getByRole("button", { name: "More actions some-local-server" }),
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

  it("moves local runtime state to an icon dot and keeps Status installation-only", async () => {
    const user = userEvent.setup();
    const localItem = registryRow({
      ...itemFields,
      id: "cat-local",
      serverType: "local",
    });
    const localInstall = {
      ...personalInstall,
      id: "srv-local",
      catalogId: localItem.id,
      serverType: "local",
    } as InstalledServer;
    useMcpServersMock.mockReturnValue({ data: [localInstall] });

    renderTable(
      <McpServerTable
        items={[localItem]}
        getServerInfo={() => ({ installedServer: localInstall })}
        envLabelByCatalog={new Map()}
        issuesByCatalog={new Map()}
        deploymentFeedState="ready"
        deploymentStatuses={{
          [localInstall.id]: {
            state: "hibernated",
            message: "Hibernated",
            error: null,
          },
        }}
        installingItemId={null}
        onInstall={vi.fn()}
        onReinstall={vi.fn()}
      />,
    );

    expect(screen.getByText("Installed")).toBeInTheDocument();
    expect(screen.queryByText("Hibernated")).not.toBeInTheDocument();
    const statusDot = screen.getByRole("img", {
      name: "Runtime status: Hibernated",
    });
    await user.hover(statusDot);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Hibernated. Scaled down after being idle",
    );
    expect(
      screen.getAllByRole("link", { name: /Learn more/ }),
    ).not.toHaveLength(0);
  });

  it("offers a server's editors its Guardrails rules among the row actions", async () => {
    canModifyCatalogItem.mockReturnValue({ canModify: true, isLoading: false });
    serverRulesHref.mockReturnValue("/chat?agentId=keeper&user_prompt=rules");

    renderTable(
      <McpServerTable
        items={[item]}
        getServerInfo={() => ({ installedServer: personalInstall })}
        envLabelByCatalog={new Map()}
        issuesByCatalog={new Map()}
        deploymentFeedState="ready"
        deploymentStatuses={{}}
        installingItemId={null}
        onInstall={vi.fn()}
        onReinstall={vi.fn()}
      />,
    );

    // Four actions fit as four buttons: a "⋯" holding one would hide it for nothing.
    expect(
      screen.getByRole("link", {
        name: "Edit Guardrails some-remote-server",
      }),
    ).toHaveAttribute("href", "/chat?agentId=keeper&user_prompt=rules");
    expect(
      screen.queryByRole("button", { name: "More actions some-remote-server" }),
    ).not.toBeInTheDocument();
  });

  it("folds actions into the menu only when two or more would overflow", async () => {
    const user = userEvent.setup();
    canModifyCatalogItem.mockReturnValue({ canModify: true, isLoading: false });
    serverRulesHref.mockReturnValue("/chat?agentId=keeper&user_prompt=rules");
    const localItem = registryRow({
      ...itemFields,
      id: "cat-local",
      serverType: "local",
    });
    const localInstall = {
      ...personalInstall,
      id: "srv-local",
      catalogId: localItem.id,
      serverType: "local",
    } as InstalledServer;
    useMcpServersMock.mockReturnValue({ data: [localInstall] });

    renderTable(
      <McpServerTable
        items={[localItem]}
        getServerInfo={() => ({ installedServer: localInstall })}
        envLabelByCatalog={new Map()}
        issuesByCatalog={new Map()}
        deploymentFeedState="ready"
        deploymentStatuses={{}}
        installingItemId={null}
        onInstall={vi.fn()}
        onReinstall={vi.fn()}
      />,
    );

    // Uninstall, Edit, Credentials, Guardrails rules and Logs: five actions.
    expect(
      screen.queryByRole("link", {
        name: "Edit Guardrails some-remote-server",
      }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "More actions some-remote-server" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Edit Guardrails" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("menuitem", { name: "View logs" }),
    ).toBeInTheDocument();
  });

  it("keeps queue actions inline without triggering row navigation", async () => {
    const user = userEvent.setup();
    const issue = {
      kind: "needs-reauth",
      audience: "you",
      catalogId: item.id,
      serverId: personalInstall.id,
      detail: null,
      since: null,
      fingerprint: "v1:needs-reauth:test",
      muted: false,
      mutedReason: null,
    } satisfies McpServerIssue;

    renderTable(
      <McpServerTable
        items={[item]}
        getServerInfo={() => ({ installedServer: personalInstall })}
        envLabelByCatalog={new Map()}
        issuesByCatalog={new Map([[item.id, [issue]]])}
        deploymentFeedState="ready"
        deploymentStatuses={{}}
        installingItemId={null}
        onInstall={vi.fn()}
        onReinstall={vi.fn()}
      />,
    );

    const dismiss = screen.getByRole("button", {
      name: "Dismiss alert some-remote-server",
    });
    expect(screen.getByText("Needs re-authentication")).toBeInTheDocument();
    expect(
      screen.queryByText(
        "The provider rejected the stored token, so this connection's tools fail.",
      ),
    ).toBeNull();
    await user.click(dismiss);
    expect(
      screen.getByRole("heading", { name: "Dismiss alert" }),
    ).toBeInTheDocument();
    expect(routerPush).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Dismiss" }));
    await waitFor(() =>
      expect(
        screen.queryByRole("heading", { name: "Dismiss alert" }),
      ).not.toBeInTheDocument(),
    );
    expect(routerPush).not.toHaveBeenCalled();

    expect(
      screen.getByRole("link", {
        name: "Re-authenticate some-remote-server",
      }),
    ).toBeInTheDocument();
    // Re-authenticate, Uninstall, Credentials and the alert fit in four
    // buttons, so nothing folds into a menu.
    expect(
      screen.getByRole("link", { name: "Credentials some-remote-server" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "More actions some-remote-server" }),
    ).not.toBeInTheDocument();
  });
});
