import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type ConnectedDevice,
  useConnectedDevices,
  useRevokeConnectedDevice,
} from "@/lib/connected-device.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { DevicesTable } from "./devices-table";

vi.mock("@/lib/connected-device.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/components/link", () => ({
  default: ({
    href,
    children,
  }: {
    href: string;
    children: React.ReactNode;
  }) => <a href={href}>{children}</a>,
}));

const revoke = vi.fn();

function device(overrides: Partial<ConnectedDevice> = {}): ConnectedDevice {
  return {
    id: "device-1",
    name: "work-laptop",
    platform: "macos",
    signedInAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-02T00:00:00.000Z",
    online: true,
    agents: [
      { clientId: "claude-code", name: "Claude Code" },
      { clientId: "codex", name: "Codex" },
    ],
    programVersion: "0.4.0",
    programUpdate: null,
    programAutoUpdate: true,
    servers: [],
    ...overrides,
  } as ConnectedDevice;
}

function show(devices: ConnectedDevice[]) {
  vi.mocked(useConnectedDevices).mockReturnValue({
    data: devices,
    isLoadingError: false,
  } as ReturnType<typeof useConnectedDevices>);
  return render(<DevicesTable />);
}

describe("DevicesTable", () => {
  beforeEach(() => {
    revoke.mockReset();
    vi.mocked(useAppName).mockReturnValue("Example Platform");
    vi.mocked(useRevokeConnectedDevice).mockReturnValue({
      mutate: revoke,
      isPending: false,
    } as unknown as ReturnType<typeof useRevokeConnectedDevice>);
  });

  it("shows nothing while the reader has no device, and no row for a new one without a way to one", () => {
    const { container } = show([]);
    expect(container).toBeEmptyDOMElement();

    show([device()]);
    expect(screen.queryByText("Connect new device")).not.toBeInTheDocument();
  });

  it("lists each computer as one device: its name, its system and when it was last active", () => {
    show([
      device(),
      device({
        id: "device-2",
        name: "home-desktop",
        platform: "linux",
        online: false,
        agents: [],
        programVersion: null,
      }),
    ]);

    const devices = screen.getByRole("region", { name: "Your devices" });
    expect(
      within(devices)
        .getAllByRole("columnheader")
        .map((header) => header.textContent),
    ).toEqual(["Device", "Last activeActions"]);
    const laptop = within(devices).getByRole("row", { name: /work-laptop/ });
    expect(laptop).toHaveTextContent("macOS");
    expect(laptop).toHaveTextContent("Now");
    const desktop = within(devices).getByRole("row", { name: /home-desktop/ });
    expect(desktop).toHaveTextContent("Linux");
    // No word of an MCP bridge: a device is the whole computer.
    expect(devices).not.toHaveTextContent(/bridge/i);
  });

  it("revokes the whole device with one action, after a confirmation that says what ends", async () => {
    show([device()]);

    await userEvent.click(
      screen.getByRole("button", { name: "Revoke work-laptop" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Revoke work-laptop?" });
    expect(dialog).toHaveTextContent(
      "Signs out and disconnects this device from Example Platform. You can reconnect anytime.",
    );
    expect(revoke).not.toHaveBeenCalled();

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Revoke" }),
    );
    expect(revoke).toHaveBeenCalledWith("device-1", expect.anything());
  });

  it("canceling a revoke leaves the device intact and switching devices targets the new one", async () => {
    show([
      device(),
      device({ id: "device-2", name: "home-desktop", platform: "linux" }),
    ]);

    await userEvent.click(
      screen.getByRole("button", { name: "Revoke work-laptop" }),
    );
    const firstDialog = screen.getByRole("dialog", {
      name: "Revoke work-laptop?",
    });
    await userEvent.click(
      within(firstDialog).getByRole("button", { name: "Cancel" }),
    );
    expect(revoke).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole("button", { name: "Revoke home-desktop" }),
    );
    const secondDialog = screen.getByRole("dialog", {
      name: "Revoke home-desktop?",
    });
    await userEvent.click(
      within(secondDialog).getByRole("button", { name: "Revoke" }),
    );
    expect(revoke).toHaveBeenCalledTimes(1);
    expect(revoke).toHaveBeenCalledWith("device-2", expect.anything());
  });

  it("says when the app on a device has an update", () => {
    show([device({ programUpdate: { version: "0.5.0" } })]);

    expect(
      screen.getByText(
        "A new version of the Archestra app (0.5.0) is available",
      ),
    ).toBeVisible();
  });
});
