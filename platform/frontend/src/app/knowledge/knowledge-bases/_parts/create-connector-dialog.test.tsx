import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsAreaAccess } from "@/app/_parts/use-settings-area-access";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { connectorSupportsAutoSync } from "./connector-dialog-config";
import { CreateConnectorDialog } from "./create-connector-dialog";

// Radix Popper / floating-ui needs ResizeObserver as a real constructor
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

// Radix Popper needs getBoundingClientRect to return real values
Element.prototype.getBoundingClientRect = () => ({
  x: 0,
  y: 0,
  width: 100,
  height: 20,
  top: 0,
  right: 100,
  bottom: 20,
  left: 0,
  toJSON: () => {},
});

// DOMRect polyfill for floating-ui
if (typeof globalThis.DOMRect === "undefined") {
  globalThis.DOMRect = class DOMRect {
    x = 0;
    y = 0;
    width = 0;
    height = 0;
    top = 0;
    right = 0;
    bottom = 0;
    left = 0;
    toJSON() {}
    static fromRect() {
      return new DOMRect();
    }
  } as unknown as typeof globalThis.DOMRect;
}

// Radix Select uses scrollIntoView and pointer capture
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const mockMutateAsync = vi.fn();

vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/lib/navigation");

const mockStartGoogleDriveOAuth = vi.fn();
const MOCK_VAF_ADD_ON_DOWNLOAD_URL =
  "https://github.com/archestra-ai/archestra/releases/download/m-files-vaf-add-on-v1.0.0/archestra-m-files-vaf-add-on-1.0.0.mfappx";

// Both M-Files gates open by default: the suite exercises the M-Files form,
// including its Application Account (OAuth) fields. The gate tests flip
// individual flags through mockUseFeature.
// oxlint-disable-next-line typescript/no-explicit-any -- a feature value is a boolean for most flags but an object for some (kbGoogleDriveOAuth)
const mockUseFeature = vi.fn((_key: string): any => true);
// Enterprise + auto-sync permission default OFF so the historical org-wide
// default holds across the suite; the auto-sync-default tests flip them.
const mockUseEnterpriseFeature = vi.fn((_key: string): boolean => false);
vi.mock("@/lib/config/config.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/config.query")>()),
  useFeature: (key: string) => mockUseFeature(key),
  useEnterpriseFeature: (key: string) => mockUseEnterpriseFeature(key),
}));

const mockHasPermissions = vi.fn((): { data: boolean } => ({ data: false }));
vi.mock("@/lib/auth/auth.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/auth/auth.query")>()),
  useHasPermissions: () => mockHasPermissions(),
}));

vi.mock("@/lib/knowledge/connector.query", () => ({
  useCreateConnector: () => ({
    mutateAsync: mockMutateAsync,
    isPending: false,
  }),
  useStartGoogleDriveOAuth: () => ({
    mutate: mockStartGoogleDriveOAuth,
    isPending: false,
  }),
  useMfilesVafAddOnDistribution: () => ({
    data: { packageDownloadUrl: MOCK_VAF_ADD_ON_DOWNLOAD_URL },
    isPending: false,
  }),
}));

function renderDialog(open = true) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const onOpenChange = vi.fn();

  render(
    <QueryClientProvider client={queryClient}>
      <CreateConnectorDialog
        knowledgeBaseId="kg-1"
        open={open}
        onOpenChange={onOpenChange}
      />
    </QueryClientProvider>,
  );

  return { onOpenChange };
}

/** Renders the dialog and selects Jira to advance to the configure step. */
async function renderConfigureStep() {
  const user = userEvent.setup();
  const result = renderDialog();
  await user.click(screen.getByText("Jira"));
  await waitFor(() => {
    expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
  });
  return { ...result, user };
}

async function renderGithubConfigureStep() {
  const user = userEvent.setup();
  const result = renderDialog();
  await user.click(screen.getByText("GitHub"));
  await waitFor(() => {
    expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
  });
  return { ...result, user };
}

async function addGithubRepository(
  user: ReturnType<typeof userEvent.setup>,
  repository: string,
) {
  await user.click(screen.getByRole("button", { name: "Add repository" }));
  const row = within(
    screen.getByRole("group", { name: "Repository New repository" }),
  );
  await user.click(row.getByLabelText("Repository"));
  const name = repository.trim();
  await user.paste(name.includes("/") ? repository : ` example-org/${name} `);
  await user.tab();
}

