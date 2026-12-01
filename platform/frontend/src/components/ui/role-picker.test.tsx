// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  Dialog,
  DialogContent,
  DialogStickyFooter,
  DialogTitle,
} from "@/components/ui/dialog";
import { RolePicker } from "@/components/ui/role-picker";
import { useAllPermissions } from "@/lib/auth/auth.query";
import { useRoles } from "@/lib/role.query";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/role.query", () => ({ useRoles: vi.fn() }));

function Harness({
  initial = "member",
  onChange,
}: {
  initial?: string;
  onChange?: (value: string) => void;
}) {
  const [value, setValue] = useState(initial);
  return (
    <>
      <RolePicker
        value={value}
        onValueChange={(next) => {
          setValue(next);
          onChange?.(next);
        }}
      />
      <output data-testid="value">{value}</output>
    </>
  );
}

/** Open the picker and drill into a role group in the single-column list. */
async function openArea(
  user: ReturnType<typeof userEvent.setup>,
  name: string,
) {
  await user.click(screen.getByRole("combobox", { name: "Roles" }));
  if (name === "Custom roles") {
    await user.click(screen.getByRole("button", { name: /^Custom roles/ }));
    return;
  }
  await user.click(
    screen.getByRole("button", { name: /^Granular permissions/ }),
  );
  await user.click(
    screen.getByRole("button", { name: new RegExp(`^${name}`) }),
  );
}

