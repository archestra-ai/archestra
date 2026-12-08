import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ToolAuthState } from "@/lib/chat/mcp-error-ui";

import { McpAppAuthBanner } from "./mcp-app-auth-banner";

const orchestrator = vi.hoisted(() => ({
  triggerReauthByCatalogIdAndServerId: vi.fn(),
  triggerInstallByCatalogId: vi.fn(),
  connectedCatalogIds: new Set<string>(),
  options: undefined as { onCredentialsSaved?: () => void } | undefined,
}));

vi.mock("@/lib/mcp/mcp-install-orchestrator.hook", () => ({
  useMcpInstallOrchestrator: (options: typeof orchestrator.options) => {
    orchestrator.options = options;
    return orchestrator;
  },
}));
// The registry dialogs the buttons open have their own tests.
vi.mock("@/components/chat/mcp-install-dialogs", () => ({
  McpInstallDialogs: () => null,
}));

const expired: Extract<ToolAuthState, { kind: "auth-expired" }> = {
  kind: "auth-expired",
  catalogName: "GitHub",
  reauthUrl:
    "http://localhost:3000/mcp/registry?reauth=cat_github&server=srv_1",
  catalogId: "cat_github",
  serverId: "srv_1",
  credentialScope: "personal",
};

const notConnected: Extract<ToolAuthState, { kind: "auth-required" }> = {
  kind: "auth-required",
  catalogName: "Slack",
  actionUrl: "http://localhost:3000/mcp/registry?install=cat_slack",
  action: "install_mcp_credentials",
  providerId: null,
  catalogId: "cat_slack",
};

// A connection the user may use but not re-authenticate, such as the
// organization's.
const unavailable: ToolAuthState = {
  kind: "assigned-credential-unavailable",
  catalogName: "Board",
  message: "Expired / Invalid Authentication",
  catalogId: "cat_board",
};

type OpenInPlace = (target: {
  toolName: string;
  authState: ToolAuthState;
}) => boolean;

function openInPlaceHandle(): { current: OpenInPlace | null } {
  return { current: null };
}

function renderBanner(authState: ToolAuthState, onDismiss = vi.fn()) {
  render(
    <McpAppAuthBanner
      notice={{ toolName: "github__list_issues", authState }}
      onDismiss={onDismiss}
      onCredentialsSaved={vi.fn()}
    />,
  );
  return { alert: screen.getByRole("alert"), onDismiss };
}

