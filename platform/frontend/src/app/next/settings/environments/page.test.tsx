import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentWithAssignedCount,
  useEnvironments,
  useK8sCapabilities,
  useUpdateEnvironmentResourceDefaults,
} from "@/lib/environment.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateKubernetesDefaults,
} from "@/lib/organization.query";
import NextEnvironmentsPage from "./page";

// Radix pickers use pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/environment.query", () => ({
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
    nodePool: null,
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
  vi.mocked(useUpdateKubernetesDefaults).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateKubernetesDefaults>);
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
  vi.mocked(useUpdateEnvironmentResourceDefaults).mockReturnValue({
    mutate: updateDefaults,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateEnvironmentResourceDefaults>);
});

function onDocker() {
  vi.mocked(useFeature).mockImplementation(((name: string) =>
    name === "orchestratorBackend" ? "docker" : undefined) as never);
}

describe("Settings → Environments", () => {
  test("on Docker, an environment without its own egress shows the organization's", () => {
    onDocker();
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Default",
      namespace: null,
      description: null,
      networkPolicy: {
        egressMode: "off",
        domainPreset: "none",
        allowedDomains: [],
        allowedCidrs: [],
      },
      validationRegex: null,
      trustedImageRegistries: null,
    });
    setEnvironments([environment({ networkPolicy: null })]);
    render(<NextEnvironmentsPage />);

    expect(screen.getAllByText("Block all")).toHaveLength(2);
  });

  test("on Docker, a default node pool left in the settings can be removed", async () => {
    onDocker();
    const mutate = vi.fn();
    vi.mocked(useUpdateKubernetesDefaults).mockReturnValue({
      mutate,
      isPending: false,
    } as unknown as ReturnType<typeof useUpdateKubernetesDefaults>);
    vi.mocked(useOrganization).mockReturnValue({
      data: { mcpServerNodePool: "gpu" },
    } as unknown as ReturnType<typeof useOrganization>);
    setEnvironments([]);
    render(<NextEnvironmentsPage />);

    await userEvent.click(
      screen.getByRole("button", { name: "Remove Default node pool gpu" }),
    );
    expect(mutate).toHaveBeenCalledWith({ mcpServerNodePool: null });
  });

  test("lists Default first, then each environment with its namespace, node pool and egress", () => {
    setEnvironments([environment({ nodePool: "untrusted" })]);
    render(<NextEnvironmentsPage />);
    const links = within(
      screen.getByRole("region", { name: "Environments" }),
    ).getAllByRole("link");
    expect(links.map((link) => link.textContent)).toEqual([
      "Default",
      "Production",
    ]);
    expect(links[0]).toHaveAttribute(
      "href",
      "/next/settings/environments/default",
    );
    expect(row(links[0])).toHaveTextContent("Built-in egress policy");
    expect(links[1]).toHaveAttribute(
      "href",
      "/next/settings/environments/env-1",
    );
    expect(row(links[1])).toHaveTextContent("prod · untrusted · Allowlist");
  });

  test("marks a node pool the deployment no longer has", () => {
    setEnvironments([environment({ nodePool: "gone" })]);
    render(<NextEnvironmentsPage />);
    expect(screen.getByLabelText("Node pool not available")).toBeVisible();
  });

  test("a long list can be searched by name or namespace", async () => {
    setEnvironments([
      environment({}),
      ...Array.from({ length: 9 }, (_, index) =>
        environment({
          id: `env-${index + 2}`,
          name: `QA ${index}`,
          namespace: "staging",
        }),
      ),
    ]);
    render(<NextEnvironmentsPage />);
    await userEvent.type(
      screen.getByRole("searchbox", { name: "Search environments" }),
      "prod",
    );
    expect(screen.getByRole("link", { name: "Production" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "QA 0" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Default" })).toBeNull();
  });

  test("a short list has no search box", () => {
    setEnvironments([environment({})]);
    render(<NextEnvironmentsPage />);
    expect(screen.queryByRole("searchbox")).toBeNull();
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

  test("Default environments appears once there is a choice, and saves each pick", async () => {
    setEnvironments([]);
    const { unmount } = render(<NextEnvironmentsPage />);
    expect(
      screen.queryByRole("region", { name: "Default environments" }),
    ).toBeNull();
    unmount();

    setEnvironments([environment({})]);
    render(<NextEnvironmentsPage />);
    await userEvent.click(screen.getByRole("combobox", { name: "Agents" }));
    await userEvent.click(
      await screen.findByRole("option", { name: "Production" }),
    );
    expect(updateDefaults).toHaveBeenCalledWith({ agent: "env-1" });
  });

  test("Kubernetes defaults appears once the deployment declares a node pool or a second namespace", () => {
    setEnvironments([]);
    const { unmount } = render(<NextEnvironmentsPage />);
    expect(
      screen.queryByRole("region", { name: "Kubernetes defaults" }),
    ).toBeNull();
    unmount();

    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "workloadNamespaces"
        ? ["platform", "agent-runs"]
        : undefined) as never);
    render(<NextEnvironmentsPage />);
    expect(
      screen.getByRole("region", { name: "Kubernetes defaults" }),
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

  test("Edit opens the environment's page", async () => {
    const user = userEvent.setup();
    setEnvironments([environment({})]);
    render(<NextEnvironmentsPage />);
    await user.click(
      screen.getByRole("button", { name: "Actions for Production" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Edit" }));
    expect(push).toHaveBeenCalledWith("/next/settings/environments/env-1");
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

/** The list row a link sits in. */
function row(link: HTMLElement) {
  return link.closest('[data-slot="row-list-item"]') as HTMLElement;
}
