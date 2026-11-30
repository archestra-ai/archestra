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
    headerExtra,
    children,
  }: {
    open: boolean;
    title: React.ReactNode;
    description?: React.ReactNode;
    headerExtra?: React.ReactNode;
    children: React.ReactNode;
  }) =>
    open ? (
      <section role="dialog" aria-label={String(title)}>
        <div data-testid="dialog-description">{description}</div>
        {headerExtra}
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

// Radix Select uses scrollIntoView and pointer capture
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const mutation = { mutate: vi.fn(), isPending: false };
const publicInternetPolicy = {
  egressMode: "unrestricted" as const,
  domainPreset: "none" as const,
  allowedDomains: [],
  allowedCidrs: [],
};

describe("EnvironmentsSection filters", () => {
  beforeEach(() => {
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
  });

  test("searches the visible name and namespace fields", () => {
    render(<EnvironmentsSection canEdit />);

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
    render(<EnvironmentsSection canEdit />);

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

    render(<EnvironmentsSection canEdit />);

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

    render(<EnvironmentsSection canEdit />);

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

describe("environment name", () => {
  test("a name another environment has, the built-in Default included, is refused at the field", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("create=1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<EnvironmentsSection canEdit />);
    const dialog = within(screen.getByRole("dialog"));
    const name = dialog.getByRole("textbox", { name: /^Name \*$/ });
    const save = dialog.getByRole("button", { name: "Save" });

    for (const taken of ["default", " internal  TOOLS "]) {
      fireEvent.change(name, { target: { value: taken } });

      expect(
        dialog.getByText("An environment with this name already exists."),
      ).toBeVisible();
      expect(name).toBeInvalid();
      expect(save).toBeDisabled();
    }

    fireEvent.change(name, { target: { value: "Staging" } });

    expect(
      dialog.queryByText("An environment with this name already exists."),
    ).not.toBeInTheDocument();
    expect(save).toBeEnabled();
  });
});

describe("environment dialog: what stops a save", () => {
  function openCreateDialog() {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("create=1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    render(<EnvironmentsSection canEdit />);
    const dialog = within(screen.getByRole("dialog"));
    return {
      dialog,
      save: dialog.getByRole("button", { name: "Save" }),
      section: (name: string) => dialog.getByRole("button", { name }),
    };
  }

  test("marks the section whose error keeps Save disabled, and keeps that error in view", () => {
    const { dialog, save, section } = openCreateDialog();
    fireEvent.change(dialog.getByRole("textbox", { name: /^Name \*$/ }), {
      target: { value: "Staging" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Advanced" }));
    fireEvent.change(dialog.getByLabelText("Validation rule"), {
      target: { value: "([" },
    });
    // Collapsing the block must not hide the reason Save is disabled.
    fireEvent.click(dialog.getByRole("button", { name: "Advanced" }));
    expect(dialog.getByText("Not a valid regular expression")).toBeVisible();

    fireEvent.click(section("Network Egress Policy"));

    expect(save).toBeDisabled();
    expect(section("General")).toHaveAccessibleDescription("1 field to fix");
    expect(section("Network Egress Policy")).not.toHaveAccessibleDescription();

    fireEvent.click(section("General"));
    fireEvent.change(dialog.getByLabelText("Validation rule"), {
      target: { value: "^ok$" },
    });

    expect(section("General")).not.toHaveAccessibleDescription();
    expect(save).toBeEnabled();
  });

  test("a name not typed yet is marked only once its field is out of view", () => {
    const { save, section } = openCreateDialog();

    expect(save).toBeDisabled();
    expect(section("General")).not.toHaveAccessibleDescription();

    fireEvent.click(section("Network Egress Policy"));

    expect(section("General")).toHaveAccessibleDescription("1 field to fix");
  });

  test("names a wrong allowlist entry at its field before the save is sent", async () => {
    const { dialog, save, section } = openCreateDialog();
    fireEvent.change(dialog.getByRole("textbox", { name: /^Name \*$/ }), {
      target: { value: "Staging" },
    });
    fireEvent.click(section("Network Egress Policy"));
    const cidrs = dialog.getByLabelText("Allowed CIDRs");

    fireEvent.change(cidrs, {
      target: { value: "10.0.0.0/8\nnot-a-cidr\n999.1.1.1/33" },
    });

    expect(cidrs).toBeInvalid();
    expect(cidrs).toHaveAccessibleDescription(
      '"not-a-cidr" is not a CIDR range. Use one such as 203.0.113.0/24 or 2001:db8::/32.',
    );
    expect(save).toBeDisabled();
    fireEvent.click(section("General"));
    expect(section("Network Egress Policy")).toHaveAccessibleDescription(
      "1 field to fix",
    );
    fireEvent.click(save);
    expect(mutation.mutate).not.toHaveBeenCalled();

    fireEvent.click(section("Network Egress Policy"));
    fireEvent.change(cidrs, {
      target: { value: "10.0.0.0/8\n10.0.0.0/8" },
    });
    expect(cidrs).toHaveAccessibleDescription(
      '"10.0.0.0/8" is listed more than once.',
    );

    fireEvent.change(cidrs, {
      target: { value: "10.0.0.0/8\n172.16.0.0/12" },
    });
    expect(cidrs).toBeValid();
    expect(section("Network Egress Policy")).not.toHaveAccessibleDescription();
    fireEvent.click(save);
    await waitFor(() =>
      expect(mutation.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "Staging",
          networkPolicy: expect.objectContaining({
            allowedCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
          }),
        }),
        expect.anything(),
      ),
    );
  });

  test("entries the chosen mode leaves out of the policy are not checked", () => {
    const { dialog, save, section } = openCreateDialog();
    fireEvent.change(dialog.getByRole("textbox", { name: /^Name \*$/ }), {
      target: { value: "Staging" },
    });
    fireEvent.click(section("Network Egress Policy"));
    fireEvent.change(dialog.getByLabelText("Allowed CIDRs"), {
      target: { value: "not-a-cidr" },
    });
    expect(save).toBeDisabled();

    // "Block all" sends no CIDRs at all.
    fireEvent.click(dialog.getByRole("combobox", { name: "Egress" }));
    fireEvent.click(screen.getByRole("option", { name: /Block all/ }));

    expect(save).toBeEnabled();
    expect(dialog.queryByText(/is not a CIDR range/)).not.toBeInTheDocument();
  });

  test("steps forward with Next and back with Back across the 2-step wizard", () => {
    const { dialog, section } = openCreateDialog();

    expect(section("General")).toHaveAttribute("aria-current", "step");
    expect(section("Network Egress Policy")).not.toHaveAttribute(
      "aria-current",
    );
    expect(
      dialog.queryByRole("button", { name: "Back" }),
    ).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole("button", { name: "Next" }));

    expect(section("Network Egress Policy")).toHaveAttribute(
      "aria-current",
      "step",
    );
    expect(section("General")).not.toHaveAttribute("aria-current");
    expect(
      dialog.queryByRole("button", { name: "Next" }),
    ).not.toBeInTheDocument();

    fireEvent.click(dialog.getByRole("button", { name: "Back" }));

    expect(section("General")).toHaveAttribute("aria-current", "step");
  });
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
