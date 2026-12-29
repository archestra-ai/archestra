import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { AgentRuntimePlacementField } from "./agent-runtime-placement-field";

// Radix pickers use pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");

const onNamespaceChange = vi.fn();
const onPlacementChange = vi.fn();

function setup(
  props: { namespace?: string | null; placement?: string | null } = {},
) {
  return render(
    <AgentRuntimePlacementField
      namespace={props.namespace ?? null}
      placement={props.placement ?? null}
      onNamespaceChange={onNamespaceChange}
      onPlacementChange={onPlacementChange}
      disabled={false}
    />,
  );
}

function mockDeployment(deployment: {
  orchestratorBackend?: string;
  nodePlacements: { name: string; allowPrivileged: boolean }[];
  workloadNamespaces: string[];
}) {
  vi.mocked(useFeature).mockImplementation(
    ((name: string) =>
      deployment[name as keyof typeof deployment]) as typeof useFeature,
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  mockDeployment({
    nodePlacements: [{ name: "untrusted", allowPrivileged: false }],
    workloadNamespaces: ["platform", "untrusted-runs"],
  });
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
});

describe("AgentRuntimePlacementField", () => {
  test("chooses a node pool and a namespace, and goes back to the environment's", async () => {
    const user = userEvent.setup();
    setup({ namespace: "untrusted-runs" });

    await user.click(screen.getByRole("combobox", { name: "Node pool" }));
    await user.click(await screen.findByRole("option", { name: "untrusted" }));
    expect(onPlacementChange).toHaveBeenCalledWith("untrusted");

    await user.click(screen.getByRole("combobox", { name: "Namespace" }));
    await user.click(
      await screen.findByRole("option", { name: "Same as environment" }),
    );
    expect(onNamespaceChange).toHaveBeenCalledWith(null);
  });

  test("Docker runs no agents, so a stored choice is hidden and kept", () => {
    mockDeployment({
      orchestratorBackend: "docker",
      nodePlacements: [{ name: "untrusted", allowPrivileged: false }],
      workloadNamespaces: ["platform", "untrusted-runs"],
    });

    const { container } = setup({
      namespace: "untrusted-runs",
      placement: "untrusted",
    });

    expect(container).toBeEmptyDOMElement();
    expect(onNamespaceChange).not.toHaveBeenCalled();
    expect(onPlacementChange).not.toHaveBeenCalled();
  });

  test("warns above both selects when the deployment no longer has the saved node pool", () => {
    setup({ placement: "retired" });
    expect(
      screen.getByText("Node pool retired is no longer available"),
    ).toBeVisible();
    expect(
      screen.getByRole("combobox", { name: "Node pool" }),
    ).toHaveTextContent("retired");
  });

  test("is locked without permission to update environments", () => {
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);
    setup();
    expect(screen.getByRole("combobox", { name: "Node pool" })).toBeDisabled();
    expect(
      screen.getByText(
        "Changing it requires permission to update environments.",
      ),
    ).toBeVisible();
  });

  test("renders nothing when the deployment offers no choice", () => {
    mockDeployment({ nodePlacements: [], workloadNamespaces: ["platform"] });
    const { container } = setup();
    expect(container).toBeEmptyDOMElement();
  });
});
