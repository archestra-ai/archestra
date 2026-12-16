import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { NetworkPolicyFields } from "@/components/network-policy-fields";
import { useFeature } from "@/lib/config/config.query";
import {
  useBulkDeleteEnvironments,
  useCreateEnvironment,
  useDeleteEnvironment,
  useEnvironments,
  useK8sCapabilities,
  useUpdateEnvironment,
} from "@/lib/environment.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useAppaGithubSync,
  useCheckEnvironmentFolders,
} from "@/lib/openappa-github-sync.query";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateDefaultEnvironment,
} from "@/lib/organization.query";
import { EnvironmentsSection } from "./environments-section";

vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/environment.query", () => ({
  useBulkDeleteEnvironments: vi.fn(),
  useCreateEnvironment: vi.fn(),
  useDeleteEnvironment: vi.fn(),
  useEnvironments: vi.fn(),
  useK8sCapabilities: vi.fn(),
  useUpdateEnvironment: vi.fn(),
}));

vi.mock("@/components/search-input", () => ({
  SearchInput: ({
    placeholder,
    value,
    onSearchChange,
  }: {
    placeholder?: string;
    value: string;
    onSearchChange: (value: string) => void;
  }) => (
    <input
      aria-label={placeholder}
      value={value}
      onChange={(event) => onSearchChange(event.target.value)}
    />
  ),
}));

vi.mock("@/components/filter-bar", () => ({
  CollectionFilters: ({ children }: { children: React.ReactNode }) => (
    <div>{children}</div>
  ),
  FilterBar: ({
    search,
    children,
    onClearFilters,
  }: {
    search?: React.ReactNode;
    children: React.ReactNode;
    onClearFilters?: () => void;
  }) => (
    <div>
      {search}
      {children}
      {onClearFilters ? (
        <button type="button" onClick={onClearFilters}>
          Clear filters
        </button>
      ) : null}
    </div>
  ),
  FilterSelect: ({
    value,
    onValueChange,
    placeholder,
    items,
  }: {
    value: string;
    onValueChange: (value: string) => void;
    placeholder: string;
    items: Array<{ value: string; label: string }>;
  }) => (
    <select
      aria-label={placeholder}
      value={value}
      onChange={(event) => onValueChange(event.target.value)}
    >
      {items.map((item) => (
        <option key={item.value} value={item.value}>
          {item.label}
        </option>
      ))}
    </select>
  ),
  filterSearchClass: "",
  filterControlClass: () => "",
}));

vi.mock("@/components/ui/data-table", () => ({
  DataTable: ({
    data,
    filteredEmptyMessage,
  }: {
    data: Array<{ id: string; name: string }>;
    filteredEmptyMessage: string;
  }) => (
    <div data-testid="environment-table">
      {data.length > 0
        ? data.map((row) => <div key={row.id}>{row.name}</div>)
        : filteredEmptyMessage}
    </div>
  ),
}));

vi.mock("@/components/ui/bulk-actions-bar", () => ({
  BulkActions: () => null,
}));
vi.mock("@/components/ui/bulk-actions-context", () => ({
  BulkActionsScope: ({ children }: { children: React.ReactNode }) => (
    <>{children}</>
  ),
}));
vi.mock("@/components/form-dialog", () => ({
  FormDialog: ({
    open,
    title,
    description,
    children,
  }: {
    open: boolean;
    title: React.ReactNode;
    description?: React.ReactNode;
    children: React.ReactNode;
  }) =>
    open ? (
      <section role="dialog" aria-label={String(title)}>
        <div data-testid="dialog-description">{description}</div>
        {children}
      </section>
    ) : null,
}));
vi.mock("@/components/delete-confirm-dialog", () => ({
  DeleteConfirmDialog: () => null,
}));
vi.mock("./environment-resource-defaults-dialog", () => ({
  EnvironmentResourceDefaultsDialog: () => null,
}));
vi.mock("@/lib/entity-labels.query");
vi.mock("@/lib/openappa-github-sync.query", () => ({
  useAppaGithubSync: vi.fn(() => ({ data: undefined, refetch: vi.fn() })),
  useCheckEnvironmentFolders: vi.fn(() => vi.fn()),
}));

const mutation = { mutate: vi.fn(), isPending: false };
const publicInternetPolicy = {
  egressMode: "unrestricted" as const,
  domainPreset: "none" as const,
  allowedDomains: [],
  allowedCidrs: [],
};

