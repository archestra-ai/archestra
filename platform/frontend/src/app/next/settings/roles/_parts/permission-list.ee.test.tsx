// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { Permissions } from "@archestra/shared";
import { predefinedPermissionsMap } from "@archestra/shared/access-control";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { PermissionList } from "./permission-list.ee";

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};

const everything: Permissions = predefinedPermissionsMap.admin;

function resource(label: string) {
  return screen.getByRole("group", { name: label });
}

describe("PermissionList", () => {
  it("grants and revokes one permission at a time", () => {
    const onChange = vi.fn();
    const { rerender } = render(
      <PermissionList
        permissions={{}}
        onChange={onChange}
        grantable={everything}
      />,
    );
    fireEvent.click(
      within(resource("Agents")).getByRole("checkbox", { name: "View agents" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({ agent: ["read"] });

    rerender(
      <PermissionList
        permissions={{ agent: ["read", "create"] }}
        onChange={onChange}
        grantable={everything}
      />,
    );
    fireEvent.click(
      within(resource("Agents")).getByRole("checkbox", { name: "View agents" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({ agent: ["create"] });
  });

  it("a resource's select-all adds only what the author can grant", () => {
    const onChange = vi.fn();
    render(
      <PermissionList
        permissions={{ agent: ["delete"], skill: ["read"] }}
        onChange={onChange}
        grantable={{ agent: ["read", "create"] }}
      />,
    );
    fireEvent.click(
      within(resource("Agents")).getByRole("checkbox", { name: "Agents: all" }),
    );
    expect(onChange).toHaveBeenLastCalledWith({
      agent: ["delete", "read", "create"],
      skill: ["read"],
    });
    expect(
      within(resource("Skills")).getByRole("checkbox", { name: "Skills: all" }),
    ).toBeDisabled();
  });

  it("lets an author revoke, but not add, a permission they don't hold", () => {
    render(
      <PermissionList
        permissions={{ agent: ["read"] }}
        onChange={vi.fn()}
        grantable={{}}
      />,
    );
    const agents = resource("Agents");
    expect(
      within(agents).getByRole("checkbox", { name: "View agents" }),
    ).toBeEnabled();
    expect(
      within(agents).getByRole("checkbox", { name: "Create agents" }),
    ).toBeDisabled();
  });

  it("search keeps only the matching rows and drops empty resources", async () => {
    render(
      <PermissionList
        permissions={{}}
        onChange={vi.fn()}
        grantable={everything}
      />,
    );
    fireEvent.change(
      screen.getByRole("searchbox", { name: "Search permissions" }),
      {
        target: { value: "impersonate" },
      },
    );
    await waitFor(() =>
      expect(screen.queryByRole("group", { name: "Agents" })).toBeNull(),
    );
    expect(
      screen.getAllByRole("checkbox", { name: /^Impersonate / }).length,
    ).toBeGreaterThan(0);
    expect(screen.queryByRole("checkbox", { name: /^View / })).toBeNull();
  });

  it("an area filter hides every other area", async () => {
    const user = userEvent.setup();
    render(
      <PermissionList
        permissions={{}}
        onChange={vi.fn()}
        grantable={everything}
      />,
    );
    expect(resource("Agents")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(await screen.findByRole("menuitem", { name: /Area/ }));
    await user.click(await screen.findByRole("menuitemradio", { name: "MCP" }));
    expect(screen.queryByRole("group", { name: "Agents" })).toBeNull();
    expect(resource("MCP Gateways")).toBeVisible();
  });

  it("read-only opens on the granted rows; Everything shows what's missing", async () => {
    const user = userEvent.setup();
    render(<PermissionList permissions={{ agent: ["read"] }} />);
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(within(resource("Agents")).getByText("View agents")).toBeVisible();
    expect(within(resource("Agents")).queryByText("Create agents")).toBeNull();
    expect(screen.queryByRole("group", { name: "Skills" })).toBeNull();

    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(await screen.findByRole("menuitem", { name: /Show/ }));
    await user.click(
      await screen.findByRole("menuitemradio", { name: "Everything" }),
    );
    expect(within(resource("Agents")).getByText("Create agents")).toBeVisible();
    expect(resource("Skills")).toBeVisible();
  });

  it("says when a role grants nothing", () => {
    render(<PermissionList permissions={{}} />);
    expect(screen.getByText("This role grants no permissions.")).toBeVisible();
  });
});