describe("McpAppAuthBanner", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    orchestrator.connectedCatalogIds = new Set();
  });

  it("says what the chat card says and re-authenticates in place", async () => {
    const { alert } = renderBanner(expired);

    const message =
      "Your personal credentials for “GitHub” have expired or are invalid. Re-authenticate to continue using this tool.";
    expect(alert).toHaveTextContent(
      `Expired / Invalid Authentication${message}`,
    );
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Re-authenticate" });
    expect(button).toHaveAccessibleDescription(message);

    await userEvent.click(button);

    expect(
      orchestrator.triggerReauthByCatalogIdAndServerId,
    ).toHaveBeenCalledWith("cat_github", "srv_1");
  });

  it("reports new credentials once its dialog has saved them", () => {
    const onCredentialsSaved = vi.fn();
    render(
      <McpAppAuthBanner
        notice={{ toolName: "github__list_issues", authState: expired }}
        onDismiss={vi.fn()}
        onCredentialsSaved={onCredentialsSaved}
      />,
    );

    act(() => orchestrator.options?.onCredentialsSaved?.());

    expect(onCredentialsSaved).toHaveBeenCalledOnce();
  });

  it.for([
    {
      credentialScope: "team" as const,
      credentialTeamName: "Platform",
      owner: "The Platform team’s credentials",
    },
    {
      credentialScope: "org" as const,
      credentialTeamName: null,
      owner: "The organization’s credentials",
    },
  ])("says whose credentials expired: $owner", ({ owner, ...scope }) => {
    const { alert } = renderBanner({ ...expired, ...scope });

    expect(alert).toHaveTextContent(
      `${owner} for “GitHub” have expired or are invalid.`,
    );
  });

  it("links to the registry when the error has no server to re-authenticate", () => {
    renderBanner({ ...expired, catalogId: null, serverId: null });

    const link = screen.getByRole("link", { name: "Manage credentials" });
    expect(link).toHaveAttribute("href", expired.reauthUrl);
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noopener noreferrer");
  });

  it("sets up credentials for a server the user has not connected, in place", async () => {
    const { alert } = renderBanner(notConnected);

    expect(alert).toHaveTextContent(
      "Authentication RequiredNo credentials found for “Slack”. Set up your credentials to use this tool.",
    );
    await userEvent.click(
      screen.getByRole("button", { name: "Set up credentials" }),
    );

    expect(orchestrator.triggerInstallByCatalogId).toHaveBeenCalledWith(
      "cat_slack",
    );
  });

  it("says who can fix a credential the user cannot, with no button to fix it", () => {
    const { alert } = renderBanner(unavailable);

    expect(alert).toHaveTextContent(
      "Expired / Invalid AuthenticationCredentials for “Board” have expired or are invalid. Ask the owner of this connection or an admin to re-authenticate.",
    );
    expect(screen.getByRole("button")).toHaveAccessibleName("Dismiss");
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("turns to connected once the server is connected", () => {
    orchestrator.connectedCatalogIds = new Set(["cat_slack"]);
    const { alert } = renderBanner(notConnected);

    expect(alert).toHaveTextContent(
      "Authentication successfulConnected to “Slack”.",
    );
    expect(
      screen.queryByRole("button", { name: "Set up credentials" }),
    ).not.toBeInTheDocument();
  });

  it("sends an identity-provider sign-in to its page in this tab", () => {
    const signIn = "http://localhost:3000/auth/sso/okta?redirectTo=x";
    renderBanner({
      ...notConnected,
      action: "connect_identity_provider",
      providerId: "okta",
      actionUrl: signIn,
    });

    const link = screen.getByRole("link", { name: "Connect okta" });
    expect(link).toHaveAttribute("href", signIn);
    expect(link).not.toHaveAttribute("target");
  });

  it("opens the same dialog for the app's own link, even after it is dismissed", () => {
    const openInPlaceRef = openInPlaceHandle();
    render(
      <McpAppAuthBanner
        notice={null}
        onDismiss={vi.fn()}
        onCredentialsSaved={vi.fn()}
        openInPlaceRef={openInPlaceRef}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    const opened = openInPlaceRef.current?.({
      toolName: "github__list_issues",
      authState: expired,
    });

    expect(opened).toBe(true);
    expect(
      orchestrator.triggerReauthByCatalogIdAndServerId,
    ).toHaveBeenCalledWith("cat_github", "srv_1");
  });

  it("leaves an identity-provider sign-in to its own page", () => {
    const openInPlaceRef = openInPlaceHandle();
    render(
      <McpAppAuthBanner
        notice={null}
        onDismiss={vi.fn()}
        onCredentialsSaved={vi.fn()}
        openInPlaceRef={openInPlaceRef}
      />,
    );

    const opened = openInPlaceRef.current?.({
      toolName: "slack__post",
      authState: {
        ...notConnected,
        action: "connect_identity_provider",
        providerId: "okta",
      },
    });

    expect(opened).toBe(false);
    expect(orchestrator.triggerInstallByCatalogId).not.toHaveBeenCalled();
  });

  it("fires onDismiss when the dismiss button is pressed", async () => {
    const { onDismiss } = renderBanner(notConnected);

    await userEvent.click(screen.getByRole("button", { name: "Dismiss" }));

    expect(onDismiss).toHaveBeenCalledOnce();
  });
});
