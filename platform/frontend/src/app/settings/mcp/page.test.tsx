import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";

// Radix Select uses scrollIntoView and pointer capture
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

// The shared save bar asks before a link leaves unsaved edits; it reads the
// router.
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
vi.mock("@/lib/config/config.query");

// SPDX-SnippetEnd

import {
  useHasPermissions,
  useMissingPermissions,
} from "@/lib/auth/auth.query";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  useEnterpriseFeature,
  useSmallTeamTier,
} from "@/lib/config/config.query";
// SPDX-SnippetEnd
import {
  useIsGlobalAdmin,
  useMcpRuntimeTiers,
  useOrganization,
  useUpdateMcpSettings,
} from "@/lib/organization.query";
import McpSettingsPage from "./page";

const mockMutateAsync = vi.fn();

function setPermission(hasPermission: boolean) {
  vi.mocked(useHasPermissions).mockReturnValue({
    data: hasPermission,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
}

function setOrganization(
  settings: Partial<{
    onlineMcpCatalogEnabled: boolean;
    defaultPersonalAgentAccessAllTools: boolean;
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    mcpIdleHibernationEnabled: boolean;
    // SPDX-SnippetEnd
  }> = {},
) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {
      onlineMcpCatalogEnabled: true,
      defaultPersonalAgentAccessAllTools: true,
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      mcpIdleHibernationEnabled: false,
      // SPDX-SnippetEnd
      ...settings,
    },
    isPending: false,
  } as ReturnType<typeof useOrganization>);
}

beforeEach(() => {
  vi.clearAllMocks();
  setPermission(true);
  vi.mocked(useIsGlobalAdmin).mockReturnValue({
    isGlobalAdmin: true,
    isLoading: false,
  });
  setOrganization();
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  vi.mocked(useSmallTeamTier).mockReturnValue(
    undefined as ReturnType<typeof useSmallTeamTier>,
  );
  // SPDX-SnippetEnd
  vi.mocked(useUpdateMcpSettings).mockReturnValue({
    mutateAsync: mockMutateAsync,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateMcpSettings>);
});

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <McpSettingsPage />
    </QueryClientProvider>,
  );
}

/** The select belonging to one settings block, scoped by the block's title. */
function blockSelect(title: string) {
  const section = screen
    .getByRole("heading", { name: title })
    .closest("section");
  if (!section) throw new Error(`No settings block titled "${title}"`);
  return within(section).getByRole("combobox");
}

