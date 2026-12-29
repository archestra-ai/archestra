import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  type DesktopDevice,
  useDesktopDeviceSetupCode,
} from "@/lib/desktop-device.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { useOrganization } from "@/lib/organization.query";
import { McpBridgeSetup, McpBridgeSetupStatus } from "./mcp-bridge-setup";

vi.mock("@/lib/desktop-device.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/desktop-device.query")>()),
  useDesktopDeviceSetupCode: vi.fn(),
}));
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/organization.query");

function device(online: boolean): DesktopDevice {
  return { name: "work-laptop", online } as unknown as DesktopDevice;
}

describe("McpBridgeSetup", () => {
  beforeEach(() => {
    vi.mocked(useAppName).mockReturnValue("Example Platform");
    vi.mocked(useOrganization).mockReturnValue({
      data: undefined,
    } as unknown as ReturnType<typeof useOrganization>);
    vi.mocked(useDesktopDeviceSetupCode).mockReturnValue({
      data: "setup-code",
    } as unknown as ReturnType<typeof useDesktopDeviceSetupCode>);
  });

  it("puts the setup code in the command, and says running it signs the device in", () => {
    render(<McpBridgeSetup device={null} />);

    expect(
      screen.getByText(/ARCHESTRA_SETUP_CODE=setup-code/),
    ).toBeInTheDocument();
    expect(
      screen.getByText(
        "Running it signs your device in to Example Platform and links it to your account.",
      ),
    ).toBeVisible();
    expect(screen.queryByText(/Approve/)).toBeNull();
    expect(screen.queryByRole("button", { name: /approve/i })).toBeNull();
  });

  it("names the device once it is there, and says when its MCP bridge is online", () => {
    const { rerender } = render(
      <>
        <McpBridgeSetup device={device(false)} />
        <McpBridgeSetupStatus device={device(false)} />
      </>,
    );
    expect(
      screen.getByText(
        /is signed in to Example Platform and linked to your account/,
      ),
    ).toBeVisible();
    expect(screen.getByText("Linking work-laptop...")).toBeVisible();

    rerender(
      <>
        <McpBridgeSetup device={device(true)} />
        <McpBridgeSetupStatus device={device(true)} />
      </>,
    );
    expect(screen.getByText("work-laptop is linked")).toBeVisible();
  });

  it("signs in in the browser when no setup code could be had", () => {
    vi.mocked(useDesktopDeviceSetupCode).mockReturnValue({
      data: null,
    } as unknown as ReturnType<typeof useDesktopDeviceSetupCode>);

    render(<McpBridgeSetup device={null} />);

    expect(screen.queryByText(/ARCHESTRA_SETUP_CODE/)).toBeNull();
    expect(
      screen.getByText(
        "Your device signs in to Example Platform on the browser page it opens.",
      ),
    ).toBeVisible();
  });
});
