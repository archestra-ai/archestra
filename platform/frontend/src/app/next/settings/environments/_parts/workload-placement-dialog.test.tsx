import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateWorkloadPlacement,
} from "@/lib/organization.query";
import { WorkloadPlacementDialog } from "./workload-placement-dialog";

// Radix pickers use pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");

const mutate = vi.fn();

function setup(organization: Record<string, string | null> = {}) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {
      agentRuntimeNamespace: null,
      agentRuntimePlacement: null,
      agentRuntimePrivilegedPlacement: null,
      mcpServerPlacement: null,
      ...organization,
    },
  } as unknown as ReturnType<typeof useOrganization>);
  render(<WorkloadPlacementDialog open onOpenChange={vi.fn()} />);
  return userEvent.setup();
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useFeature).mockImplementation(((name: string) =>
    name === "nodePlacements"
      ? [
          { name: "untrusted", allowPrivileged: false },
          { name: "docker", allowPrivileged: true },
        ]
      : name === "workloadNamespaces"
        ? ["platform", "agent-runs"]
        : undefined) as typeof useFeature);
  vi.mocked(useUpdateWorkloadPlacement).mockReturnValue({
    mutate,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateWorkloadPlacement>);
});

describe("WorkloadPlacementDialog", () => {
  test("saves only the defaults that changed", async () => {
    const user = setup({ agentRuntimePlacement: "untrusted" });
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();

    await user.click(
      screen.getByRole("combobox", { name: "Agent runs: namespace" }),
    );
    await user.click(await screen.findByRole("option", { name: "agent-runs" }));
    await user.click(
      screen.getByRole("combobox", { name: "Agent runs: node pool" }),
    );
    await user.click(
      await screen.findByRole("option", { name: "Cluster default" }),
    );
    await user.click(save);

    expect(mutate).toHaveBeenCalledWith(
      { agentRuntimeNamespace: "agent-runs", agentRuntimePlacement: null },
      expect.anything(),
    );
  });

  test("offers privileged runs only the node pools that take them", async () => {
    const user = setup();
    await user.click(
      screen.getByRole("combobox", { name: "Privileged runs: node pool" }),
    );
    expect(
      (await screen.findAllByRole("option")).map((option) =>
        option.textContent?.trim(),
      ),
    ).toEqual(["Same as agent runs", "docker"]);
  });

  test("says that a new MCP server node pool restarts servers, before saving", async () => {
    const user = setup();
    expect(screen.getByText("For self-hosted MCP servers.")).toBeVisible();
    await user.click(
      screen.getByRole("combobox", { name: "MCP servers: node pool" }),
    );
    await user.click(await screen.findByRole("option", { name: /untrusted/ }));
    expect(
      screen.getByText(
        "Saving restarts the MCP servers that follow this default.",
      ),
    ).toBeVisible();
  });

  test("keeps showing a saved node pool the deployment no longer has", () => {
    setup({ mcpServerPlacement: "retired" });
    expect(
      screen.getByRole("combobox", { name: "MCP servers: node pool" }),
    ).toHaveTextContent("retired");
  });
});