/** The section's reads and writes, as each test starts with them. */
function mockSection() {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/settings/environments");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useFeature).mockImplementation((feature) =>
    feature === "environmentNamespaces" ? [] : false,
  );
  vi.mocked(useOrganization).mockReturnValue({
    isSuccess: true,
  } as ReturnType<typeof useOrganization>);
  vi.mocked(useDefaultEnvironment).mockReturnValue({
    name: "Default",
    namespace: "archestra",
    description: null,
    networkPolicy: publicInternetPolicy,
    validationRegex: null,
    trustedImageRegistries: null,
  });
  vi.mocked(useEnvironments).mockReturnValue({
    data: {
      environments: [
        makeEnvironment({
          id: "internal",
          name: "Internal tools",
          namespace: "private-services",
          networkPolicy: {
            egressMode: "restricted",
            domainPreset: "none",
            allowedDomains: [],
            allowedCidrs: ["10.0.0.0/8"],
          },
        }),
        makeEnvironment({
          id: "public",
          name: "Public tools",
          namespace: "internet-services",
          networkPolicy: publicInternetPolicy,
        }),
        makeEnvironment({
          id: "inherited",
          name: "Inherited policy",
          namespace: "shared-services",
          networkPolicy: null,
        }),
        makeEnvironment({
          id: "offline",
          name: "Offline",
          namespace: "isolated",
          networkPolicy: {
            egressMode: "off",
            domainPreset: "none",
            allowedDomains: [],
            allowedCidrs: [],
          },
        }),
      ],
      defaultAssignedCatalogCount: 0,
    },
    isFetching: false,
  } as unknown as ReturnType<typeof useEnvironments>);
  vi.mocked(useK8sCapabilities).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useK8sCapabilities>);
  vi.mocked(useBulkDeleteEnvironments).mockReturnValue(
    mutation as unknown as ReturnType<typeof useBulkDeleteEnvironments>,
  );
  vi.mocked(useCreateEnvironment).mockReturnValue(
    mutation as unknown as ReturnType<typeof useCreateEnvironment>,
  );
  vi.mocked(useUpdateEnvironment).mockReturnValue(
    mutation as unknown as ReturnType<typeof useUpdateEnvironment>,
  );
  vi.mocked(useDeleteEnvironment).mockReturnValue(
    mutation as unknown as ReturnType<typeof useDeleteEnvironment>,
  );
  vi.mocked(useUpdateDefaultEnvironment).mockReturnValue(
    mutation as unknown as ReturnType<typeof useUpdateDefaultEnvironment>,
  );
}

describe("EnvironmentsSection filters", () => {
  beforeEach(mockSection);

  test("searches the visible name and namespace fields", () => {
    render(<EnvironmentsSection canEdit canDelete />);

    fireEvent.change(
      screen.getByRole("textbox", {
        name: "Search by name or namespace",
      }),
      { target: { value: "private-services" } },
    );

    const table = within(screen.getByTestId("environment-table"));
    expect(table.getByText("Internal tools")).toBeInTheDocument();
    expect(table.queryByText("Default")).not.toBeInTheDocument();
    expect(table.queryByText("Public tools")).not.toBeInTheDocument();
  });

  test("filters inherited policies by their effective egress mode", () => {
    render(<EnvironmentsSection canEdit canDelete />);

    fireEvent.change(
      screen.getByRole("combobox", { name: "Filter by network egress" }),
      { target: { value: "unrestricted" } },
    );

    const table = within(screen.getByTestId("environment-table"));
    expect(table.getByText("Default")).toBeInTheDocument();
    expect(table.getByText("Public tools")).toBeInTheDocument();
    expect(table.getByText("Inherited policy")).toBeInTheDocument();
    expect(table.queryByText("Internal tools")).not.toBeInTheDocument();
    expect(table.queryByText("Offline")).not.toBeInTheDocument();
  });

  test("clears the URL-backed label filter", () => {
    const replace = vi.fn();
    vi.mocked(useRouter).mockReturnValue({
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("labels=region%3Anorth") as ReturnType<
        typeof useSearchParams
      >,
    );

    render(<EnvironmentsSection canEdit canDelete />);

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    expect(replace).toHaveBeenCalledWith("/settings/environments", {
      scroll: false,
    });
  });

  test("keeps infrequently used environment controls collapsed", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("create=1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useFeature).mockImplementation((feature) => {
      if (feature === "environmentNamespaces") return [];
      if (feature === "orchestratorK8sRuntime") return true;
      return false;
    });

    render(<EnvironmentsSection canEdit canDelete />);

    expect(
      screen.getByRole("link", { name: /Learn more/ }),
    ).toBeInTheDocument();
    // A new environment has no id to grant on yet, so it has no access
    // section, and access is never a switch on the form.
    expect(
      screen.getByRole("button", { name: "Network Egress Policy" }),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Permissions" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Restricted")).not.toBeInTheDocument();
    expect(
      screen.getByText(/IPv4 or IPv6 CIDR ranges that workloads/),
    ).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Allowed CIDRs help" }),
    ).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Validation rule")).not.toBeInTheDocument();
    expect(
      screen.queryByLabelText("Trusted image registries"),
    ).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Advanced" }));

    expect(screen.getByLabelText("Validation rule")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Trusted image registries"),
    ).toBeInTheDocument();
  });
});

