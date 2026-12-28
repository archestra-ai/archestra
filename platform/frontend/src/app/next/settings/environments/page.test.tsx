import { fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentWithAssignedCount,
  useBulkDeleteEnvironments,
  useEnvironments,
  useK8sCapabilities,
  useUpdateEnvironmentResourceDefaults,
} from "@/lib/environment.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateWorkloadPlacement,
} from "@/lib/organization.query";
import NextEnvironmentsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/entity-labels.query");
vi.mock("@/lib/environment.query", () => ({
  useBulkDeleteEnvironments: vi.fn(),
  useEnvironments: vi.fn(),
  useK8sCapabilities: vi.fn(),
  useUpdateEnvironmentResourceDefaults: vi.fn(),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
// The reassign flow has tests of its own; here only that Delete opens it.
vi.mock("@/app/mcp/registry/_parts/delete-environment-dialog", () => ({
  DeleteEnvironmentDialog: ({ target }: { target: { name: string } }) => (
    <div role="dialog">{`Delete ${target.name}`}</div>
  ),
}));

const replace = vi.fn();
const push = vi.fn();
let search = "";
const updateDefaults = vi.fn();

function environment(
  overrides: Partial<EnvironmentWithAssignedCount>,
): EnvironmentWithAssignedCount {
  return {
    id: "env-1",
    organizationId: "org",
    name: "Production",
    description: null,
    namespace: "prod",
    placement: null,
    networkPolicy: {
      egressMode: "restricted",
      domainPreset: "package_managers",
      allowedDomains: ["api.example.com"],
      allowedCidrs: [],
    },
    validationRegex: null,
    trustedImageRegistries: null,
    sortOrder: 0,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    assignedCatalogCount: 0,
    labels: [],
    canDeploy: true,
    deployKinds: [],
    builtIn: false,
    ...overrides,
  };
}

function setEnvironments(environments: EnvironmentWithAssignedCount[]) {
  vi.mocked(useEnvironments).mockReturnValue({
    data: {
      environments,
      defaultAssignedCatalogCount: 0,
      resourceDefaults: {
        mcpRegistry: null,
        app: null,
        agent: null,
        mcpGateway: null,
        knowledgeSource: null,
      },
    },
    isPending: false,
    fetchStatus: "idle",
  } as unknown as ReturnType<typeof useEnvironments>);
}

beforeEach(() => {
  vi.clearAllMocks();
  search = "";
  vi.mocked(useRouter).mockReturnValue({
    replace: (url: string) => {
      replace(url);
      search = url.split("?")[1] ?? "";
    },
    push: (url: string) => {
      push(url);
      search = url.split("?")[1] ?? "";
    },
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/settings/environments");
  vi.mocked(useSearchParams).mockImplementation(
    () =>
      new URLSearchParams(search) as unknown as ReturnType<
        typeof useSearchParams
      >,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useFeature).mockReturnValue(undefined as never);
  vi.mocked(useOrganization).mockReturnValue({
    data: undefined,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useUpdateWorkloadPlacement).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateWorkloadPlacement>);
  vi.mocked(useDefaultEnvironment).mockReturnValue({
    name: "Default",
    namespace: null,
    description: null,
    networkPolicy: null,
    validationRegex: null,
    trustedImageRegistries: null,
  });
  vi.mocked(useK8sCapabilities).mockReturnValue({
    data: undefined,
  } as unknown as ReturnType<typeof useK8sCapabilities>);
  vi.mocked(useBulkDeleteEnvironments).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useBulkDeleteEnvironments>);
  vi.mocked(useUpdateEnvironmentResourceDefaults).mockReturnValue({
    mutate: updateDefaults,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateEnvironmentResourceDefaults>);
});

describe("Settings → Environments", () => {
  test("lists Default first, then each environment with its egress", () => {
    setEnvironments([environment({})]);
    render(<NextEnvironmentsPage />);
    const rows = screen.getAllByRole("row").slice(1);
    expect(
      within(rows[0]).getByRole("link", { name: "Default" }),
    ).toHaveAttribute("href", "/next/settings/environments/default");
    expect(within(rows[0]).getByText("Built-in policy")).toBeVisible();
    expect(
      within(rows[1]).getByRole("link", { name: "Production" }),
    ).toHaveAttribute("href", "/next/settings/environments/env-1");
    expect(within(rows[1]).getByText("prod")).toBeVisible();
    expect(within(rows[1]).getByText("Allowlist")).toBeVisible();
    expect(
      within(rows[1]).getByText("Package managers, 1 domain rules"),
    ).toBeVisible();
  });

  test("searches names and namespaces", () => {
    search = "search=stag";
    setEnvironments([
      environment({}),
      environment({ id: "env-2", name: "QA", namespace: "staging" }),
    ]);
    render(<NextEnvironmentsPage />);
    expect(screen.getByRole("link", { name: "QA" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Production" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Default" })).toBeNull();
  });

  test("filters inherited policies by the Default's egress", () => {
    search = "egress=unrestricted";
    setEnvironments([
      environment({}),
      environment({ id: "env-2", name: "Inherits", networkPolicy: null }),
    ]);
    render(<NextEnvironmentsPage />);
    expect(screen.getByRole("link", { name: "Inherits" })).toBeVisible();
    expect(screen.getByRole("link", { name: "Default" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Production" })).toBeNull();
  });

  test("old dialog links open the pages that replaced them", () => {
    setEnvironments([environment({})]);
    search = "edit=env-1&section=egress";
    const { unmount } = render(<NextEnvironmentsPage />);
    expect(replace).toHaveBeenCalledWith(
      "/next/settings/environments/env-1?section=egress",
    );
    unmount();
    search = "create=1";
    render(<NextEnvironmentsPage />);
    expect(replace).toHaveBeenCalledWith("/next/settings/environments/new");
  });

  test("Where new resources land appears once there is a choice", async () => {
    setEnvironments([]);
    const { unmount } = render(<NextEnvironmentsPage />);
    expect(
      screen.queryByRole("button", { name: "Where new resources land" }),
    ).toBeNull();
    unmount();

    setEnvironments([environment({})]);
    const { rerender } = render(<NextEnvironmentsPage />);
    fireEvent.click(
      screen.getByRole("button", { name: "Where new resources land" }),
    );
    rerender(<NextEnvironmentsPage />);
    expect(
      await screen.findByRole("dialog", { name: "Where new resources land" }),
    ).toBeVisible();
  });

  test("Where pods run appears once the deployment declares a node pool or a second namespace", async () => {
    setEnvironments([]);
    const { unmount } = render(<NextEnvironmentsPage />);
    expect(screen.queryByRole("button", { name: "Where pods run" })).toBeNull();
    unmount();

    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "workloadNamespaces"
        ? ["platform", "agent-runs"]
        : undefined) as never);
    render(<NextEnvironmentsPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Where pods run" }),
    );
    expect(
      await screen.findByRole("dialog", { name: "Where pods run" }),
    ).toBeVisible();
  });

  test("Add environment opens the New page", async () => {
    setEnvironments([]);
    render(<NextEnvironmentsPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "Add environment" }),
    );
    expect(push).toHaveBeenCalledWith("/next/settings/environments/new");
  });

  test("Delete is refused for a built-in environment and opens the reassign dialog otherwise", async () => {
    const user = userEvent.setup();
    setEnvironments([
      environment({}),
      environment({ id: "sre", name: "SRE", builtIn: true }),
    ]);
    render(<NextEnvironmentsPage />);
    await user.click(screen.getByRole("button", { name: "Actions for SRE" }));
    expect(screen.getByRole("menuitem", { name: /Delete/ })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    await user.keyboard("{Escape}");
    await user.click(
      screen.getByRole("button", { name: "Actions for Production" }),
    );
    await user.click(screen.getByRole("menuitem", { name: /Delete/ }));
    expect(screen.getByRole("dialog")).toHaveTextContent("Delete Production");
  });
});
