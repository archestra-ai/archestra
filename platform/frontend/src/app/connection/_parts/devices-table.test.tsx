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

  it("shows nothing while the reader has no device", () => {
    const { container } = show([]);
    expect(container).toBeEmptyDOMElement();
  });

  it("lists each computer as one device, with its agents and what its app reports", () => {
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
    const laptop = within(devices).getByRole("row", { name: /work-laptop/ });
    expect(laptop).toHaveTextContent("macOS");
    expect(laptop).toHaveTextContent("Online");
    expect(laptop).toHaveTextContent("Claude Code, Codex");
    expect(laptop).toHaveTextContent("0.4.0");
    const desktop = within(devices).getByRole("row", { name: /home-desktop/ });
    expect(desktop).toHaveTextContent("Linux");
    expect(desktop).toHaveTextContent("Signed in");
    // No word of an MCP bridge: a device is the whole computer.
    expect(devices).not.toHaveTextContent(/bridge/i);
  });

  it("revokes the whole device with one action, after a confirmation that says what ends", async () => {
    show([device()]);

    await userEvent.click(
      screen.getByRole("button", { name: "Revoke work-laptop" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Revoke device" });
    expect(dialog).toHaveTextContent(
      'The app on "work-laptop" is signed out of Example Platform. Its agents, MCP servers and session uploads stop working with Example Platform until you log in from the app on that computer again.',
    );
    expect(revoke).not.toHaveBeenCalled();

    await userEvent.click(
      within(dialog).getByRole("button", { name: "Revoke" }),
    );
    expect(revoke).toHaveBeenCalledWith("device-1", expect.anything());
  });

  it("opens a device to list the MCP servers it runs, failed ones with why", async () => {
    show([
      device({
        servers: [
          {
            catalogId: "catalog-1",
            name: "Filesystem",
            icon: null,
            iconUrl: null,
            state: "running",
            lastError: null,
            command: "npx server-filesystem",
            url: null,
            enabled: true,
            toolCount: 14,
          },
          {
            catalogId: "catalog-2",
            name: "Notes",
            icon: null,
            iconUrl: null,
            state: "failed",
            lastError: "spawn notes-mcp ENOENT",
            command: "notes-mcp",
            url: null,
            enabled: true,
            toolCount: 0,
          },
        ],
      }),
    ]);

    const toggle = screen.getByRole("button", {
      name: "Show the MCP servers of work-laptop",
    });
    expect(toggle).toHaveTextContent("1 running · 1 failed");
    expect(screen.queryByRole("list")).not.toBeInTheDocument();

    await userEvent.click(toggle);

    const servers = within(
      screen.getByRole("list", { name: "MCP servers of work-laptop" }),
    ).getAllByRole("listitem");
    // The failed one first.
    expect(servers[0]).toHaveTextContent("Notes");
    expect(servers[0]).toHaveTextContent("Failed");
    expect(servers[1]).toHaveTextContent("Filesystem");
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