describe("environment folders under Git sync", () => {
  beforeEach(mockSection);

  test("a rename shows the folders' pull request before it saves, then follows it", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("edit=public") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useFeature).mockImplementation((feature) =>
      feature === "environmentNamespaces" ? [] : feature === "openappaEnabled",
    );
    const check = vi.fn(
      () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                delivery: "pull_request",
                outcome: "moves",
                changes: [
                  "Renames environments/public-tools to environments/public-tools-v2: the environment is named Public tools v2 now.",
                ],
                documents: [],
              }),
            0,
          ),
        ),
    );
    vi.mocked(useCheckEnvironmentFolders).mockReturnValue(
      check as unknown as ReturnType<typeof useCheckEnvironmentFolders>,
    );
    const folders = {
      state: "pull_open" as const,
      changes: [],
      pull: { number: 18, url: "https://github.com/acme/policies/pull/18" },
      autoMerge: true,
      checkedAt: "2026-12-15T10:00:00.000Z",
    };
    const refetch = vi.fn().mockResolvedValue({
      data: {
        environmentFolders: {
          ...folders,
          checkedAt: "2026-12-15T09:00:00.000Z",
        },
      },
    });
    vi.mocked(useAppaGithubSync).mockReturnValue({
      data: {
        enabled: true,
        source: { repository: "acme/policies" },
        environmentFolders: folders,
      },
      refetch,
    } as unknown as ReturnType<typeof useAppaGithubSync>);
    mutation.mutate.mockImplementation((_variables, options) =>
      options?.onSuccess?.({ id: "public" }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EnvironmentsSection canEdit canDelete />
      </QueryClientProvider>,
    );
    const editor = within(screen.getByRole("dialog"));
    fireEvent.change(editor.getByPlaceholderText("e.g. Production"), {
      target: { value: "Public tools v2" },
    });
    fireEvent.click(editor.getByRole("button", { name: "Save" }));

    // Under Git sync, the dialog opens at once and reads what the save
    // writes there.
    expect(
      screen.getByRole("dialog", {
        name: "Rename Public tools to Public tools v2?",
        hidden: true,
      }),
    ).toHaveTextContent(
      "Checking what the save changes on the policy repository…",
    );

    // The editor stays open under it: a modal that hides the rest from the
    // accessibility tree here, where the dialog is not portalled over it.
    const asked = await screen.findByRole("dialog", {
      name: "Rename Public tools to Public tools v2?",
      hidden: true,
    });
    expect(check).toHaveBeenCalledWith({
      environmentId: "public",
      name: "Public tools v2",
    });
    await waitFor(() =>
      expect(asked).toHaveTextContent(
        "Renames environments/public-tools to environments/public-tools-v2",
      ),
    );
    // Nothing is saved until it is confirmed.
    expect(mutation.mutate).not.toHaveBeenCalled();

    fireEvent.click(
      within(asked).getByRole("button", {
        name: "Rename environment",
        hidden: true,
      }),
    );
    await waitFor(() =>
      expect(mutation.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "public",
          body: expect.objectContaining({ name: "Public tools v2" }),
          quiet: true,
        }),
        expect.anything(),
      ),
    );
    const running = await screen.findByRole("dialog", {
      name: "Renaming Public tools to Public tools v2",
      hidden: true,
    });
    await waitFor(() =>
      expect(running).toHaveTextContent(
        "Public tools renamed to Public tools v2",
      ),
    );
    expect(running).toHaveTextContent("#18");
    expect(running).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
  });

  test("under Git sync, a new environment that could not be created says why on its row, and the dialog can be closed", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("create=1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useFeature).mockImplementation((feature) =>
      feature === "environmentNamespaces" ? [] : feature === "openappaEnabled",
    );
    vi.mocked(useAppaGithubSync).mockReturnValue({
      data: { enabled: true, source: { repository: "acme/policies" } },
      refetch: vi.fn(),
    } as unknown as ReturnType<typeof useAppaGithubSync>);
    mutation.mutate.mockImplementation((_variables, options) =>
      options?.onError?.(new Error("An environment named Audit exists")),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EnvironmentsSection canEdit canDelete />
      </QueryClientProvider>,
    );
    const editor = within(screen.getByRole("dialog"));
    fireEvent.change(editor.getByPlaceholderText("e.g. Production"), {
      target: { value: "Audit" },
    });
    fireEvent.click(editor.getByRole("button", { name: "Save" }));
    const running = await screen.findByRole("dialog", {
      name: "Creating Audit",
      hidden: true,
    });
    await waitFor(() =>
      expect(running).toHaveTextContent(
        "Audit was not created: An environment named Audit exists",
      ),
    );
    expect(
      within(running).getByRole("button", { name: "Close", hidden: true }),
    ).toBeEnabled();
  });

  test("under Git sync, a new environment is created at once, with no preview, and its folder's pull request is followed", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("create=1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useFeature).mockImplementation((feature) =>
      feature === "environmentNamespaces" ? [] : feature === "openappaEnabled",
    );
    const check = vi.fn();
    vi.mocked(useCheckEnvironmentFolders).mockReturnValue(
      check as unknown as ReturnType<typeof useCheckEnvironmentFolders>,
    );
    const folders = {
      state: "pull_open" as const,
      changes: [],
      pull: { number: 19, url: "https://github.com/acme/policies/pull/19" },
      autoMerge: true,
      checkedAt: "2026-12-15T10:00:00.000Z",
    };
    const refetch = vi.fn().mockResolvedValue({
      data: {
        environmentFolders: {
          ...folders,
          checkedAt: "2026-12-15T09:00:00.000Z",
        },
      },
    });
    vi.mocked(useAppaGithubSync).mockReturnValue({
      data: {
        enabled: true,
        source: { repository: "acme/policies" },
        environmentFolders: folders,
      },
      refetch,
    } as unknown as ReturnType<typeof useAppaGithubSync>);
    mutation.mutate.mockImplementation((_variables, options) =>
      options?.onSuccess?.({ id: "audit" }),
    );
    render(
      <QueryClientProvider client={new QueryClient()}>
        <EnvironmentsSection canEdit canDelete />
      </QueryClientProvider>,
    );
    const editor = within(screen.getByRole("dialog"));
    fireEvent.change(editor.getByPlaceholderText("e.g. Production"), {
      target: { value: "Audit" },
    });
    fireEvent.click(editor.getByRole("button", { name: "Save" }));

    const running = await screen.findByRole("dialog", {
      name: "Creating Audit",
      hidden: true,
    });
    expect(check).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mutation.mutate).toHaveBeenCalledWith(
        // The dialog says it was created: no toast says it over it.
        expect.objectContaining({ name: "Audit", quiet: true }),
        expect.anything(),
      ),
    );
    await waitFor(() => expect(running).toHaveTextContent("Audit created"));
    expect(running).toHaveTextContent("#19");
    expect(
      within(running).queryByRole("button", {
        name: "Create environment",
        hidden: true,
      }),
    ).toBeNull();
  });
});

