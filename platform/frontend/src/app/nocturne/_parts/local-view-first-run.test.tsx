import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { useConnectedDevices } from "@/lib/connected-device.query";
import { LocalViewFirstRun } from "./local-view-first-run";

vi.mock("@/lib/connected-device.query");
vi.mock("./discovery-view", () => ({
  DiscoveryView: () => <p>Reading your sessions</p>,
}));

function renderWith(devices: { online: boolean }[]) {
  vi.mocked(useConnectedDevices).mockReturnValue({
    data: devices,
    isPending: false,
  } as unknown as ReturnType<typeof useConnectedDevices>);
  render(<LocalViewFirstRun firstRun={{ kind: "starting" }} />);
}

describe("LocalViewFirstRun", () => {
  it.each([[[]], [[{ online: false }]]])(
    "waits for a device while none is online",
    (devices) => {
      renderWith(devices);
      expect(screen.getByText("Waiting for your device")).toBeVisible();
    },
  );

  it("shows the first run once one is", () => {
    renderWith([{ online: false }, { online: true }]);
    expect(screen.getByText("Reading your sessions")).toBeVisible();
  });
});