describe("RolePicker", () => {
  beforeEach(() => {
    vi.mocked(useRoles).mockReturnValue({
      data: [
        {
          id: "admin",
          role: "admin",
          name: "Admin",
          predefined: true,
          permission: {
            agent: ["read", "create", "delete"],
            log: ["read", "admin"],
          },
        },
        {
          id: "member",
          role: "member",
          name: "Member",
          predefined: true,
          permission: { agent: ["read"] },
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    vi.mocked(useAllPermissions).mockReturnValue({
      data: {
        agent: ["read", "create", "delete"],
        log: ["read"],
        guardrailsLog: ["read"],
        clientConnection: ["read"],
        mcpGateway: ["read", "create", "delete"],
      },
    } as unknown as ReturnType<typeof useAllPermissions>);
  });

  it("applies each choice at once and shows it on the trigger", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await openArea(user, "Agents");
    await user.click(screen.getByRole("checkbox", { name: /^Agent Writer/ }));
    expect(screen.getByTestId("value")).toHaveTextContent(
      "member,fixed:agents:writer",
    );
    expect(
      screen.getByRole("button", { name: "Remove Agent Writer" }),
    ).toBeVisible();
  });

  it("starts with Preset roles expanded by default and lets the user collapse and re-expand them", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("combobox", { name: "Roles" }));
    const presetHeader = screen.getByRole("button", { name: /^Preset roles/ });
    expect(presetHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("checkbox", { name: /^Member/ })).toBeVisible();

    await user.click(presetHeader);
    expect(presetHeader).toHaveAttribute("aria-expanded", "false");
    expect(presetHeader).toHaveTextContent("1 selected");
    expect(screen.queryByRole("checkbox", { name: /^Member/ })).toBeNull();

    await user.click(presetHeader);
    expect(presetHeader).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("checkbox", { name: /^Member/ })).toBeVisible();
  });

  it("keeps the last required role", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("combobox", { name: "Roles" }));
    await user.click(screen.getByRole("checkbox", { name: /^Member/ }));
    expect(screen.getByTestId("value")).toHaveTextContent("member");
  });

  it("replaces the selection in one click via Only and closes the dropdown", async () => {
    vi.mocked(useRoles).mockReturnValue({
      data: [
        {
          id: "editor",
          role: "editor",
          name: "Editor",
          predefined: true,
          permission: { agent: ["read", "create", "delete"] },
        },
        {
          id: "member",
          role: "member",
          name: "Member",
          predefined: true,
          permission: { agent: ["read"] },
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("combobox", { name: "Roles" }));
    await user.click(
      screen.getByRole("button", { name: "Select only Editor" }),
    );
    expect(screen.getByTestId("value")).toHaveTextContent(/^editor$/);
    expect(screen.queryByRole("dialog", { name: "Roles" })).toBeNull();
  });

  it("takes a whole area with its checkbox, skipping roles the viewer cannot grant", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("combobox", { name: "Roles" }));
    await user.click(
      screen.getByRole("button", { name: /^Granular permissions/ }),
    );
    // The viewer holds the reader permissions but not log:admin, so Log Admin
    // stays out.
    await user.click(
      screen.getByRole("checkbox", { name: "Select all Logs & Audit roles" }),
    );
    const value = screen.getByTestId("value");
    expect(value).toHaveTextContent("fixed:logs:reader");
    expect(value).not.toHaveTextContent("fixed:logs:admin");
  });

  it("refuses a role granting what the viewer lacks and says why", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await openArea(user, "Logs & Audit");
    const locked = screen.getByRole("checkbox", { name: /^Log Admin/ });
    expect(locked).toHaveAttribute("aria-disabled", "true");
    await user.click(locked);
    expect(screen.getByTestId("value")).toHaveTextContent(/^member$/);

    await user.click(
      screen.getByRole("button", { name: "Show what Log Admin grants" }),
    );
    expect(screen.getByText(/You can't grant this/)).toBeVisible();
  });

  it("unfolds a role's permissions in words, never as raw keys", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await openArea(user, "Agents");
    await user.click(
      screen.getByRole("button", { name: "Show what Agent Writer grants" }),
    );
    const granted = screen.getByRole("list", { name: "3 permissions" });
    expect(within(granted).getByText("View agents")).toBeVisible();
    expect(within(granted).getByText("Create agents")).toBeVisible();
    expect(granted).not.toHaveTextContent(":");
    // Nothing floats over the menu.
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("leaves out a stored permission that no longer exists", async () => {
    vi.mocked(useRoles).mockReturnValue({
      data: [
        {
          id: "member",
          role: "member",
          name: "Member",
          predefined: true,
          permission: { agent: ["read"] },
        },
        {
          id: "legacy",
          role: "legacy",
          name: "Legacy",
          predefined: false,
          permission: { agent: ["read", "configure-runtime"] },
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    const user = userEvent.setup();
    render(<Harness />);

    await openArea(user, "Custom roles");
    await user.click(
      screen.getByRole("button", { name: "Show what Legacy grants" }),
    );
    const granted = screen.getByRole("list", { name: "1 permission" });
    expect(granted).toHaveTextContent("View agents");
    expect(granted).not.toHaveTextContent("configure-runtime");
  });

  it("keeps redundancy details inside the unfolded row instead of repeating inline on every option", async () => {
    vi.mocked(useRoles).mockReturnValue({
      data: [
        {
          id: "member",
          role: "member",
          name: "Member",
          predefined: true,
          permission: { agent: ["read"] },
        },
        {
          id: "subset",
          role: "subset",
          name: "Subset Role",
          predefined: false,
          permission: { agent: ["read"] },
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);
    const user = userEvent.setup();
    render(<Harness />);

    await openArea(user, "Custom roles");
    expect(
      screen.getByRole("checkbox", { name: /^Subset Role/ }),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Included in/)).toBeNull();

    await user.click(
      screen.getByRole("button", { name: "Show what Subset Role grants" }),
    );
    expect(
      screen.getByText(
        (_, node) =>
          node?.tagName === "P" &&
          (node.textContent ?? "").includes(
            "Included in Member, which already grants all of this.",
          ),
      ),
    ).toBeVisible();
  });

  it("surfaces Show more when a long description is clamped and reveals the full description once without duplicating it", async () => {
    const longDescription =
      "Grants read and write access to release pipelines, staging deployments, canary rollouts, and incident runbooks across every shared workspace.";
    vi.mocked(useRoles).mockReturnValue({
      data: [
        {
          id: "member",
          role: "member",
          name: "Member",
          predefined: true,
          permission: { agent: ["read"] },
        },
        {
          id: "release-lead",
          role: "release-lead",
          name: "Release Lead",
          description: longDescription,
          predefined: false,
          permission: { agent: ["read"] },
        },
      ],
      isPending: false,
    } as unknown as ReturnType<typeof useRoles>);

    const scrollHeightSpy = vi
      .spyOn(HTMLElement.prototype, "scrollHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === longDescription ? 64 : 0;
      });
    const clientHeightSpy = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockImplementation(function (this: HTMLElement) {
        return this.textContent === longDescription ? 32 : 0;
      });

    try {
      const user = userEvent.setup();
      render(<Harness />);

      await openArea(user, "Custom roles");
      const showMore = screen.getByRole("button", { name: "Show more" });
      expect(showMore).toBeVisible();

      await user.click(showMore);
      expect(screen.queryByRole("button", { name: "Show more" })).toBeNull();
      const descriptions = screen.getAllByText(longDescription);
      expect(descriptions).toHaveLength(1);
      expect(descriptions[0]).not.toHaveClass("line-clamp-2");
    } finally {
      scrollHeightSpy.mockRestore();
      clientHeightSpy.mockRestore();
    }
  });

  it("finds a granular role by searching across areas", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    await user.click(screen.getByRole("combobox", { name: "Roles" }));
    await user.type(
      screen.getByRole("textbox", { name: "Search roles" }),
      "gateway writer",
    );
    await user.click(
      screen.getByRole("checkbox", { name: /^MCP Gateway Writer/ }),
    );
    expect(screen.getByTestId("value")).toHaveTextContent(
      "member,fixed:mcp-gateways:writer",
    );
  });

  describe("in a dialog", () => {
    /**
     * Lay out the field and the dialog's buttons at the given heights, in a
     * window tall enough that the menu stays on the side it was given.
     */
    function layOut({ fieldTop, footerTop }: Record<string, number>) {
      vi.spyOn(document.documentElement, "clientHeight", "get").mockReturnValue(
        1000,
      );
      vi.spyOn(document.documentElement, "clientWidth", "get").mockReturnValue(
        1440,
      );
      vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
        function (this: Element) {
          const top = this.matches('[role="combobox"]')
            ? fieldTop
            : this.matches('[data-slot="dialog-footer"]')
              ? footerTop
              : 0;
          const height = top ? 36 : 0;
          return {
            x: 0,
            y: top,
            top,
            bottom: top + height,
            left: 0,
            right: 0,
            width: 0,
            height,
            toJSON: () => ({}),
          };
        },
      );
    }

    function renderInDialog() {
      return render(
        <Dialog open>
          <DialogContent aria-describedby={undefined}>
            <DialogTitle>Change roles</DialogTitle>
            <Harness />
            <DialogStickyFooter>
              <span>Update roles</span>
            </DialogStickyFooter>
          </DialogContent>
        </Dialog>,
      );
    }

    it("opens above the field when the menu would cover the dialog's buttons", async () => {
      const user = userEvent.setup();
      layOut({ fieldTop: 430, footerTop: 500 });
      renderInDialog();
      await user.click(screen.getByRole("combobox", { name: "Roles" }));
      expect(screen.getByRole("dialog", { name: "Roles" })).toHaveAttribute(
        "data-side",
        "top",
      );
    });

    it("opens under the field when the menu ends above the dialog's buttons", async () => {
      const user = userEvent.setup();
      layOut({ fieldTop: 430, footerTop: 900 });
      renderInDialog();
      await user.click(screen.getByRole("combobox", { name: "Roles" }));
      expect(screen.getByRole("dialog", { name: "Roles" })).toHaveAttribute(
        "data-side",
        "bottom",
      );
    });

    it("uses the larger space above the field on phones when the menu must shrink", async () => {
      const user = userEvent.setup();
      vi.stubGlobal("innerWidth", 390);
      try {
        layOut({ fieldTop: 300, footerTop: 370 });
        renderInDialog();
        await user.click(screen.getByRole("combobox", { name: "Roles" }));
        expect(screen.getByRole("dialog", { name: "Roles" })).toHaveAttribute(
          "data-side",
          "top",
        );
      } finally {
        vi.unstubAllGlobals();
      }
    });

    it("stays under the field when there is no room above it either", async () => {
      const user = userEvent.setup();
      layOut({ fieldTop: 200, footerTop: 270 });
      renderInDialog();
      await user.click(screen.getByRole("combobox", { name: "Roles" }));
      expect(screen.getByRole("dialog", { name: "Roles" })).toHaveAttribute(
        "data-side",
        "bottom",
      );
    });
  });
});
