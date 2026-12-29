import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import {
  type EnvironmentWithAssignedCount,
  useCreateEnvironment,
  useK8sCapabilities,
  useUpdateEnvironment,
} from "@/lib/environment.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import {
  useDefaultEnvironment,
  useOrganization,
  useUpdateDefaultEnvironment,
} from "@/lib/organization.query";
import { EnvironmentPage } from "./environment-page";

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
  useCreateEnvironment: vi.fn(),
  useUpdateEnvironment: vi.fn(),
  useK8sCapabilities: vi.fn(),
}));
vi.mock("@/components/resource-access-section", () => ({
  ResourceAccessSection: () => null,
}));
vi.mock("@/components/agent-labels", () => ({ ProfileLabels: () => null }));
vi.mock("@/app/mcp/registry/_parts/delete-environment-dialog", () => ({
  DeleteEnvironmentDialog: () => null,
}));

const push = vi.fn();
const create = vi.fn();
const update = vi.fn();
const updateDefault = vi.fn();

const environment: EnvironmentWithAssignedCount = {
  id: "env-1",
  organizationId: "org",
  name: "Production",
  description: null,
  namespace: "prod",
  placement: null,
  networkPolicy: null,
  validationRegex: null,
  trustedImageRegistries: null,
  sortOrder: 0,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  assignedCatalogCount: 2,
  labels: [],
  canDeploy: true,
  deployKinds: [],
  builtIn: false,
};

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/settings/environments/env-1");
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  vi.mocked(useFeature).mockImplementation(((name: string) =>
    name === "environmentNamespaces"
      ? ["prod", "staging"]
      : undefined) as never);
  vi.mocked(useOrganization).mockReturnValue({
    data: {},
    isSuccess: true,
  } as unknown as ReturnType<typeof useOrganization>);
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
  create.mockResolvedValue({ id: "new-id", name: "QA" });
  update.mockResolvedValue({ id: "env-1" });
  updateDefault.mockResolvedValue({});
  vi.mocked(useCreateEnvironment).mockReturnValue({
    mutateAsync: create,
    isPending: false,
  } as unknown as ReturnType<typeof useCreateEnvironment>);
  vi.mocked(useUpdateEnvironment).mockReturnValue({
    mutateAsync: update,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateEnvironment>);
  vi.mocked(useUpdateDefaultEnvironment).mockReturnValue({
    mutateAsync: updateDefault,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateDefaultEnvironment>);
});