describe("CreateConnectorDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useSettingsAreaAccess).mockReturnValue(true);
    mockUseFeature.mockImplementation(() => true);
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(usePathname).mockReturnValue("/knowledge/knowledge-bases");
  });

  it("keeps selected repository settings separate from an unsaved All draft", async () => {
    mockMutateAsync.mockResolvedValue({ id: "connector-1" });
    const { user } = await renderGithubConfigureStep();
    for (const [label, value] of [
      [/^Name$/, "Scoped folders"],
      [/^Owner$/, "example-org"],
      [/Personal Access Token/, "local-placeholder"],
    ] as const)
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    await user.click(
      screen.getByRole("switch", { name: "Include Repository Files" }),
    );
    fireEvent.change(screen.getByLabelText("Folders (optional)"), {
      target: { value: "docs" },
    });
    await user.click(
      screen.getByRole("radio", { name: "Selected repositories" }),
    );
    await addGithubRepository(user, "repo-a");
    const row = within(
      screen.getByRole("group", { name: "Repository example-org/repo-a" }),
    );
    expect(
      row.getByRole("switch", { name: "Include Repository Files" }),
    ).not.toBeChecked();
    await user.click(
      row.getByRole("switch", { name: "Include Repository Files" }),
    );
    fireEvent.change(row.getByLabelText("Folders (optional)"), {
      target: { value: "manual-docs" },
    });
    fireEvent.change(row.getByLabelText("Exclude paths"), {
      target: { value: "generated" },
    });
    await user.click(screen.getByRole("button", { name: "Create Connector" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
    const config = mockMutateAsync.mock.calls[0][0].config;
    expect(config.includePaths ?? []).toEqual([]);
    expect(config.repositoryOverrides).toEqual([
      {
        repository: "example-org/repo-a",
        includeIssues: true,
        includePullRequests: true,
        labelsToSkip: [],
        fileTypes: [],
        includeRepositoryFiles: true,
        includePaths: ["manual-docs"],
        excludePaths: ["generated"],
      },
    ]);
    expect(config.repos).toEqual(["example-org/repo-a"]);
    expect(config).not.toHaveProperty("repositoryEntries");
    expect(config).not.toHaveProperty("repositorySelectionMode");
  });

  it("creates independent repository settings using production switches and inputs", async () => {
    mockMutateAsync.mockResolvedValue({ id: "connector-1" });
    const { user } = await renderGithubConfigureStep();
    for (const [label, value] of [
      [/^Name$/, "Repository documentation"],
      [/^Owner$/, "example-org"],
      [/Personal Access Token/, "local-placeholder"],
    ] as const)
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    await user.click(
      screen.getByRole("radio", { name: "Selected repositories" }),
    );
    for (const [repository, folders, exclude] of [
      [" repo-a ", "docs, handbook", "docs/internal"],
      [" example-org/repo-b ", "guides", "guides/drafts"],
    ]) {
      await addGithubRepository(user, repository);
      const row = within(
        screen.getByRole("group", {
          name: `Repository ${repository.trim().includes("/") ? repository.trim() : `example-org/${repository.trim()}`}`,
        }),
      );
      await user.click(
        row.getByRole("switch", { name: "Include Repository Files" }),
      );
      fireEvent.change(row.getByLabelText("Folders (optional)"), {
        target: { value: folders },
      });
      fireEvent.change(row.getByLabelText("Exclude paths"), {
        target: { value: exclude },
      });
    }
    const row = within(
      screen.getByRole("group", { name: "Repository example-org/repo-b" }),
    );
    await user.click(row.getByRole("switch", { name: "Include Issues" }));
    fireEvent.change(row.getByLabelText("Labels to Skip (optional)"), {
      target: { value: "temporary" },
    });
    fireEvent.change(row.getByLabelText("Labels to Skip (optional)"), {
      target: { value: "" },
    });
    expect(screen.queryByText("Repository defaults")).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Customize|Reset|Done/ }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Create Connector" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockMutateAsync.mock.calls[0][0].config.repositoryOverrides).toEqual(
      [
        {
          repository: "example-org/repo-a",
          includeIssues: true,
          includePullRequests: true,
          labelsToSkip: [],
          fileTypes: [],
          includeRepositoryFiles: true,
          includePaths: ["docs", "handbook"],
          excludePaths: ["docs/internal"],
        },
        {
          repository: "example-org/repo-b",
          includeRepositoryFiles: true,
          includeIssues: false,
          includePullRequests: true,
          fileTypes: [],
          labelsToSkip: [],
          includePaths: ["guides"],
          excludePaths: ["guides/drafts"],
        },
      ],
    );
  });

  it("does not turn a cleared explicit repository selection into discovery", async () => {
    const { user } = await renderGithubConfigureStep();
    for (const [label, value] of [
      [/^Name$/, "Explicit repositories"],
      [/^Owner$/, "example-org"],
      [/Personal Access Token/, "local-placeholder"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    await user.click(
      screen.getByRole("radio", {
        name: "Selected repositories",
      }),
    );
    await addGithubRepository(user, "repo-a");
    await user.click(
      screen.getByRole("button", {
        name: "Remove repository example-org/repo-a",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Create Connector" }));
    expect(
      await screen.findByText(
        "Add at least one repository or choose All accessible repositories.",
      ),
    ).toBeVisible();
    expect(
      screen.getByRole("radio", { name: "Selected repositories" }),
    ).toBeChecked();
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it("keeps required General errors visible before repository validation errors", async () => {
    const { user } = await renderGithubConfigureStep();
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    await user.click(
      screen.getByRole("radio", {
        name: "Selected repositories",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Create Connector" }));
    expect(await screen.findByLabelText(/^Name$/)).toBeVisible();
    expect(mockMutateAsync).not.toHaveBeenCalled();
  });

  it("shows shared production controls directly in All mode without repository actions", async () => {
    const { user } = await renderGithubConfigureStep();
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    expect(
      screen.getByRole("switch", { name: "Include Issues" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Add repository" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /Repository settings for/ }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("radio", { name: "Selected repositories" }),
    );
    expect(
      screen.queryByRole("switch", { name: "Include Issues" }),
    ).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Add repository" }),
    ).toBeVisible();
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  it("creates SharePoint connectors with published-only pages by default", async () => {
    mockMutateAsync.mockResolvedValue({ id: "connector-1" });
    const user = userEvent.setup();
    renderDialog();
    await user.click(screen.getByText("SharePoint"));
    for (const [label, value] of [
      [/^Name$/, "Team handbook"],
      [/^Site URL$/, "https://tenant.sharepoint.com"],
      [/^Tenant ID$/, "test-tenant"],
      [/^Client ID$/, "test-client"],
      [/^Client Secret$/, "test-secret"],
    ] as const) {
      fireEvent.change(screen.getByLabelText(label), { target: { value } });
    }
    await user.click(screen.getByRole("button", { name: /Advanced/ }));
    expect(
      screen.getByRole("combobox", { name: "Page publication status" }),
    ).toHaveTextContent("Published only");
    await user.click(screen.getByRole("button", { name: "Create Connector" }));
    await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
    expect(mockMutateAsync.mock.calls[0][0].config).toMatchObject({
      type: "sharepoint",
      pagePublicationStatus: "published",
      includePages: true,
    });
  });
  // SPDX-SnippetEnd

  describe("rendering", () => {
    it("renders connector type selection on first step", () => {
      renderDialog();

      expect(screen.getByText("Add Connector")).toBeInTheDocument();
      expect(screen.getByText("Jira")).toBeInTheDocument();
      expect(screen.getByText("Confluence")).toBeInTheDocument();
      expect(screen.getByText("GitHub")).toBeInTheDocument();
      expect(screen.getByText("GitLab")).toBeInTheDocument();
      expect(screen.getByText("Asana")).toBeInTheDocument();
      expect(screen.getByText("Linear")).toBeInTheDocument();
      expect(screen.getByText("Salesforce")).toBeInTheDocument();
    });

    it("renders all required fields after selecting a connector type", async () => {
      await renderConfigureStep();

      expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^URL$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Email$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^API Token$/)).toBeInTheDocument();
    });

    it("renders Create Connector and Back buttons in configure step", async () => {
      await renderConfigureStep();

      expect(
        screen.getByRole("button", { name: "Create Connector" }),
      ).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Back" })).toBeInTheDocument();
    });

    it("opens on General with advanced fields hidden", async () => {
      await renderConfigureStep();

      expect(
        screen.getByRole("button", { name: /Advanced/ }),
      ).toBeInTheDocument();
      // Cloud Instance is now in the main form, not Advanced
      expect(screen.getByText("Cloud Instance")).toBeInTheDocument();
      // Advanced-only fields should not be visible when collapsed
      expect(screen.getByText(/Project Keys/)).not.toBeVisible();
    });
  });

  describe("Advanced section", () => {
    it("shows Jira-specific fields when expanded with Jira selected", async () => {
      const { user } = await renderConfigureStep();

      await user.click(screen.getByRole("button", { name: /Advanced/ }));

      await waitFor(() => {
        expect(screen.getByText(/Project Keys/)).toBeInTheDocument();
      });
      expect(screen.getByText(/JQL Query/)).toBeInTheDocument();
    });

    it("preserves inputs when switching between General and Advanced", async () => {
      const { user } = await renderConfigureStep();

      // Expand
      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(screen.getByText(/Project Keys/)).toBeInTheDocument();
      });

      await user.type(screen.getByLabelText(/Project Keys/), "DOCS");
      await user.click(screen.getByRole("button", { name: "General" }));
      await waitFor(() => {
        expect(screen.getByText(/Project Keys/)).not.toBeVisible();
      });
      await user.click(screen.getByRole("button", { name: "Advanced" }));
      expect(screen.getByLabelText(/Project Keys/)).toHaveValue("DOCS");
    });

    it("does not duplicate the URL field inside Advanced section", async () => {
      const { user } = await renderConfigureStep();

      await user.click(screen.getByRole("button", { name: /Advanced/ }));

      await waitFor(() => {
        expect(screen.getByText(/Project Keys/)).toBeInTheDocument();
      });
      // Only one URL label should exist (the main one, not inside Advanced)
      const urlLabels = screen.getAllByText("URL");
      expect(urlLabels).toHaveLength(1);
    });

    it("shows GitHub file types only when repository files are enabled", async () => {
      const { user } = await renderGithubConfigureStep();

      expect(screen.getByText("Owner")).toBeInTheDocument();
      expect(screen.getByText("Credential")).toBeInTheDocument();
      expect(
        screen.getByLabelText("Labels to Skip (optional)"),
      ).not.toBeVisible();

      await user.click(screen.getByRole("button", { name: /Advanced/ }));

      expect(
        screen.getByRole("switch", { name: "Include Repository Files" }),
      ).toBeVisible();
      expect(
        screen.getByLabelText("Labels to Skip (optional)"),
      ).toBeInTheDocument();
      expect(screen.getByLabelText("File Types (optional)")).not.toBeVisible();

      await user.click(
        screen.getByRole("switch", { name: /Include Repository Files/ }),
      );

      await waitFor(() => {
        expect(
          screen.getByLabelText("File Types (optional)"),
        ).toBeInTheDocument();
      });
    });

    it("keeps GitHub authentication fields out of Advanced", async () => {
      const { user } = await renderGithubConfigureStep();

      await user.click(screen.getByRole("button", { name: /Advanced/ }));

      expect(
        screen.getByRole("switch", { name: "Include Repository Files" }),
      ).toBeVisible();

      expect(screen.getAllByText("Credential")).toHaveLength(1);
    });
  });

  describe("form validation", () => {
    it("returns to General when required fields are missing on submit from Advanced", async () => {
      const { user } = await renderConfigureStep();
      await user.click(screen.getByRole("button", { name: "Advanced" }));
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );
      expect(await screen.findByText("Name is required")).toBeVisible();
      expect(screen.getByLabelText(/^Name$/)).toBeVisible();
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("shows validation error when name is empty", async () => {
      const { user } = await renderConfigureStep();

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(screen.getByText("Name is required")).toBeInTheDocument();
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("shows validation error when URL is empty", async () => {
      const { user } = await renderConfigureStep();

      await user.type(screen.getByLabelText(/^Name$/), "Test Connector");
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(screen.getByText("URL is required")).toBeInTheDocument();
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("shows validation error when email is empty", async () => {
      const { user } = await renderConfigureStep();

      await user.type(screen.getByLabelText(/^Name$/), "Test Connector");
      await user.type(
        screen.getByLabelText(/^URL$/),
        "https://example.atlassian.net",
      );
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(screen.getByText("Email is required")).toBeInTheDocument();
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("shows validation error when API token is empty", async () => {
      const { user } = await renderConfigureStep();

      await user.type(screen.getByLabelText(/^Name$/), "Test Connector");
      await user.type(
        screen.getByLabelText(/^URL$/),
        "https://example.atlassian.net",
      );
      await user.type(screen.getByLabelText(/^Email$/), "user@example.com");
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(screen.getByText("API token is required")).toBeInTheDocument();
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("submits the form with all required fields filled", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderConfigureStep();

      // Use fireEvent.change instead of user.type to avoid timeout from
      // simulating 77+ individual keystrokes across all fields.
      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Test Connector" },
      });
      fireEvent.change(screen.getByLabelText(/^URL$/), {
        target: { value: "https://example.atlassian.net" },
      });
      fireEvent.change(screen.getByLabelText(/^Email$/), {
        target: { value: "user@example.com" },
      });
      fireEvent.change(screen.getByLabelText(/^API Token$/), {
        target: { value: "my-secret-token" },
      });
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Test Connector",
          connectorType: "jira",
          credentials: {
            email: "user@example.com",
            apiToken: "my-secret-token",
          },
          schedule: "0 */6 * * *",
        }),
      );
    });
  });

  /**
   * Asana has a non-standard connector form: no URL field, no email field,
   * `workspaceGid` as the required primary config field instead. These tests
   * ensure that shape is preserved.
   */
  describe("Asana-specific flow", () => {
    async function renderAsanaConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      await user.click(screen.getByText("Asana"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("shows Workspace GID field and hides URL/Email fields", async () => {
      await renderAsanaConfigureStep();

      expect(screen.getByLabelText(/^Workspace GID$/)).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^Personal Access Token$/),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText(/^URL$/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/^Email$/)).not.toBeInTheDocument();
    });

    it("shows validation error when Workspace GID is empty", async () => {
      const { user } = await renderAsanaConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "My Asana" },
      });
      fireEvent.change(screen.getByLabelText(/^Personal Access Token$/), {
        target: { value: "pat-123" },
      });
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(
          screen.getByText("Workspace GID is required"),
        ).toBeInTheDocument();
      });
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("submits with Asana-shaped config (workspaceGid, no URL/email)", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderAsanaConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Engineering Asana" },
      });
      fireEvent.change(screen.getByLabelText(/^Workspace GID$/), {
        target: { value: "1234567890" },
      });
      fireEvent.change(screen.getByLabelText(/^Personal Access Token$/), {
        target: { value: "pat-abc" },
      });
      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });

      const [call] = mockMutateAsync.mock.calls;
      const payload = call[0];

      expect(payload).toMatchObject({
        name: "Engineering Asana",
        connectorType: "asana",
        credentials: { apiToken: "pat-abc" },
      });
      expect(payload.config).toMatchObject({
        type: "asana",
        workspaceGid: "1234567890",
      });
      // Asana credentials must NOT include an email (email field is Jira/Confluence-only)
      expect(payload.credentials).not.toHaveProperty("email");
    });

    it("submits optional projectGids and tagsToSkip as arrays", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderAsanaConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Engineering Asana" },
      });
      fireEvent.change(screen.getByLabelText(/^Workspace GID$/), {
        target: { value: "1234567890" },
      });
      fireEvent.change(screen.getByLabelText(/^Personal Access Token$/), {
        target: { value: "pat-abc" },
      });

      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(screen.getByLabelText(/Project GIDs/)).toBeInTheDocument();
      });

      fireEvent.change(screen.getByLabelText(/Project GIDs/), {
        target: { value: "111, 222" },
      });
      fireEvent.change(screen.getByLabelText(/Tags to Skip/), {
        target: { value: "internal, draft" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });

      const [call] = mockMutateAsync.mock.calls;
      expect(call[0].config).toMatchObject({
        type: "asana",
        workspaceGid: "1234567890",
        projectGids: ["111", "222"],
        tagsToSkip: ["internal", "draft"],
      });
    });
  });

  describe("Web Crawler-specific flow", () => {
    async function renderWebCrawlerConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      await user.click(screen.getByText("Web Crawler"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("shows crawl fields and optional basic auth fields", async () => {
      await renderWebCrawlerConfigureStep();

      expect(screen.getByLabelText(/^Start URL$/)).toBeInTheDocument();
      expect(screen.getByLabelText("Username (optional)")).toBeInTheDocument();
      expect(screen.getByLabelText("Password (optional)")).toBeInTheDocument();
      expect(screen.queryByLabelText(/^Email$/)).not.toBeInTheDocument();
      expect(screen.queryByLabelText(/Token/)).not.toBeInTheDocument();
    });

    it("submits basic auth as connector credentials", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderWebCrawlerConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Intranet" },
      });
      fireEvent.change(screen.getByLabelText(/^Start URL$/), {
        target: { value: "https://intranet.example.com/" },
      });
      fireEvent.change(screen.getByLabelText("Username (optional)"), {
        target: { value: "crawler" },
      });
      fireEvent.change(screen.getByLabelText("Password (optional)"), {
        target: { value: "site-password" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });
      const [call] = mockMutateAsync.mock.calls;
      expect(call[0].credentials).toEqual({
        email: "crawler",
        apiToken: "site-password",
      });
      expect(call[0].config).not.toHaveProperty("username");
    });

    it("requires a username when a password is entered", async () => {
      const { user } = await renderWebCrawlerConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Intranet" },
      });
      fireEvent.change(screen.getByLabelText(/^Start URL$/), {
        target: { value: "https://intranet.example.com/" },
      });
      fireEvent.change(screen.getByLabelText("Password (optional)"), {
        target: { value: "site-password" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      expect(
        await screen.findByText("Enter the username for this password"),
      ).toBeInTheDocument();
      expect(mockMutateAsync).not.toHaveBeenCalled();
    });

    it("submits crawl config without credentials", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderWebCrawlerConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Product Docs" },
      });
      fireEvent.change(screen.getByLabelText(/^Start URL$/), {
        target: { value: "https://docs.example.com/docs/" },
      });

      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(
          screen.getByLabelText(/Include Path Prefixes/),
        ).toBeInTheDocument();
      });
      fireEvent.change(screen.getByLabelText(/Additional Start URLs/), {
        target: { value: "https://news.example.org/" },
      });
      fireEvent.change(screen.getByLabelText(/Additional Allowed Origins/), {
        target: { value: "https://blog.example.org" },
      });
      await user.click(
        screen.getByRole("switch", { name: "Render JavaScript" }),
      );
      fireEvent.change(screen.getByLabelText(/Render Wait/), {
        target: { value: "2000" },
      });
      fireEvent.change(screen.getByLabelText(/Include Path Prefixes/), {
        target: { value: "/docs/, /guides/" },
      });
      fireEvent.change(screen.getByLabelText(/Exclude Selectors/), {
        target: { value: ".sidebar, .toc" },
      });
      fireEvent.change(screen.getByLabelText(/^Max Pages/), {
        target: { value: "100" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });

      const [call] = mockMutateAsync.mock.calls;
      expect(call[0]).toMatchObject({
        name: "Product Docs",
        connectorType: "web_crawler",
      });
      expect(call[0]).not.toHaveProperty("credentials");
      expect(call[0].config).toMatchObject({
        type: "web_crawler",
        startUrl: "https://docs.example.com/docs/",
        additionalStartUrls: ["https://news.example.org/"],
        allowedOrigins: ["https://blog.example.org"],
        renderJavaScript: true,
        renderWaitMs: 2000,
        includePathPrefixes: ["/docs/", "/guides/"],
        excludeSelectors: [".sidebar", ".toc"],
        maxPages: 100,
        maxDepth: 3,
        batchSize: 25,
      });
    });
  });

  describe("Salesforce-specific flow", () => {
    async function renderSalesforceConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      await user.click(screen.getByText("Salesforce"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("shows My Domain and OAuth app credential fields for Salesforce", async () => {
      await renderSalesforceConfigureStep();

      expect(screen.getByLabelText(/^My Domain URL$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Consumer Key$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Consumer Secret$/)).toBeInTheDocument();
    });

    it("does not expose batch size in the salesforce UI", async () => {
      const { user } = await renderSalesforceConfigureStep();

      await user.click(screen.getByRole("button", { name: /Advanced/ }));

      await waitFor(() => {
        expect(screen.getByLabelText(/Objects/)).toBeInTheDocument();
      });
      expect(screen.queryByLabelText(/Batch Size/i)).not.toBeInTheDocument();
    });

    it("submits salesforce payload with transformed objects array", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderSalesforceConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Salesforce Connector" },
      });
      fireEvent.change(screen.getByLabelText(/^My Domain URL$/), {
        target: { value: "https://example.my.salesforce.com" },
      });
      fireEvent.change(screen.getByLabelText(/^Consumer Key$/), {
        target: { value: "consumer-key" },
      });
      fireEvent.change(screen.getByLabelText(/^Consumer Secret$/), {
        target: { value: "consumer-secret" },
      });

      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(screen.getByLabelText(/Objects/)).toBeInTheDocument();
      });
      fireEvent.change(screen.getByLabelText(/Objects/), {
        target: { value: "Account, Contact, Opportunity" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });

      const [call] = mockMutateAsync.mock.calls;
      expect(call[0]).toMatchObject({
        name: "Salesforce Connector",
        connectorType: "salesforce",
        credentials: {
          apiToken: "consumer-secret",
        },
      });
      expect(call[0].config).toMatchObject({
        type: "salesforce",
        authMethod: "oauth_client_credentials",
        clientId: "consumer-key",
        loginUrl: "https://example.my.salesforce.com",
        objects: ["Account", "Contact", "Opportunity"],
      });
    });
  });

  describe("permission sync default", () => {
    beforeEach(() => {
      mockUseEnterpriseFeature.mockReturnValue(true);
      mockHasPermissions.mockReturnValue({ data: true });
    });
    afterEach(() => {
      mockUseEnterpriseFeature.mockReturnValue(false);
      mockHasPermissions.mockReturnValue({ data: false });
    });

    it("defaults supported connectors to source permission sync", async () => {
      await renderConfigureStep();
      expect(
        screen.getByRole("switch", {
          name: "Sync permissions from the source",
        }),
      ).toBeChecked();
    });

    it("places the Jira admin key directly below the permission sync switch", async () => {
      await renderConfigureStep();
      const toggle = screen.getByRole("switch", {
        name: "Sync permissions from the source",
      });
      const adminKey = screen.getByLabelText(/Organization admin API key/);

      expect(toggle.parentElement?.nextElementSibling).toBe(
        adminKey.closest('[data-slot="form-item"]'),
      );
    });

    it("creates the connector with permission sync on when the switch is on", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const user = userEvent.setup();
      renderDialog();
      await user.click(screen.getByText("SharePoint"));
      for (const [label, value] of [
        [/^Name$/, "Team handbook"],
        [/^Site URL$/, "https://tenant.sharepoint.com"],
        [/^Tenant ID$/, "test-tenant"],
        [/^Client ID$/, "test-client"],
        [/^Client Secret$/, "test-secret"],
      ] as const) {
        fireEvent.change(screen.getByLabelText(label), { target: { value } });
      }
      expect(
        screen.getByRole("switch", {
          name: "Sync permissions from the source",
        }),
      ).toBeChecked();

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => expect(mockMutateAsync).toHaveBeenCalledTimes(1));
      const body = mockMutateAsync.mock.calls[0][0];
      expect(body.syncPermissionsFromSource).toBe(true);
      expect(body).not.toHaveProperty("visibility");
    });

    it("keeps permission sync off for a type without support for it", async () => {
      const user = userEvent.setup();
      renderDialog();
      await user.click(screen.getByText("Web Crawler"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });

      expect(
        screen.getByRole("switch", {
          name: "Sync permissions from the source",
        }),
      ).not.toBeChecked();
    });

    it("shows permission sync with all feature flags off", async () => {
      mockUseFeature.mockImplementation(() => false);
      await renderConfigureStep();
      expect(
        screen.getByRole("switch", {
          name: "Sync permissions from the source",
        }),
      ).toBeInTheDocument();

      mockUseFeature.mockImplementation(() => true);
    });
  });

  describe("ServiceNow-specific flow", () => {
    async function renderServiceNowConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      await user.click(screen.getByText("ServiceNow"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("supports auto-sync permissions and offers the article and role-audience config", async () => {
      const { user } = await renderServiceNowConfigureStep();

      expect(connectorSupportsAutoSync("servicenow", false)).toBe(true);

      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(
          screen.getByLabelText(/Include Knowledge Articles/),
        ).toBeInTheDocument();
      });
      // One role-audience input per synced table, keyed by table label.
      expect(screen.getByText(/Role audiences/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Incidents$/)).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^Business Applications$/),
      ).toBeInTheDocument();
    });
  });

  describe("Perforce-specific flow", () => {
    async function renderPerforceConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      await user.click(screen.getByText("Perforce (Helix Core)"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("shows server address, depot paths, username, and token fields", async () => {
      await renderPerforceConfigureStep();

      expect(screen.getByLabelText(/^Server URL$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Depot Paths$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Username$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Login Ticket$/)).toBeInTheDocument();
      // The permission-sync section belongs to the auto-sync-permissions
      // visibility only — the default org-wide selection must not show it.
      expect(screen.queryByLabelText(/^P4 Port$/)).not.toBeInTheDocument();
      expect(
        screen.queryByLabelText(/^Admin Username$/),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByLabelText(/^Admin Password$/),
      ).not.toBeInTheDocument();
    });

    it("supports auto-sync permissions only when the K8s orchestrator feature is on", () => {
      // Perforce permission sync runs from an in-cluster pod; without the
      // orchestrator the type must behave as a non-perm-sync connector.
      expect(connectorSupportsAutoSync("perforce", true)).toBe(true);
      expect(connectorSupportsAutoSync("perforce", false)).toBe(false);
    });

    it("submits perforce payload with transformed depot paths and file types", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderPerforceConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Docs Depot" },
      });
      fireEvent.change(screen.getByLabelText(/^Server URL$/), {
        target: { value: "https://perforce.example.com:8080" },
      });
      fireEvent.change(screen.getByLabelText(/^Depot Paths$/), {
        target: { value: "//depot/docs, //stream/main/specs" },
      });
      fireEvent.change(screen.getByLabelText(/^Username$/), {
        target: { value: "svc-knowledge" },
      });
      fireEvent.change(screen.getByLabelText(/^Login Ticket$/), {
        target: { value: "perforce-ticket" },
      });

      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(screen.getByLabelText(/File Types/)).toBeInTheDocument();
      });
      fireEvent.change(screen.getByLabelText(/File Types/), {
        target: { value: ".md, .yaml" },
      });
      fireEvent.change(screen.getByLabelText(/Exclude Paths/), {
        target: { value: "//depot/docs/generated, //depot/docs/vendor" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });

      const [call] = mockMutateAsync.mock.calls;
      expect(call[0]).toMatchObject({
        name: "Docs Depot",
        connectorType: "perforce",
        credentials: {
          email: "svc-knowledge",
          apiToken: "perforce-ticket",
        },
      });
      expect(call[0].config).toMatchObject({
        type: "perforce",
        serverUrl: "https://perforce.example.com:8080",
        depotPaths: ["//depot/docs", "//stream/main/specs"],
        excludePaths: ["//depot/docs/generated", "//depot/docs/vendor"],
        fileTypes: [".md", ".yaml"],
      });
    });
  });

  describe("M-Files-specific flow", () => {
    async function renderMFilesConfigureStep() {
      const user = userEvent.setup();
      const result = renderDialog();
      // The M-Files tile appears only after its flag arrives with the
      // config query, so the first lookup must await it.
      await user.click(await screen.findByText("M-Files"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });
      return { ...result, user };
    }

    it("hides the M-Files type while the connector gate is off", async () => {
      mockUseFeature.mockImplementation(
        (key) => key !== "kbMfilesConnectorEnabled",
      );
      renderDialog();
      expect(await screen.findByText("Jira")).toBeInTheDocument();
      expect(screen.queryByText("M-Files")).toBeNull();
    });

    it("hides the Authentication Method selector while the OAuth gate is off", async () => {
      mockUseFeature.mockImplementation(
        (key) => key !== "kbMfilesOauthEnabled",
      );
      await renderMFilesConfigureStep();
      expect(screen.queryByText("Authentication Method")).toBeNull();
      // Only the Login Account path remains.
      expect(screen.getByLabelText(/^Username$/)).toBeInTheDocument();
      expect(screen.queryByLabelText(/^OAuth Token Endpoint$/)).toBeNull();
    });

    it("shows every required field without expanding Advanced", async () => {
      const { user } = await renderMFilesConfigureStep();

      expect(
        screen.getByLabelText(/^M-Files Web Service URL$/),
      ).toBeInTheDocument();
      expect(screen.getByLabelText(/^Vault GUID$/)).toBeInTheDocument();
      expect(
        screen.getByRole("combobox", { name: "Authentication Method" }),
      ).toBeInTheDocument();
      // Login Account is the default; its credential fields are on the main
      // form.
      expect(screen.getByLabelText(/^Username$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Password$/)).toBeInTheDocument();

      // Switching to Application Account surfaces every OAuth field on the
      // main form — a collapsed Advanced section must never hide a field
      // that can fail validation.
      await user.click(
        screen.getByRole("combobox", { name: "Authentication Method" }),
      );
      await user.click(
        screen.getByRole("option", { name: "Application Account" }),
      );
      expect(
        screen.getByLabelText(/^OAuth Token Endpoint$/),
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^Authentication Configuration Name$/),
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^Authentication Configuration Scope$/),
      ).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^Application Account Username$/),
      ).toBeInTheDocument();
      // Entra ID client credentials effectively require a scope, so the
      // scope/resource pair must not hide in Advanced.
      expect(screen.getByLabelText(/^Token Audience$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Client ID$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Client Secret$/)).toBeInTheDocument();
      expect(connectorSupportsAutoSync("mfiles", false)).toBe(true);
    });

    it("shows the static parameterless VAF Add On install command", async () => {
      await renderMFilesConfigureStep();

      // The add-on is a hard prerequisite — the connection test and every
      // sync preflight it — so its install panel must be visible without
      // expanding Advanced. The command is one static line: the backend's
      // script route carries the server-resolved package source, and the
      // installer picks the vault interactively, so nothing from the form
      // ever rides in the command.
      expect(screen.getByText(/^Archestra VAF Add On$/)).toBeInTheDocument();
      const command = () =>
        screen.getByText(/mfiles-vaf-add-on\/script/).textContent ?? "";
      expect(command()).toBe(
        `irm '${window.location.origin}/api/mfiles-vaf-add-on/script' | iex`,
      );

      fireEvent.change(screen.getByLabelText(/^M-Files Web Service URL$/), {
        target: { value: "https://mfiles.example.com/m-files" },
      });
      fireEvent.change(screen.getByLabelText(/^Vault GUID$/), {
        target: { value: "C840BE1A-5B47-4AC0-8EF7-835C166C8E24" },
      });
      expect(command()).toBe(
        `irm '${window.location.origin}/api/mfiles-vaf-add-on/script' | iex`,
      );

      // Manual paths live in the docs — a single link, no duplicates. Other
      // fields carry their own "Learn more" links, so match on the target.
      const docsLinks = screen
        .getAllByRole("link", { name: /Learn more/ })
        .filter(
          (link) =>
            link.getAttribute("href") ===
            "https://archestra.ai/docs/knowledge/connectors/m-files#m-files-vaf-add-on",
        );
      expect(docsLinks).toHaveLength(1);
      // The manual path is the mutually exclusive alternative tab: the
      // script tab is pre-selected, and selecting Manual installation swaps
      // in a download of the newest released package.
      expect(
        screen.queryByRole("link", { name: /Download \.mfappx/ }),
      ).not.toBeInTheDocument();
      const manualTab = screen.getByRole("tab", {
        name: /Manual installation/,
      });
      fireEvent.mouseDown(manualTab);
      fireEvent.click(manualTab);
      const downloadLink = screen.getByRole("link", {
        name: /Download \.mfappx/,
      });
      expect(downloadLink).toHaveAttribute(
        "href",
        MOCK_VAF_ADD_ON_DOWNLOAD_URL,
      );
    });

    it("copying the add-on command does not submit the form", async () => {
      const { user } = await renderMFilesConfigureStep();

      fireEvent.change(screen.getByLabelText(/^M-Files Web Service URL$/), {
        target: { value: "https://mfiles.example.com/m-files" },
      });
      fireEvent.change(screen.getByLabelText(/^Vault GUID$/), {
        target: { value: "{C840BE1A-5B47-4AC0-8EF7-835C166C8E24}" },
      });

      // A button inside a form defaults to type="submit"; the copy button
      // must not trigger validation of unrelated required fields.
      await user.click(
        screen.getByRole("button", { name: /Copy to clipboard/ }),
      );
      expect(mockMutateAsync).not.toHaveBeenCalled();
      expect(
        screen.queryByText("OAuth token endpoint is required"),
      ).not.toBeInTheDocument();
    });

    it("flows in workflow order: add-on prerequisite, then the vault it printed, then URL, then authentication", async () => {
      await renderMFilesConfigureStep();

      const addOn = screen.getByText(/^Archestra VAF Add On$/);
      const url = screen.getByLabelText(/^M-Files Web Service URL$/);
      const vaultGuid = screen.getByLabelText(/^Vault GUID$/);
      const auth = screen.getByRole("combobox", {
        name: "Authentication Method",
      });
      const secret = screen.getByLabelText(/^Password$/);
      const follows = (earlier: Element, later: Element) =>
        Boolean(
          earlier.compareDocumentPosition(later) &
          Node.DOCUMENT_POSITION_FOLLOWING,
        );
      expect(follows(addOn, vaultGuid)).toBe(true);
      expect(follows(vaultGuid, url)).toBe(true);
      expect(follows(url, auth)).toBe(true);
      expect(follows(auth, secret)).toBe(true);
    });

    it("submits typed M-Files config", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderMFilesConfigureStep();

      // Login Account is the default; this flow exercises the OAuth path.
      await user.click(
        screen.getByRole("combobox", { name: "Authentication Method" }),
      );
      await user.click(
        screen.getByRole("option", { name: "Application Account" }),
      );

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Engineering M-Files" },
      });
      fireEvent.change(screen.getByLabelText(/^M-Files Web Service URL$/), {
        target: { value: "https://mfiles.example.com/m-files" },
      });
      // Bare GUID paste — the submit transform must brace-wrap it into the
      // format the backend requires.
      fireEvent.change(screen.getByLabelText(/^Vault GUID$/), {
        target: { value: "C840BE1A-5B47-4AC0-8EF7-835C166C8E24" },
      });
      fireEvent.change(screen.getByLabelText(/^Client ID$/), {
        target: { value: "00000000-0000-0000-0000-000000000042" },
      });
      fireEvent.change(screen.getByLabelText(/^Client Secret$/), {
        target: { value: "oauth-client-secret" },
      });
      fireEvent.change(screen.getByLabelText(/^OAuth Token Endpoint$/), {
        target: {
          value: "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
        },
      });
      fireEvent.change(
        screen.getByLabelText(/^Authentication Configuration Name$/),
        { target: { value: "Entra ID" } },
      );
      fireEvent.change(
        screen.getByLabelText(/^Authentication Configuration Scope$/),
        { target: { value: "technical" } },
      );
      fireEvent.change(
        screen.getByLabelText(/^Application Account Username$/),
        {
          target: { value: String.raw`integration\archestra` },
        },
      );
      fireEvent.change(screen.getByLabelText(/^Token Audience$/), {
        target: { value: "api://m-files/.default" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Engineering M-Files",
          connectorType: "mfiles",
          syncPermissionsFromSource: false,
          credentials: {
            email: "00000000-0000-0000-0000-000000000042",
            apiToken: "oauth-client-secret",
          },
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{C840BE1A-5B47-4AC0-8EF7-835C166C8E24}",
            authMethod: "oauth_client_credentials",
            oauthTokenEndpoint:
              "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
            oauthAuthConfig: "Entra ID",
            oauthAuthConfigScope: "technical",
            oauthAccountName: String.raw`integration\archestra`,
            oauthScope: "api://m-files/.default",
          },
        }),
      );
    });

    it("submits a Login Account connector with username/password credentials", async () => {
      mockMutateAsync.mockResolvedValue({ id: "connector-1" });
      const { user } = await renderMFilesConfigureStep();

      fireEvent.change(screen.getByLabelText(/^Name$/), {
        target: { value: "Vault Docs" },
      });
      fireEvent.change(screen.getByLabelText(/^M-Files Web Service URL$/), {
        target: { value: "https://mfiles.example.com/m-files" },
      });
      fireEvent.change(screen.getByLabelText(/^Vault GUID$/), {
        target: { value: "{C840BE1A-5B47-4AC0-8EF7-835C166C8E24}" },
      });
      fireEvent.change(screen.getByLabelText(/^Username$/), {
        target: { value: "svc-archestra" },
      });
      fireEvent.change(screen.getByLabelText(/^Password$/), {
        target: { value: "vault-password" },
      });

      await user.click(
        screen.getByRole("button", { name: "Create Connector" }),
      );

      await waitFor(() => {
        expect(mockMutateAsync).toHaveBeenCalledTimes(1);
      });
      expect(mockMutateAsync).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Vault Docs",
          connectorType: "mfiles",
          credentials: {
            email: "svc-archestra",
            apiToken: "vault-password",
          },
          // No authMethod and no OAuth fields: the default Login Account
          // submit strips the seeded OAuth presets.
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{C840BE1A-5B47-4AC0-8EF7-835C166C8E24}",
          },
        }),
      );
    });

    it("switches to Application Account credentials", async () => {
      const { user } = await renderMFilesConfigureStep();

      // The optional Windows domain of the default Login Account path lives
      // in Advanced with the other tuning.
      await user.click(screen.getByRole("button", { name: /Advanced/ }));
      await waitFor(() => {
        expect(
          screen.getByLabelText(/^Windows Domain \(optional\)$/),
        ).toBeInTheDocument();
      });

      await user.click(screen.getByRole("button", { name: "General" }));
      await user.click(
        screen.getByRole("combobox", { name: "Authentication Method" }),
      );
      await user.click(
        screen.getByRole("option", {
          name: "Application Account",
        }),
      );

      expect(screen.getByLabelText(/^Client ID$/)).toBeInTheDocument();
      expect(screen.getByLabelText(/^Client Secret$/)).toBeInTheDocument();
      expect(
        screen.getByLabelText(/^OAuth Token Endpoint$/),
      ).toBeInTheDocument();
      expect(screen.queryByLabelText(/^Password$/)).not.toBeInTheDocument();
      expect(
        screen.queryByLabelText(/^Windows Domain \(optional\)$/),
      ).not.toBeInTheDocument();
    });
  });

  describe("auto-sync upstream requirements", () => {
    beforeEach(() => {
      mockUseEnterpriseFeature.mockReturnValue(true);
      mockHasPermissions.mockReturnValue({ data: true });
    });
    afterEach(() => {
      mockUseEnterpriseFeature.mockReturnValue(false);
      mockHasPermissions.mockReturnValue({ data: false });
      mockUseFeature.mockImplementation(() => true);
    });

    /**
     * Every connector that offers auto-sync permissions, with the credential
     * field an admin would fix when the mirrored audiences come back empty,
     * and the docs section that spells the setup out. A connector missing
     * from this table would ship a visibility whose upstream cost the form
     * never states.
     */
    const CREDENTIAL_REQUIREMENTS: ReadonlyArray<
      [connector: string, credentialField: string, docsAnchor: string]
    > = [
      ["Jira", "API Token", "jira-auto-sync-permissions"],
      ["Confluence", "API Token", "confluence-auto-sync-permissions"],
      ["GitHub", "Personal Access Token", "github-auto-sync-permissions"],
      ["GitLab", "Personal Access Token", "gitlab-auto-sync-permissions"],
      ["Linear", "Personal Access Token", "linear-auto-sync-permissions"],
      ["ServiceNow", "Password", "servicenow-auto-sync-permissions"],
      ["Notion", "Integration Token", "notion-auto-sync-permissions"],
      ["SharePoint", "Client Secret", "sharepoint-auto-sync-permissions"],
      [
        "Google Drive",
        "Service Account JSON Key",
        "google-drive-auto-sync-permissions",
      ],
      ["Dropbox", "Access Token", "dropbox-auto-sync-permissions"],
      ["Asana", "Personal Access Token", "asana-auto-sync-permissions"],
      ["Outline", "API Key", "outline-auto-sync-permissions"],
      ["OneDrive", "Client Secret", "onedrive-auto-sync-permissions"],
      ["Salesforce", "Consumer Secret", "salesforce-auto-sync-permissions"],
      // Perforce's own credential is the *content* identity's login ticket;
      // permission sync signs in as the admin account in its own section.
      [
        "Perforce (Helix Core)",
        "Admin Password",
        "perforce-auto-sync-permissions",
      ],
      ["M-Files", "Password", "m-files-auto-sync-permissions"],
    ];

    it.each(CREDENTIAL_REQUIREMENTS)(
      "points %s's %s field at its own setup docs",
      async (connector, credentialField, docsAnchor) => {
        const user = userEvent.setup();
        renderDialog();
        await user.click(screen.getByText(connector));
        await waitFor(() => {
          expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
        });

        const field = screen.getByLabelText(credentialField);
        const formItem = field.closest('[data-slot="form-item"]');
        expect(formItem).not.toBeNull();
        // The dialog header carries a "Learn more" of its own, so the field's
        // link is found by scoping to the field, and identified by its anchor.
        expect(
          within(formItem as HTMLElement).getByRole("link", {
            name: /Learn more/,
          }),
        ).toHaveAttribute(
          "href",
          `https://archestra.ai/docs/knowledge/connectors/${docsAnchor.replace("-auto-sync-permissions", "")}#${docsAnchor}`,
        );
      },
    );

    it("drops the requirement when the visibility is not auto-sync", async () => {
      const { user } = await renderConfigureStep(); // Jira defaults to auto-sync

      await user.click(
        screen.getByRole("switch", {
          name: "Sync permissions from the source",
        }),
      );

      const apiToken = screen.getByLabelText("API Token");
      const formItem = apiToken.closest(
        '[data-slot="form-item"]',
      ) as HTMLElement;
      expect(
        within(formItem).queryByRole("link", { name: /Learn more/ }),
      ).not.toBeInTheDocument();
    });

    it("keeps GitHub credential selection unified with a link to credential management", async () => {
      await renderGithubConfigureStep();
      expect(
        screen.getByRole("combobox", { name: "Credential" }),
      ).toBeVisible();
      expect(
        screen.queryByText("GitHub App Configuration"),
      ).not.toBeInTheDocument();
      expect(
        screen.queryByText("Authentication Method"),
      ).not.toBeInTheDocument();
      expect(
        screen.getByRole("link", { name: /Manage credentials/ }),
      ).toHaveAttribute("href", "/settings/credentials");
    });

    it("names credential management without linking a reader who cannot open Settings", async () => {
      vi.mocked(useSettingsAreaAccess).mockReturnValue(false);
      await renderGithubConfigureStep();
      expect(screen.getByText("Manage credentials")).toBeVisible();
      expect(
        screen.queryByRole("link", { name: /Manage credentials/ }),
      ).not.toBeInTheDocument();
    });
    it("moves Google Drive's requirement to the mode picker when one account authorizes", async () => {
      mockUseFeature.mockImplementation((key: string) =>
        key === "kbGoogleDriveOAuth"
          ? { configured: true, redirectUri: "https://archestra.test/callback" }
          : true,
      );
      const user = userEvent.setup();
      renderDialog();
      await user.click(screen.getByText("Google Drive"));
      await waitFor(() => {
        expect(screen.getByLabelText(/^Name$/)).toBeInTheDocument();
      });

      await user.click(screen.getByRole("combobox", { name: /reach Drive/ }));
      await user.click(
        screen.getByRole("option", { name: /One Google account/ }),
      );

      // Nothing is pasted in this mode — the account is granted through
      // Google — so the mode picker is the closest thing to a credential.
      await waitFor(() => {
        expect(
          screen.queryByLabelText("Service Account JSON Key"),
        ).not.toBeInTheDocument();
      });
      const modeItem = screen
        .getByRole("combobox", { name: /reach Drive/ })
        .closest('[data-slot="form-item"]') as HTMLElement;
      expect(
        within(modeItem).getByRole("link", { name: /Learn more/ }),
      ).toHaveAttribute(
        "href",
        "https://archestra.ai/docs/knowledge/connectors/google-drive#google-drive-auto-sync-permissions",
      );
    });
  });
});
