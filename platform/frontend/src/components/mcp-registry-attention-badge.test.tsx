import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { McpRegistryIssueIndex } from "@/lib/mcp/mcp-registry.query";
import type {
  McpServerIssue,
  McpServerIssueKind,
} from "@/lib/mcp/mcp-server-issues";
import { useMcpServerIssues } from "@/lib/mcp/use-mcp-server-issues";
import { McpRegistryAttentionBadge } from "./mcp-registry-attention-badge";

// The shell's deferral gate is released here unless a test holds it.
const mockShellReady = vi.fn(() => true);
vi.mock("@/lib/shell-deferral", () => ({
  useShellReady: () => mockShellReady(),
}));
vi.mock("@/lib/mcp/mcp-server.query", () => ({
  useMcpDeploymentStatuses: () => ({ statuses: {} }),
}));
vi.mock("@/lib/mcp/use-mcp-server-issues", () => ({
  useMcpServerIssues: vi.fn(),
}));

// What the real issue rule reads, for the tests that run it: the viewer, their
// rights and the issue index. An admin reads every registry item, manages
// installs and may re-authenticate team and org connections; a personal
// connection is only ever its owner's to re-authenticate.
const ME = "user-me";
const OTHER = "user-other";
const FAILED_AT = "2026-08-01T00:00:00.000Z";
const viewer = { isAdmin: false };
const mockIssueIndex = vi.fn<() => McpRegistryIssueIndex | undefined>();
vi.mock("@/lib/auth/auth.query", () => ({
  useSession: () => ({ data: { user: { id: ME } } }),
  useHasPermissions: () => ({ data: viewer.isAdmin }),
}));
vi.mock("@/lib/mcp/use-can-reauthenticate", () => ({
  useCanReauthenticate:
    () => (server: { ownerId: string | null; scope: string }) =>
      server.scope === "personal" ? server.ownerId === ME : viewer.isAdmin,
}));
vi.mock("@/lib/mcp/mcp-registry.query", () => ({
  useMcpRegistryIssueIndex: () => ({ data: mockIssueIndex() }),
}));

