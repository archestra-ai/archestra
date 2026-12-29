import type { Permissions } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useHasAnyPagePermissions,
  useHasPagePermissions,
  usePermissionMap,
} from "@/lib/auth/auth.query";
import { hasPagePermissions } from "@/lib/auth/auth.utils";
import { useFeature } from "@/lib/config/config.query";
import { useTeamLimitAccess } from "@/lib/limits-access";
import { usePathname, useRouter } from "@/lib/navigation";
import { useServerRulesAccess } from "@/lib/openappa-github-sync.query";
import { WithPagePermissions } from "./with-page-permissions";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/limits-access");
vi.mock("@/lib/openappa-github-sync.query");
// Read only when a grant on one credential might open Settings.
vi.mock("@/lib/runtime-credentials.query", () => ({
  useRuntimeCredentials: () => ({ data: [], isPending: false }),
}));

const replace = vi.fn();

function signInAs(userPermissions: Permissions | null) {
  vi.mocked(usePermissionMap).mockImplementation((map) =>
    userPermissions
      ? Object.fromEntries(
          Object.entries(map).map(([key, required]) => [
            key,
            hasPagePermissions({ userPermissions, required, capabilities: [] }),
          ]),
        )
      : null,
  );
  vi.mocked(useHasPagePermissions).mockImplementation(
    (required) =>
      ({
        data: userPermissions
          ? hasPagePermissions({ userPermissions, required, capabilities: [] })
          : false,
        isPending: userPermissions === null,
      }) as ReturnType<typeof useHasPagePermissions>,
  );
  vi.mocked(useHasAnyPagePermissions).mockImplementation(
    (options) =>
      ({
        data: userPermissions
          ? options.some((required) =>
              hasPagePermissions({
                userPermissions,
                required,
                capabilities: [],
              }),
            )
          : false,
        isPending: userPermissions === null,
      }) as ReturnType<typeof useHasAnyPagePermissions>,
  );
}

function renderAt(pathname: string) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  return render(
    <WithPagePermissions>
      <p>Page content</p>
    </WithPagePermissions>,
  );
}

