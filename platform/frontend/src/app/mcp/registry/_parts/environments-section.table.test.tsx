import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, expect, test, vi } from "vitest";
import {
  useHasPermissions,
  useMissingPermissions,
} from "@/lib/auth/auth.query";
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

// The table and the delete confirmations are the real ones: these tests read
// what the rows and the dialogs say.
vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/entity-labels.query");
vi.mock("@/lib/environment.query", () => ({
  useBulkDeleteEnvironments: vi.fn(),
  useCreateEnvironment: vi.fn(),
  useDeleteEnvironment: vi.fn(),
  useEnvironments: vi.fn(),
  useK8sCapabilities: vi.fn(),
  useUpdateEnvironment: vi.fn(),
}));
vi.mock("./environment-resource-defaults-dialog", () => ({
  EnvironmentResourceDefaultsDialog: () => null,
}));

const mutation = { mutate: vi.fn(), isPending: false };

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/settings/environments");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useMissingPermissions).mockReturnValue(
    [] as unknown as ReturnType<typeof useMissingPermissions>,
  );
  vi.mocked(useFeature).mockImplementation((feature) =>
    feature === "environmentNamespaces" ? [] : false,
  );
  vi.mocked(useOrganization).mockReturnValue({
    isSuccess: true,
  } as ReturnType<typeof useOrganization>);
  vi.mocked(useDefaultEnvironment).mockReturnValue({
    name: "Shared",
    namespace: null,
    description: null,
    networkPolicy: null,
    validationRegex: null,
    trustedImageRegistries: null,
  });
  vi.mocked(useEnvironments).mockReturnValue({
    data: {
      environments: [
        makeEnvironment({
          id: "one-rule",
          name: "One rule",
          allowedCidrs: ["10.0.0.0/8"],
          allowedDomains: ["api.example.com"],
        }),
        makeEnvironment({
          id: "two-rules",
          name: "Two rules",
          allowedCidrs: ["10.0.0.0/8", "172.16.0.0/12"],
          allowedDomains: ["api.example.com", "*.example.org"],
        }),
        makeEnvironment({ id: "plain", name: "Plain" }),
      ],
      defaultAssignedCatalogCount: 0,
      resourceDefaults: {
        mcpRegistry: "one-rule",
        app: null,
        agent: "one-rule",
        mcpGateway: null,
        knowledgeSource: null,
      },
    },
    isFetching: false,
  } as unknown as ReturnType<typeof useEnvironments>);
  vi.mocked(useK8sCapabilities).mockReturnValue({
    data: undefined,
  } as ReturnType<typeof useK8sCapabilities>);
  for (const hook of [
    useBulkDeleteEnvironments,
    useCreateEnvironment,
    useUpdateEnvironment,
    useDeleteEnvironment,
    useUpdateDefaultEnvironment,
  ]) {
    vi.mocked(hook).mockReturnValue(mutation as never);
  }
});

function rowOf(name: string) {
  const row = screen.getByText(name).closest("tr");
  if (!row) throw new Error(`no row for ${name}`);
  return row;
}

test("counts egress rules in the singular and the plural", () => {
  render(<EnvironmentsSection canEdit />);

  expect(rowOf("One rule")).toHaveTextContent("1 domain rule, 1 CIDR rule");
  expect(rowOf("One rule")).not.toHaveTextContent("rules");
  expect(rowOf("Two rules")).toHaveTextContent("2 domain rules, 2 CIDR rules");
});

test("marks the environment new resources of some kinds land in", () => {
  render(<EnvironmentsSection canEdit />);

  expect(rowOf("One rule")).toHaveTextContent(
    "New MCP servers and agents land here",
  );
  expect(rowOf("Plain")).not.toHaveTextContent("land here");
});

