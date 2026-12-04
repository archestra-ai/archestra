import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  useDeleteEnvironment,
  useEnvironmentDependents,
  useEnvironments,
  type EnvironmentWithAssignedCount,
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
  assignedCatalogCount: 1,
} as EnvironmentWithAssignedCount;

function setDependents(
  items: Array<{ id: string | null; name: string; canReassign: boolean }>,
  overrides = {},
) {
  vi.mocked(useEnvironmentDependents).mockReturnValue({
    data: items,
    isPending: false,
    isError: false,
    isFetching: false,
    ...overrides,
  } as ReturnType<typeof useEnvironmentDependents>);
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
    } as ReturnType<typeof useDefaultEnvironment>);
    vi.mocked(useEnvironments).mockReturnValue({
      data: {
        environments: [
          { id: "source", name: "Retiring", deployKinds: ["mcpRegistry"] },
          { id: "target", name: "Keep", deployKinds: ["mcpRegistry"] },
          { id: "restricted", name: "Unavailable", deployKinds: [] },
        ],
      },
    } as ReturnType<typeof useEnvironments>);
    setDependents([
      { id: "catalog", name: "Example tools", canReassign: true },
    ]);
  });

  test("lists dependents, excludes source and unavailable targets, then moves and deletes", async () => {
    const user = userEvent.setup();
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.getByRole("link", { name: "Example tools" })).toHaveAttribute(
      "href",
      "/mcp/registry?search=Example%20tools",
    );
    expect(
      screen.getByRole("button", { name: "Move and delete" }),
    ).toBeDisabled();
    await user.click(
      screen.getByRole("combobox", { name: "Move catalog items to" }),
    );
    expect(
      screen.queryByRole("option", { name: "Retiring" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("option", { name: "Unavailable" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("option", { name: "Keep" }));
    await user.click(screen.getByRole("button", { name: "Move and delete" }));
    expect(mutate).toHaveBeenCalledWith(
      { id: "source", targetEnvironmentId: "target" },
      expect.any(Object),
    );
    expect(onClose).not.toHaveBeenCalled();
    mutate.mock.calls[0][1].onSuccess();
    expect(onClose).toHaveBeenCalledOnce();
  });

  test("supports moving to Default", async () => {
    const user = userEvent.setup();
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    await user.click(screen.getByRole("combobox"));
    await user.click(screen.getByRole("option", { name: "Default" }));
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
      { id: null, name: "Catalog item you cannot view", canReassign: false },
    ]);
    render(<DeleteEnvironmentDialog target={target} onClose={onClose} />);
    expect(screen.getByText(/You need permission/)).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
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
    expect(screen.getByText(/environment was not deleted/)).toBeInTheDocument();
    expect(onClose).not.toHaveBeenCalled();
  });
});
