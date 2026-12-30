import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import {
  useOrganization,
  useUpdateKubernetesDefaults,
} from "@/lib/organization.query";
import { KubernetesDefaultsSection } from "./kubernetes-defaults-section";

// Radix pickers use pointer capture and scrolling APIs that jsdom lacks.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/organization.query");

const mutate = vi.fn();

function setup(
  organization: Record<string, string | null> = {},
  canEdit = true,
) {
  vi.mocked(useOrganization).mockReturnValue({
    data: {
      agentRuntimeNamespace: null,
      agentRuntimeNodePool: null,
      agentRuntimePrivilegedNodePool: null,
      defaultEnvironmentNamespace: null,
      mcpServerNodePool: null,
      ...organization,
    },
  } as unknown as ReturnType<typeof useOrganization>);
  render(<KubernetesDefaultsSection canEdit={canEdit} />);
  return userEvent.setup();
}

async function pick(
  user: ReturnType<typeof userEvent.setup>,
  field: string,
  option: string,
) {
  await user.click(screen.getByRole("combobox", { name: field }));
  await user.click(await screen.findByRole("option", { name: option }));
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useFeature).mockImplementation(((name: string) =>
    name === "nodePools"
      ? [
          { name: "untrusted", allowPrivileged: false },
          { name: "docker", allowPrivileged: true },
        ]
      : name === "workloadNamespaces"
        ? ["platform", "agent-runs"]
        : undefined) as typeof useFeature);
  vi.mocked(useUpdateKubernetesDefaults).mockReturnValue({
    mutate,
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateKubernetesDefaults>);
});

describe("KubernetesDefaultsSection", () => {
  test("each choice saves as it is made", async () => {
    const user = setup({ agentRuntimeNodePool: "untrusted" });
    await pick(user, "Agent run namespace", "agent-runs");
    expect(mutate).toHaveBeenLastCalledWith({
      agentRuntimeNamespace: "agent-runs",
    });
    await pick(user, "Agent run node pool", "Cluster default");
    expect(mutate).toHaveBeenLastCalledWith({ agentRuntimeNodePool: null });
  });

  test("the MCP server node pool asks before it restarts the servers", async () => {
    const user = setup();
    await pick(user, "MCP server node pool", "untrusted");
    expect(mutate).not.toHaveBeenCalled();
    await user.click(
      await screen.findByRole("button", { name: "Change and restart" }),
    );
    expect(mutate).toHaveBeenCalledWith(
      { mcpServerNodePool: "untrusted" },
      expect.anything(),
    );
  });

  test("the MCP server namespace asks before it restarts the servers", async () => {
    const user = setup();
    await pick(user, "MCP server namespace", "agent-runs");
    expect(mutate).not.toHaveBeenCalled();
    await user.click(
      await screen.findByRole("button", { name: "Change and restart" }),
    );
    expect(mutate).toHaveBeenCalledWith(
      { mcpServerNamespace: "agent-runs" },
      expect.anything(),
    );
  });

  test("privileged runs only offer pools that allow them", async () => {
    const user = setup();
    await user.click(
      screen.getByRole("combobox", { name: "Privileged run node pool" }),
    );
    expect(await screen.findByRole("option", { name: "docker" })).toBeVisible();
    expect(screen.queryByRole("option", { name: "untrusted" })).toBeNull();
  });

  test("a saved pool the deployment no longer has stays listed as not available", async () => {
    const user = setup({ agentRuntimeNodePool: "gone" });
    await user.click(
      screen.getByRole("combobox", { name: "Agent run node pool" }),
    );
    expect(
      await screen.findByRole("option", { name: /gone.*Not available/ }),
    ).toBeVisible();
  });

  test("the namespace rows are left out when the deployment has only one", () => {
    vi.mocked(useFeature).mockImplementation(((name: string) =>
      name === "nodePools"
        ? [{ name: "untrusted", allowPrivileged: false }]
        : undefined) as typeof useFeature);
    setup();
    expect(
      screen.queryByRole("combobox", { name: "Agent run namespace" }),
    ).toBeNull();
    expect(
      screen.queryByRole("combobox", { name: "MCP server namespace" }),
    ).toBeNull();
    expect(
      screen.getByRole("combobox", { name: "Agent run node pool" }),
    ).toBeVisible();
  });

  test("is read-only without permission", () => {
    setup({}, false);
    expect(
      screen.getByRole("combobox", { name: "Agent run node pool" }),
    ).toBeDisabled();
  });
});
