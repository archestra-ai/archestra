import { render, screen, waitFor, within } from "@testing-library/react";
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
  useAppaGithubSync,
  useCheckEnvironmentFolders,
} from "@/lib/openappa-github-sync.query";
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
vi.mock(
  "@/app/mcp/registry/_parts/delete-environment-dialog",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/app/mcp/registry/_parts/delete-environment-dialog")
    >()),
    DeleteEnvironmentDialog: () => null,
  }),
);
vi.mock("@/lib/openappa-github-sync.query", () => ({
  useAppaGithubSync: vi.fn(),
  useCheckEnvironmentFolders: vi.fn(),
}));

const push = vi.fn();
const create = vi.fn();
const update = vi.fn();
const updateDefault = vi.fn();
const check = vi.fn();

const environment: EnvironmentWithAssignedCount = {
  id: "env-1",
  organizationId: "org",
  name: "Production",
  description: null,
  namespace: "prod",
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
  vi.mocked(useAppaGithubSync).mockReturnValue({
    data: undefined,
    refetch: vi.fn(),
  } as unknown as ReturnType<typeof useAppaGithubSync>);
  vi.mocked(useCheckEnvironmentFolders).mockReturnValue(check);
  check.mockResolvedValue(null);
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

describe("Environment folders under Git sync", () => {
  const PULL = { number: 18, url: "https://github.com/acme/policies/pull/18" };
  const OPEN = {
    state: "pull_open" as const,
    changes: [],
    pull: PULL,
    autoMerge: true,
    checkedAt: "2026-12-15T10:00:00.000Z",
  };

  /** Guardrails on, Git sync on; the folders were last looked at before the save. */
  function gitSync() {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "environmentNamespaces"
        ? ["prod", "staging"]
        : name === "openappaEnabled") as never);
    vi.mocked(useAppaGithubSync).mockReturnValue({
      data: {
        enabled: true,
        source: { repo: "acme/policies" },
        environmentFolders: OPEN,
      },
      refetch: vi.fn().mockResolvedValue({
        data: {
          environmentFolders: {
            ...OPEN,
            checkedAt: "2026-12-15T09:00:00.000Z",
          },
        },
      }),
    } as unknown as ReturnType<typeof useAppaGithubSync>);
  }

  test("New: creates at once with no preview, follows its folder's pull request, then opens the environment", async () => {
    gitSync();
    const user = userEvent.setup();
    render(<EnvironmentPage />);
    await user.type(screen.getByRole("textbox", { name: "Name" }), "QA");
    await user.click(screen.getByRole("button", { name: "Add environment" }));

    const dialog = await screen.findByRole("dialog", { name: "Creating QA" });
    expect(check).not.toHaveBeenCalled();
    // The dialog says it was created: no toast says it over it.
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ name: "QA", quiet: true }),
    );
    await waitFor(() => expect(dialog).toHaveTextContent("QA created"));
    expect(dialog).toHaveTextContent("#18");
    expect(dialog).toHaveTextContent(
      "Waiting for its checks, then it merges by itself",
    );
    expect(dialog).toHaveTextContent(
      "You can close this window. Environment guardrails keep updating in the background.",
    );
    // Only its own buttons close it while the pull request is open.
    await user.keyboard("{Escape}");
    expect(push).not.toHaveBeenCalled();
    await user.click(
      within(dialog)
        .getAllByRole("button", { name: "Close" })
        .find((button) => button.textContent === "Close") as HTMLElement,
    );
    expect(push).toHaveBeenCalledWith("/next/settings/environments/new-id");
  });

  test("New: a failed create says why, and closing keeps the page", async () => {
    gitSync();
    create.mockRejectedValue(new Error("An environment named QA exists"));
    const user = userEvent.setup();
    render(<EnvironmentPage />);
    await user.type(screen.getByRole("textbox", { name: "Name" }), "QA");
    await user.click(screen.getByRole("button", { name: "Add environment" }));
    const dialog = await screen.findByRole("dialog", { name: "Creating QA" });
    await waitFor(() =>
      expect(dialog).toHaveTextContent(
        "QA was not created: An environment named QA exists",
      ),
    );
    await user.click(
      within(dialog)
        .getAllByRole("button", { name: "Close" })
        .find((button) => button.textContent === "Close") as HTMLElement,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(push).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: "Name" })).toHaveValue("QA");
  });

  test("a rename shows the folders' pull request before it saves, then follows it", async () => {
    gitSync();
    check.mockResolvedValue({
      delivery: "pull_request",
      outcome: "moves",
      changes: [
        "Renames environments/production to environments/production-eu: the environment is named Production EU now.",
      ],
      documents: [],
    });
    const user = userEvent.setup();
    render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 0 }}
      />,
    );
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Production EU");
    await user.click(screen.getByRole("button", { name: "Save" }));

    const asked = await screen.findByRole("dialog", {
      name: "Rename Production to Production EU?",
    });
    expect(check).toHaveBeenCalledWith({
      environmentId: "env-1",
      name: "Production EU",
    });
    await waitFor(() =>
      expect(asked).toHaveTextContent(
        "Renames environments/production to environments/production-eu",
      ),
    );
    expect(asked).toHaveTextContent(
      "Each environment has a folder on the policy repository. Saving opens a pull request that brings the folders in line. It merges by itself once its checks pass.",
    );
    // Nothing is saved until it is confirmed.
    expect(update).not.toHaveBeenCalled();

    await user.click(
      within(asked).getByRole("button", { name: "Rename environment" }),
    );
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith(
        expect.objectContaining({
          id: "env-1",
          body: expect.objectContaining({ name: "Production EU" }),
          quiet: true,
        }),
      ),
    );
    const running = await screen.findByRole("dialog", {
      name: "Renaming Production to Production EU",
    });
    await waitFor(() =>
      expect(running).toHaveTextContent("Production renamed to Production EU"),
    );
    expect(running).toHaveTextContent("#18");
  });

  test("a rename cancelled in the folders' dialog saves nothing", async () => {
    gitSync();
    check.mockResolvedValue({
      delivery: "pull_request",
      outcome: "moves",
      changes: [],
      documents: [],
    });
    const user = userEvent.setup();
    render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 0 }}
      />,
    );
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Staging");
    await user.click(screen.getByRole("button", { name: "Save" }));
    const asked = await screen.findByRole("dialog", {
      name: "Rename Production to Staging?",
    });
    await user.click(within(asked).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(update).not.toHaveBeenCalled();
  });

  test("where Git sync is off, a rename that changes no folder saves straight away", async () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "environmentNamespaces"
        ? []
        : name === "openappaEnabled") as never);
    check.mockResolvedValue({
      delivery: "policy",
      outcome: "none",
      changes: [],
      documents: [],
    });
    const user = userEvent.setup();
    render(
      <EnvironmentPage
        environment={{ ...environment, assignedCatalogCount: 0 }}
      />,
    );
    const name = screen.getByRole("textbox", { name: "Name" });
    await user.clear(name);
    await user.type(name, "Staging");
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(update).toHaveBeenCalledWith({
        id: "env-1",
        body: expect.objectContaining({ name: "Staging" }),
      }),
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