describe("Environment page", () => {
  test("New: asks for a name, then creates with a locked-down egress", async () => {
    const user = userEvent.setup();
    render(<EnvironmentPage />);
    await user.click(screen.getByRole("button", { name: "Add environment" }));
    expect(screen.getAllByText("Enter a name.").length).toBeGreaterThan(0);
    expect(create).not.toHaveBeenCalled();

    await user.type(screen.getByRole("textbox", { name: "Name" }), "QA");
    await user.click(screen.getByRole("button", { name: "Add environment" }));
    await waitFor(() =>
      expect(create).toHaveBeenCalledWith(
        expect.objectContaining({
          name: "QA",
          namespace: null,
          networkPolicy: {
            egressMode: "restricted",
            domainPreset: "none",
            allowedDomains: [],
            allowedCidrs: [],
          },
        }),
      ),
    );
    expect(push).toHaveBeenCalledWith("/next/settings/environments/new-id");
  });

  test("a new namespace for an environment running servers asks before restarting them", async () => {
    const user = userEvent.setup();
    render(<EnvironmentPage environment={environment} />);
    await user.click(screen.getByRole("combobox", { name: "Namespace" }));
    await user.click(screen.getByRole("option", { name: "staging" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(update).not.toHaveBeenCalled();
    await user.click(
      await screen.findByRole("button", { name: "Save and restart" }),
    );
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: "env-1",
        body: expect.objectContaining({ namespace: "staging" }),
      }),
    );
    // An untouched egress is left as stored.
    expect(update.mock.calls[0][0].body).not.toHaveProperty("networkPolicy");
  });

  test("on Docker, a namespace left on Default can be removed", async () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "orchestratorBackend" ? "docker" : undefined) as never);
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Default",
      namespace: "team",
      description: null,
      networkPolicy: null,
      validationRegex: null,
      trustedImageRegistries: null,
    });
    const user = userEvent.setup();
    render(<EnvironmentPage defaultAssignedCount={0} />);

    await user.click(
      screen.getByRole("button", { name: "Remove Namespace team" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(updateDefault).toHaveBeenCalledWith(
        expect.objectContaining({ namespace: null }),
      ),
    );
  });

  test("no node pool is offered unless the deployment declares some", () => {
    render(<EnvironmentPage environment={environment} />);
    expect(
      screen.queryByRole("combobox", { name: "Node pool" }),
    ).not.toBeInTheDocument();
  });

  test("a node pool is picked from the declared ones and can go back to the deployment default", async () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "nodePlacements"
        ? [
            { name: "untrusted", allowPrivileged: false },
            { name: "untrusted-docker", allowPrivileged: true },
          ]
        : undefined) as never);
    const user = userEvent.setup();
    const { unmount } = render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 0 }}
      />,
    );
    await user.click(screen.getByRole("combobox", { name: "Node pool" }));
    await user.click(screen.getByRole("option", { name: /^untrusted-docker/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: "env-1",
        body: expect.objectContaining({ placement: "untrusted-docker" }),
      }),
    );
    unmount();

    render(
      <EnvironmentPage
        environment={{
          ...environment,
          assignedCatalogCount: 0,
          placement: "untrusted",
        }}
      />,
    );
    await user.click(screen.getByRole("combobox", { name: "Node pool" }));
    await user.click(
      screen.getByRole("option", { name: "Organization default" }),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenLastCalledWith({
        id: "env-1",
        body: expect.objectContaining({ placement: null }),
      }),
    );
  });

  test("the Default environment has no node pool", () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "nodePlacements"
        ? [{ name: "untrusted", allowPrivileged: false }]
        : undefined) as never);
    render(<EnvironmentPage defaultAssignedCount={0} />);
    expect(
      screen.queryByRole("combobox", { name: "Node pool" }),
    ).not.toBeInTheDocument();
  });

  test("a node pool the deployment no longer declares is called out", () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "nodePlacements"
        ? [{ name: "untrusted", allowPrivileged: false }]
        : undefined) as never);
    render(
      <EnvironmentPage
        environment={{ ...environment, placement: "sandbox-arm" }}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This deployment no longer has the node pool sandbox-arm",
    );
  });

  test("a new node pool for an environment running servers says why they restart", async () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "nodePlacements"
        ? [{ name: "untrusted", allowPrivileged: false }]
        : undefined) as never);
    const user = userEvent.setup();
    render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 2 }}
      />,
    );
    await user.click(screen.getByRole("combobox", { name: "Node pool" }));
    await user.click(screen.getByRole("option", { name: "untrusted" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(
      await screen.findByText(/They move to the new node pool/),
    ).toBeInTheDocument();
  });

  test("an invalid validation rule holds the save", async () => {
    const user = userEvent.setup();
    render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 0 }}
      />,
    );
    await user.click(
      screen.getByRole("button", { name: "Add validation rule" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: /Allowed config values/ }),
      "([[",
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(update).not.toHaveBeenCalled();
    expect(
      screen.getAllByText("Not a valid regular expression.").length,
    ).toBeGreaterThan(0);
  });

  test("the Default environment saves its egress without labels", async () => {
    const user = userEvent.setup();
    render(<EnvironmentPage defaultAssignedCount={3} />);
    expect(screen.getByText("Runs 3 MCP servers")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add label" })).toBeNull();
    await user.click(screen.getByRole("combobox", { name: "Egress" }));
    await user.click(screen.getByRole("option", { name: /Block all/ }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(updateDefault).toHaveBeenCalled());
    const body = updateDefault.mock.calls[0][0];
    expect(body).not.toHaveProperty("labels");
    expect(body.networkPolicy).toEqual({
      egressMode: "off",
      domainPreset: "none",
      allowedDomains: [],
      allowedCidrs: [],
    });
  });
});