describe("WithPagePermissions", () => {
  beforeEach(() => {
    replace.mockClear();
    vi.mocked(useFeature).mockReturnValue(false as never);
    vi.mocked(useServerRulesAccess).mockReturnValue({
      scoped: false,
      files: [],
    });
    vi.mocked(useRouter).mockReturnValue({
      replace,
    } as unknown as ReturnType<typeof useRouter>);
  });

  it.each([
    ["/settings", "/account"],
    ["/settings/credentials", "/account/credentials"],
    ["/settings/teams", "/account"],
    // A page the member could not open at all goes the same way, rather
    // than to the Forbidden page.
    ["/settings/users", "/account"],
    // The redesigned pages are guarded as their old ones.
    ["/next/settings", "/account"],
    ["/next/settings/appearance/branding", "/account"],
  ])(
    "sends a member from %s to %s without showing Settings",
    (pathname, destination) => {
      signInAs(predefinedPermissionsMap.member);
      renderAt(pathname);
      expect(replace).toHaveBeenCalledWith(destination);
      expect(screen.queryByText("Page content")).not.toBeInTheDocument();
      expect(screen.queryByText(/permission/i)).not.toBeInTheDocument();
    },
  );

  it("keeps the query string when it sends a member to their credentials", () => {
    signInAs(predefinedPermissionsMap.member);
    window.history.pushState({}, "", "/settings/credentials?search=github");
    renderAt("/settings/credentials");
    expect(replace).toHaveBeenCalledWith("/account/credentials?search=github");
    window.history.pushState({}, "", "/");
  });

  it("keeps Settings for an editor", () => {
    signInAs(predefinedPermissionsMap.editor);
    renderAt("/settings/users");
    expect(screen.getByText("Page content")).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows a redesigned settings page only to readers of its old page", () => {
    signInAs(predefinedPermissionsMap.editor);
    renderAt("/next/settings/appearance/branding");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    renderAt("/next/settings/users");
    expect(screen.getByText("Page content")).toBeVisible();
  });

  it("shows nothing until permissions load", () => {
    signInAs(null);
    renderAt("/settings/credentials");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it.each(["/chat", "/chat/0b6f3c8e-6a49-4c47-9d0a-2c5b9d1d4e11"])(
    "renders %s while permissions load",
    (pathname) => {
      signInAs(null);
      renderAt(pathname);
      expect(screen.getByText("Page content")).toBeVisible();
    },
  );

  it.each([
    [true, true],
    [false, false],
  ])(
    "opens Costs to a member when they administer a team (%s)",
    (isTeamAdmin, opens) => {
      signInAs(predefinedPermissionsMap.member);
      vi.mocked(useTeamLimitAccess).mockReturnValue({
        isTeamAdmin,
        isTeamAdminPending: false,
      } as ReturnType<typeof useTeamLimitAccess>);
      renderAt("/usage");
      if (opens) expect(screen.getByText("Page content")).toBeVisible();
      else expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    },
  );

  it.each([
    [{ log: ["read"] }, "/logs", true],
    [{ guardrailsLog: ["read"] }, "/logs", true],
    [{ auditLog: ["read"] }, "/logs", true],
    [{ guardrailsLog: ["read"] }, "/consults/logs/yells/yell-1", true],
    [{ log: ["read", "admin"] }, "/consults/logs/yells/yell-1", false],
    [{ guardrailsPolicy: ["read"] }, "/logs", false],
    [{ usage: ["read"] }, "/usage", true],
    [{ guardrailsLog: ["read"] }, "/consults/logs", true],
    [{ log: ["read"] }, "/consults/logs", false],
  ] as [Permissions, string, boolean][])(
    "opens Logs with any log type's read access (%o at %s: %s)",
    (permissions, pathname, opens) => {
      signInAs(permissions);
      renderAt(pathname);
      if (opens) expect(screen.getByText("Page content")).toBeVisible();
      else expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    },
  );

  it("keeps the other chat pages behind the check", () => {
    signInAs(null);
    renderAt("/chat/runs");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
  });

  it("swaps an optimistic chat for the Forbidden page without chat:read", () => {
    signInAs({ agent: ["read"] } as Permissions);
    renderAt("/chat");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    expect(
      screen.getByText("You don't have permission to access this page."),
    ).toBeVisible();
  });

  it("keeps an admin on an Appearance subpage", () => {
    signInAs(predefinedPermissionsMap.admin);
    renderAt("/settings/appearance/branding");
    expect(screen.getByText("Page content")).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
  });

  it("shows nothing on an Appearance subpage until permissions load", () => {
    signInAs(null);
    renderAt("/settings/appearance/chat");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    expect(replace).not.toHaveBeenCalled();
  });

  it("refuses an Appearance subpage without organization settings access", () => {
    // Users is enough to open Settings, but not Appearance.
    signInAs({ member: ["read"] } as Permissions);
    renderAt("/settings/appearance/branding");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    expect(
      screen.getByText("You don't have permission to access this page."),
    ).toBeVisible();
  });

  it("leaves pages outside Settings to their own permission", () => {
    signInAs(predefinedPermissionsMap.member);
    renderAt("/account/credentials");
    expect(screen.getByText("Page content")).toBeVisible();
    expect(replace).not.toHaveBeenCalled();
  });

  it("opens the Policy page to a member who may read an MCP server's rules, and no other Guardrails page", () => {
    signInAs(predefinedPermissionsMap.member);
    const refused = renderAt("/openappa/policy");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    refused.unmount();

    // Not known yet: neither the page nor a refusal.
    vi.mocked(useServerRulesAccess).mockReturnValue({
      scoped: null,
      files: [],
    });
    const pending = renderAt("/openappa/policy");
    expect(pending.container).toBeEmptyDOMElement();
    pending.unmount();

    vi.mocked(useServerRulesAccess).mockReturnValue({
      scoped: true,
      files: [],
    });
    const policy = renderAt("/openappa/policy");
    expect(screen.getByText("Page content")).toBeVisible();
    policy.unmount();
    renderAt("/openappa/batteries");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
  });

  it("opens Model Providers to a runtime-only custom role without key-read grants only when Agent Runtime is enabled", () => {
    signInAs({ agent: ["read"] } as Permissions);

    // Feature flag not loaded yet: neither the page nor a refusal.
    vi.mocked(useFeature).mockReturnValue(undefined as never);
    const pending = renderAt("/llm/model-providers");
    expect(pending.container).toBeEmptyDOMElement();
    pending.unmount();

    // Agent Runtime off: keep refusing without llmProviderApiKey:read.
    vi.mocked(useFeature).mockReturnValue(false as never);
    const refused = renderAt("/llm/model-providers");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
    expect(
      screen.getByText("You don't have permission to access this page."),
    ).toBeVisible();
    refused.unmount();

    // Agent Runtime on: allow self-service personal subscription management,
    // without opening sibling pages like /llm/models.
    vi.mocked(useFeature).mockImplementation(
      (feature) => (feature === "agentRuntime") as never,
    );
    const allowed = renderAt("/llm/model-providers");
    expect(screen.getByText("Page content")).toBeVisible();
    allowed.unmount();

    renderAt("/llm/models");
    expect(screen.queryByText("Page content")).not.toBeInTheDocument();
  });
});
