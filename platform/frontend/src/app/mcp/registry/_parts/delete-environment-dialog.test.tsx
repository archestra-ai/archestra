import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  type EnvironmentDependent,
  type EnvironmentWithAssignedCount,
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { DeleteEnvironmentDialog } from "./delete-environment-dialog";

vi.mock("@/lib/environment.query", () => ({
  useDeleteEnvironment: vi.fn(),
  useEnvironmentDependents: vi.fn(),
  useEnvironments: vi.fn(),
}));
vi.mock("@/lib/organization.query");

const mutate = vi.fn();
const onClose = vi.fn();
const target = {
  id: "source",
  name: "Retiring",
  namespace: "retiring",
  networkPolicy: null,
  assignedCatalogCount: 1,
} as EnvironmentWithAssignedCount;

function dependent(
  overrides: Partial<EnvironmentDependent> = {},
): EnvironmentDependent {
  return {
    kind: "mcpServer",
    id: "catalog",
    name: "Example tools",
    canReassign: true,
    blockedReason: null,
    // The server sends null; the generated client types nullable enums as
    // non-null, so say so explicitly.
    blockedCode: null as unknown as EnvironmentDependent["blockedCode"],
    ...overrides,
  };
}

function setDependents(
  dependents: EnvironmentDependent[],
  overrides = {},
  usageLimitCount = 0,
) {
  vi.mocked(useEnvironmentDependents).mockReturnValue({
    data: { dependents, usageLimitCount },
    isPending: false,
    isError: false,
    isFetching: false,
    ...overrides,
  } as ReturnType<typeof useEnvironmentDependents>);
}

async function pick(name: string) {
  const user = userEvent.setup();
  await user.click(screen.getByRole("combobox", { name: "Move to" }));
  await user.click(screen.getByRole("option", { name }));
  return user;
}

describe("DeleteEnvironmentDialog", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useDeleteEnvironment).mockReturnValue({
      mutate,
      isPending: false,
      isError: false,
    } as unknown as ReturnType<typeof useDeleteEnvironment>);
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Default",
      namespace: null,
      networkPolicy: null,
    } as ReturnType<typeof useDefaultEnvironment>);
    vi.mocked(useEnvironments).mockReturnValue({
      data: {
        environments: [
          { id: "source", name: "Retiring", deployKinds: ["mcpRegistry"] },
          {
            id: "target",
            name: "Keep",
            namespace: "keep",
            networkPolicy: {
              egressMode: "off",
              domainPreset: "none",
              allowedDomains: [],
              allowedCidrs: [],
            },
            deployKinds: ["mcpRegistry", "agent"],
          },
          { id: "restricted", name: "Unavailable", deployKinds: [] },
        ],
      },
    } as unknown as ReturnType<typeof useEnvironments>);
    setDependents([dependent()]);
  });

  test("groups every kind of dependent and lists usage limits as deleted", () => {
    setDependents(
      [
        dependent({ kind: "agent", id: "a", name: "Triage" }),
        dependent({ kind: "mcpGateway", id: "g", name: "Edge" }),
        dependent(),
        dependent({ kind: "app", id: "p", name: "Board" }),
        dependent({ kind: "skill", id: "s", name: "runbook" }),
        dependent({ kind: "knowledgeConnector", id: "k", name: "Docs" }),
      ],
      {},
      2,
    );
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    for (const heading of [
      "Agent",
      "MCP gateway",
      "MCP server",
      "MCP App",
      "Skill",
      "Knowledge connector",
      "Usage limits",
    ]) {
      expect(screen.getByText(heading)).toBeInTheDocument();
    }
    expect(screen.getByRole("link", { name: "Example tools" })).toHaveAttribute(
      "href",
      "/mcp/registry?search=Example%20tools",
    );
    expect(
      screen.getByText(/Moving changes how these objects run/),
    ).toBeInTheDocument();
  });

  test("names the destination's changes, then moves and deletes", async () => {
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
    await userEvent.click(screen.getByRole("combobox", { name: "Move to" }));
    expect(
      screen.queryByRole("option", { name: "Retiring" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "Unavailable" }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("option", { name: "Keep" }));
    expect(useEnvironmentDependents).toHaveBeenLastCalledWith(
      "source",
      "target",
    );
    expect(
      screen.getByText(/go from Public internet to Block all egress/),
    ).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Move and delete" }),
    );
    expect(mutate).toHaveBeenCalledWith(
      { id: "source", targetEnvironmentId: "target" },
      expect.any(Object),
    );
    expect(onClose).not.toHaveBeenCalled();
    mutate.mock.calls[0][1].onSuccess();
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("explains why the destination refuses objects and lists them first", async () => {
    const reason =
      "Connects to example.com, but Keep blocks all outbound internet.";
    setDependents([
      dependent({ blockedCode: "egress", blockedReason: reason }),
      dependent({
        id: "second",
        name: "Second",
        blockedCode: "egress",
        blockedReason: reason,
      }),
      dependent({ kind: "agent", id: "agent", name: "Triage" }),
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    await pick("Keep");
    expect(screen.getAllByText(reason)).toHaveLength(2);
    expect(
      screen.getByText(
        /2 MCP servers connect to the internet, but Keep blocks all outbound internet\. They're listed under "Can't move" below/,
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/Can't move to/)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
  });

  test("supports moving to Default", async () => {
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    const user = await pick("Default");
    await user.click(screen.getByRole("button", { name: "Move and delete" }));
    expect(mutate).toHaveBeenCalledWith(
      { id: "source", targetEnvironmentId: "default" },
      expect.any(Object),
    );
  });

  test("keeps the ordinary confirmation for unused environments", async () => {
    setDependents([]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mutate).toHaveBeenCalledWith({ id: "source" }, expect.any(Object));
  });

  test("does not offer reassignment without permission", () => {
    setDependents([
      dependent({
        id: null,
        name: "MCP server you cannot view",
        canReassign: false,
      }),
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.getByText(/You need permission/)).toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "Move to" })).toBeDisabled();
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
  });

  test.each([{ isPending: true }, { isError: true }, { isFetching: true }])(
    "prevents deletion with unresolved dependents: %j",
    (state) => {
      setDependents([], state);
      render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
      expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    },
  );

  test("keeps the dialog open after a failed deletion", () => {
    vi.mocked(useDeleteEnvironment).mockReturnValue({
      mutate,
      isPending: false,
      isError: true,
    } as unknown as ReturnType<typeof useDeleteEnvironment>);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.getByText(/Retiring was not deleted/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