describe("McpSettingsPage", () => {
  it("names every select after its setting", () => {
    renderPage();

    for (const title of [
      "Default personal tool mode",
      "Online MCP catalog",
      "Idle hibernation",
    ]) {
      expect(screen.getByRole("combobox", { name: title })).toBe(
        blockSelect(title),
      );
    }
  });

  it("starts in All mode and saves Custom as a creation default", async () => {
    const user = userEvent.setup();
    renderPage();
    expect(blockSelect("Default personal tool mode")).toHaveTextContent("All");
    await user.click(blockSelect("Default personal tool mode"));
    await user.click(screen.getByRole("option", { name: /^Custom/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(mockMutateAsync).toHaveBeenCalledWith({
      defaultPersonalAgentAccessAllTools: false,
    });
  });

  it("loads the saved default and cancels a tool mode change", async () => {
    setOrganization({ defaultPersonalAgentAccessAllTools: false });
    const user = userEvent.setup();
    renderPage();
    expect(blockSelect("Default personal tool mode")).toHaveTextContent(
      "Custom",
    );
    await user.click(blockSelect("Default personal tool mode"));
    await user.click(screen.getByRole("option", { name: /^All/ }));
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(blockSelect("Default personal tool mode")).toHaveTextContent(
      "Custom",
    );
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it("renders the online catalog setting", () => {
    renderPage();

    expect(screen.getByText("Online MCP catalog")).toBeInTheDocument();
    expect(blockSelect("Online MCP catalog")).toHaveTextContent("Enabled");
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  it("renders the idle hibernation setting alongside the catalog setting", () => {
    setOrganization({ mcpIdleHibernationEnabled: true });
    renderPage();

    expect(screen.getByText("Idle hibernation")).toBeInTheDocument();
    expect(blockSelect("Idle hibernation")).toHaveTextContent("Enabled");
  });
  // SPDX-SnippetEnd

  it("reflects a disabled online catalog from the organization", () => {
    setOrganization({ onlineMcpCatalogEnabled: false });
    renderPage();

    expect(blockSelect("Online MCP catalog")).toHaveTextContent("Disabled");
  });

  it("disables the control when the user cannot update MCP settings", () => {
    setPermission(false);
    renderPage();

    expect(blockSelect("Online MCP catalog")).toBeDisabled();
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  it("makes hibernation inert without an enterprise licence, leaving the catalog editable", () => {
    vi.mocked(useEnterpriseFeature).mockReturnValue(false);
    renderPage();

    expect(blockSelect("Idle hibernation")).toBeDisabled();
    expect(blockSelect("Online MCP catalog")).toBeEnabled();
  });

  it("enables the hibernation control once enterprise core is active", () => {
    renderPage();

    expect(blockSelect("Idle hibernation")).toBeEnabled();
  });

  it("saves only the settings the user changed", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(blockSelect("Idle hibernation"));
    await user.click(await screen.findByRole("option", { name: "Enabled" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mockMutateAsync).toHaveBeenCalledWith({
      mcpIdleHibernationEnabled: true,
    });
  });
  // SPDX-SnippetEnd

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  it("saves both settings when both changed", async () => {
    const user = userEvent.setup();
    renderPage();

    await user.click(blockSelect("Online MCP catalog"));
    await user.click(await screen.findByRole("option", { name: "Disabled" }));
    await user.click(blockSelect("Idle hibernation"));
    await user.click(await screen.findByRole("option", { name: "Enabled" }));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(mockMutateAsync).toHaveBeenCalledWith({
      onlineMcpCatalogEnabled: false,
      mcpIdleHibernationEnabled: true,
    });
  });
  // SPDX-SnippetEnd

  it("shows a loading state instead of the control while the org is pending", () => {
    vi.mocked(useOrganization).mockReturnValue({
      data: undefined,
      isPending: true,
    } as ReturnType<typeof useOrganization>);
    renderPage();

    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.queryByText("Online MCP catalog")).not.toBeInTheDocument();
  });
});

it.each([
  { isGlobalAdmin: false, permission: true, canEdit: false },
  { isGlobalAdmin: true, permission: false, canEdit: false },
  { isGlobalAdmin: true, permission: true, canEdit: true },
])(
  "gates MCP tier management on global admin and update permission: %j",
  ({ isGlobalAdmin, permission, canEdit }) => {
    setPermission(permission);
    vi.mocked(useIsGlobalAdmin).mockReturnValue({
      isGlobalAdmin,
      isLoading: false,
    });
    vi.mocked(useMcpRuntimeTiers).mockReturnValue({
      data: {
        tiers: [
          {
            name: "MCP small",
            cpuRequest: 0.1,
            cpuLimit: null,
            memoryRequestMiB: 128,
            memoryLimitMiB: 512,
          },
        ],
      },
      isPending: false,
    } as ReturnType<typeof useMcpRuntimeTiers>);
    renderPage();
    expect(screen.getByText("MCP small")).toBeInTheDocument();
    if (canEdit) {
      expect(screen.getByRole("button", { name: "Create tier" })).toBeEnabled();
      expect(
        screen.getByRole("button", { name: "Edit MCP small" }),
      ).toBeEnabled();
    } else {
      expect(
        screen.queryByRole("button", { name: "Create tier" }),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByRole("button", {
          name: /Edit MCP small|Delete MCP small/,
        }),
      ).not.toBeInTheDocument();
      expect(
        screen.getByText("Only administrators can change the tiers."),
      ).toBeInTheDocument();
    }
    // A custom role can still edit ordinary MCP settings, but not runtime tiers.
    expect(blockSelect("Online MCP catalog").hasAttribute("disabled")).toBe(
      !permission,
    );
  },
);