describe("environment editor links", () => {
  test.each(["edit=public&section=egress", "edit=default&section=egress"])(
    "a link to an egress policy (%s) opens the editor on that section",
    (search) => {
      vi.mocked(useSearchParams).mockReturnValue(
        new URLSearchParams(search) as unknown as ReturnType<
          typeof useSearchParams
        >,
      );
      render(
        <QueryClientProvider client={new QueryClient()}>
          <EnvironmentsSection canEdit canDelete />
        </QueryClientProvider>,
      );
      const dialog = within(screen.getByRole("dialog"));

      expect(
        dialog.getByText(
          "Configure outbound network access for workloads in this environment.",
        ),
      ).toBeVisible();
      expect(dialog.getByPlaceholderText("e.g. Production")).not.toBeVisible();
    },
  );
});

describe("NetworkPolicyFields", () => {
  test("guides Public internet CIDR exceptions at the point of configuration", () => {
    render(
      <NetworkPolicyFields
        egressMode="unrestricted"
        setEgressMode={vi.fn()}
        domainPreset="none"
        setDomainPreset={vi.fn()}
        allowedDomainsText=""
        setAllowedDomainsText={vi.fn()}
        allowedCidrsText="10.20.0.0/16"
        setAllowedCidrsText={vi.fn()}
        supportsFqdn={false}
        enforcementStatus="verified-enforced"
        baselineLoaded
        disabled={false}
      />,
    );

    expect(screen.getByLabelText("Additional allowed CIDRs")).toBeEnabled();
    expect(
      screen.getByText(/allow in addition to public internet/),
    ).toBeInTheDocument();
    const floorLinks = screen.getAllByRole("link", {
      name: /View blocked ranges/,
    });
    expect(floorLinks).toHaveLength(2);
    for (const link of floorLinks) {
      expect(link).toHaveAttribute(
        "href",
        expect.stringContaining("#the-public-internet-floor"),
      );
    }
  });
});

function makeEnvironment(overrides: {
  id: string;
  name: string;
  namespace: string;
  networkPolicy: ReturnType<typeof useDefaultEnvironment>["networkPolicy"];
}) {
  return {
    organizationId: "organization-id",
    description: null,
    validationRegex: null,
    trustedImageRegistries: null,
    labels: [],
    sortOrder: 0,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    assignedCatalogCount: 0,
    ...overrides,
  };
}