test("the row delete and the bulk delete say the same things, and warn when new resources land there", async () => {
  const user = userEvent.setup();
  render(<EnvironmentsSection canEdit />);

  await user.click(screen.getByRole("button", { name: "Delete One rule" }));
  const single = screen.getByRole("dialog", { name: "Delete One rule?" });
  expect(single).toHaveTextContent(
    "Resources in One rule move to Shared. This cannot be undone.",
  );
  expect(single).toHaveTextContent(
    "New MCP servers and agents are set to land here. They will land in Shared instead.",
  );
  expect(
    within(single).getByRole("button", { name: "Delete environment" }),
  ).toBeEnabled();
  await user.click(within(single).getByRole("button", { name: "Cancel" }));

  await user.click(screen.getByRole("checkbox", { name: "Select One rule" }));
  await user.click(screen.getByRole("checkbox", { name: "Select Plain" }));
  await user.click(screen.getByRole("button", { name: "Delete" }));
  const bulk = screen.getByRole("dialog", { name: "Delete 2 environments?" });
  expect(bulk).toHaveTextContent(
    "Resources in them move to Shared. This cannot be undone.",
  );
  expect(bulk).toHaveTextContent(
    "New MCP servers and agents are set to land in one of them. They will land in Shared instead.",
  );
  expect(
    within(bulk).getByRole("button", { name: "Delete environments" }),
  ).toBeEnabled();
});

test("a delete of an environment nothing lands in carries no landing warning", async () => {
  const user = userEvent.setup();
  render(<EnvironmentsSection canEdit />);

  await user.click(screen.getByRole("button", { name: "Delete Plain" }));

  const dialog = screen.getByRole("dialog", { name: "Delete Plain?" });
  expect(dialog).toHaveTextContent(
    "Resources in Plain move to Shared. This cannot be undone.",
  );
  expect(dialog).not.toHaveTextContent("set to land");
});

test("keeps Namespace, Network Egress, and row actions visible with horizontal scrolling in a narrow container", () => {
  // A phone-wide container, as the table's resize observer would report it.
  const width = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockReturnValue(340);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  try {
    render(<EnvironmentsSection canEdit />);

    expect(
      screen.getByRole("columnheader", { name: "Namespace" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("columnheader", { name: "Network Egress" }),
    ).toBeInTheDocument();
    const scrollRegion = screen.getByRole("region", {
      name: "Scrollable table",
    });
    expect(scrollRegion).toHaveAttribute("tabindex", "0");
    expect(scrollRegion.parentElement).toHaveAttribute("data-scroll-right");
    expect(rowOf("Two rules")).toHaveTextContent("Allowlist");
    expect(
      screen.getByRole("button", { name: "Edit Two rules" }),
    ).toBeInTheDocument();
  } finally {
    width.mockRestore();
    vi.unstubAllGlobals();
  }
});

test("preserves minimum column widths and scrolls horizontally on the narrowest phone", () => {
  // What a 320px window leaves the table: 286px.
  const width = vi
    .spyOn(HTMLElement.prototype, "clientWidth", "get")
    .mockReturnValue(286);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  try {
    render(<EnvironmentsSection canEdit />);

    const table = screen.getByRole("table");
    expect(Number.parseFloat(table.style.minWidth)).toBeGreaterThan(286);
    expect(
      screen.getByRole("region", { name: "Scrollable table" }),
    ).toHaveAttribute("tabindex", "0");
    expect(
      screen.getByRole("button", { name: "Delete Two rules" }),
    ).toBeInTheDocument();
  } finally {
    width.mockRestore();
    vi.unstubAllGlobals();
  }
});

function makeEnvironment(overrides: {
  id: string;
  name: string;
  allowedCidrs?: string[];
  allowedDomains?: string[];
}) {
  const { allowedCidrs = [], allowedDomains = [], ...rest } = overrides;
  return {
    organizationId: "organization-id",
    description: null,
    namespace: null,
    validationRegex: null,
    trustedImageRegistries: null,
    labels: [],
    sortOrder: 0,
    createdAt: new Date("2026-01-01"),
    updatedAt: new Date("2026-01-01"),
    assignedCatalogCount: 0,
    networkPolicy: {
      egressMode: "restricted" as const,
      domainPreset: "none" as const,
      allowedDomains,
      allowedCidrs,
    },
    ...rest,
  };
}