describe("McpRegistryAttentionBadge", () => {
  it("explains the count by issue kind when focused from the keyboard", async () => {
    givenIssues({
      a: ["needs-reauth"],
      b: ["needs-reauth"],
      c: ["failed-to-start"],
      d: ["not-running", "failed-to-start"],
    });
    const user = userEvent.setup();
    render(<McpRegistryAttentionBadge />);

    const badge = screen.getByRole("link", {
      name: "4 MCP servers need attention, show them",
    });
    expect(badge).toHaveTextContent("4");

    await user.tab();
    expect(badge).toHaveFocus();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("4 MCP servers need attention");
    expect(tooltip).toHaveTextContent(
      "2 failed to start · 1 not running · 2 need re-authentication",
    );
    expect(tooltip).toHaveTextContent("Click to see them");
  });

  it("uses singular wording for a single server", async () => {
    givenIssues({ a: ["needs-reauth"] });
    const user = userEvent.setup();
    render(<McpRegistryAttentionBadge />);

    expect(
      screen.getByRole("link", {
        name: "1 MCP server needs attention, show them",
      }),
    ).toBeInTheDocument();
    await user.hover(screen.getByRole("link"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "1 needs re-authentication",
    );
  });

  it("holds its reads until the page's first data has settled", () => {
    mockShellReady.mockReturnValueOnce(false);
    givenIssues({});
    render(<McpRegistryAttentionBadge />);

    expect(vi.mocked(useMcpServerIssues)).toHaveBeenCalledWith(
      expect.anything(),
      { enabled: false },
    );
  });

  it("renders nothing when no server needs the viewer", () => {
    givenIssues({});
    render(<McpRegistryAttentionBadge />);
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });
});

/**
 * The badge over the real issue rule, fed the issue index the registry reads,
 * rather than a count set by hand.
 */
describe("McpRegistryAttentionBadge over the issue rule", () => {
  beforeEach(async () => {
    const actual = await vi.importActual<
      typeof import("@/lib/mcp/use-mcp-server-issues")
    >("@/lib/mcp/use-mcp-server-issues");
    vi.mocked(useMcpServerIssues).mockImplementation(actual.useMcpServerIssues);
    viewer.isAdmin = false;
  });

  it("counts the viewer's own lapsed sign-in, not a colleague's or a dismissed one", async () => {
    viewer.isAdmin = true;
    givenIndex([
      lapsedConnection("mine", { ownerId: ME }),
      lapsedConnection("colleague", {
        ownerId: OTHER,
        canUseCredential: false,
      }),
      lapsedConnection("dismissed", { ownerId: ME, dismissed: true }),
    ]);
    const user = userEvent.setup();
    render(<McpRegistryAttentionBadge />);

    const badge = screen.getByRole("link", {
      name: "1 MCP server needs attention, show them",
    });
    await user.hover(badge);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "1 needs re-authentication",
    );
  });

  it("renders nothing when only other people's sign-ins lapsed", () => {
    viewer.isAdmin = true;
    givenIndex([
      lapsedConnection("colleague", {
        ownerId: OTHER,
        canUseCredential: false,
      }),
    ]);
    render(<McpRegistryAttentionBadge />);

    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  // The list it opens leaves out items reached only through Admin access, so
  // the count does too, even an org connection the admin may renew.
  it("leaves out an item the admin reaches only through Admin access", () => {
    viewer.isAdmin = true;
    givenIndex([
      lapsedConnection("mine", { ownerId: ME }),
      lapsedConnection("org-only", {
        ownerId: OTHER,
        scope: "org",
        adminAccessOnly: true,
      }),
    ]);
    render(<McpRegistryAttentionBadge />);

    expect(
      screen.getByRole("link", {
        name: "1 MCP server needs attention, show them",
      }),
    ).toHaveAttribute("href", "/mcp/registry?status=needs-my-action");
  });

  // The admin's own sign-in is theirs to renew wherever the item sits, so it
  // counts, and the link turns Admin access on to open that row too.
  it("counts the admin's own lapsed sign-in on an item reached only through Admin access", () => {
    viewer.isAdmin = true;
    givenIndex([
      lapsedConnection("mine", { ownerId: ME }),
      lapsedConnection("mine-elsewhere", {
        ownerId: ME,
        adminAccessOnly: true,
      }),
      lapsedConnection("org-only", {
        ownerId: OTHER,
        scope: "org",
        adminAccessOnly: true,
      }),
    ]);
    render(<McpRegistryAttentionBadge />);

    expect(
      screen.getByRole("link", {
        name: "2 MCP servers need attention, show them",
      }),
    ).toHaveAttribute(
      "href",
      "/mcp/registry?status=needs-my-action&access=mine,shared,org,others",
    );
  });
});

/** Every listed catalog item carries the given kinds, all the viewer's to fix. */
function givenIssues(fleet: Record<string, McpServerIssueKind[]>) {
  const issuesByCatalog = new Map<string, McpServerIssue[]>(
    Object.entries(fleet).map(([catalogId, kinds]) => [
      catalogId,
      kinds.map((kind) => ({
        kind,
        audience: "you",
        catalogId,
        detail: null,
        since: null,
        fingerprint: `${catalogId}-${kind}`,
        muted: false,
        mutedReason: null,
      })),
    ]),
  );
  vi.mocked(useMcpServerIssues).mockReturnValue({
    issuesByCatalog,
    facetCounts: { you: issuesByCatalog.size, others: 0, muted: 0 },
  });
}

/**
 * One remote catalog item per connection, each connection with a lapsed
 * sign-in, as the issue index carries them.
 */
function givenIndex(connections: ReturnType<typeof lapsedConnection>[]) {
  mockIssueIndex.mockReturnValue({
    catalogItems: connections.map(({ catalogId, adminAccessOnly }) => ({
      ...(adminAccessOnly ? { adminAccessOnly } : {}),
      id: catalogId,
      name: catalogId,
      serverType: "remote",
      multitenant: false,
      dynamicConnectionMcpServerId: null,
      environmentId: null,
      authorId: null,
      createdByServiceAccountId: null,
      authorName: null,
      icon: null,
      iconUrl: null,
      alertMutes: [],
    })),
    servers: connections.map(
      ({ adminAccessOnly: _, ...connection }) => connection,
    ),
  });
}

function lapsedConnection(
  catalogId: string,
  {
    ownerId,
    scope = "personal",
    canUseCredential = true,
    dismissed = false,
    adminAccessOnly = false,
  }: {
    ownerId: string;
    scope?: "personal" | "org";
    canUseCredential?: boolean;
    dismissed?: boolean;
    /** The viewer reaches the connection's catalog item only through Admin access. */
    adminAccessOnly?: boolean;
  },
): McpRegistryIssueIndex["servers"][number] & { adminAccessOnly?: true } {
  const id = `${catalogId}-connection`;
  return {
    ...(adminAccessOnly ? { adminAccessOnly: true as const } : {}),
    id,
    name: id,
    catalogId,
    ownerId,
    teamId: null,
    scope,
    canUseCredential,
    localInstallationStatus: "success",
    localInstallationError: null,
    oauthRefreshError: "refresh_failed",
    oauthRefreshErrorMessage: null,
    oauthRefreshErrorDescription: null,
    oauthRefreshFailedAt: FAILED_AT,
    updatedAt: FAILED_AT,
    alertMutes: dismissed
      ? [
          {
            catalogId,
            mcpServerId: id,
            issueKind: "needs-reauth",
            issueFingerprint: `v1:needs-reauth:${FAILED_AT}`,
            reason: "Owner is on leave",
            mutedAt: FAILED_AT,
          },
        ]
      : [],
  };
}
