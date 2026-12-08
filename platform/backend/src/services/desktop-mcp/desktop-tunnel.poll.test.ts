import { afterEach, describe, expect, test, vi } from "vitest";
import config from "@/config";
import DesktopDeviceModel from "@/models/desktop-device";
import DesktopMcpRequestModel from "@/models/desktop-mcp-request";
import type { DesktopDevice } from "@/types/desktop-mcp";

// The notifier never fires: every wait runs to its timeout.
const waits = vi.hoisted(() => [] as number[]);
vi.mock("@/services/shared-notify-hub", () => ({
  sharedNotifyHub: {
    channel: () => ({
      notify: async () => undefined,
      wait: ({ timeoutMs }: { timeoutMs: number }) => {
        waits.push(timeoutMs);
        return new Promise<void>((resolve) => setTimeout(resolve, timeoutMs));
      },
    }),
  },
}));

const { desktopTunnelService } = await import("./desktop-tunnel");

describe("desktopTunnelService.poll", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    waits.length = 0;
  });

  test("an empty poll reads the queue when it starts and when its wait ends", async () => {
    vi.useFakeTimers();
    vi.spyOn(DesktopDeviceModel, "recordPoll").mockResolvedValue();
    vi.spyOn(DesktopMcpRequestModel, "deleteExpired").mockResolvedValue();
    const claim = vi
      .spyOn(DesktopMcpRequestModel, "claimPending")
      .mockResolvedValue([]);
    const device = {
      id: "device-1",
      lastPolledAt: new Date(),
      clientVersion: null,
      clientTarget: null,
      clientSha256: null,
    } as unknown as DesktopDevice;

    const poll = desktopTunnelService.poll({
      device,
      program: { version: null, target: null, sha256: null },
      limit: 10,
      timeoutMs: 60_000,
      signal: new AbortController().signal,
    });
    await vi.advanceTimersByTimeAsync(config.mcpBridge.pollMaxWaitMs);

    await expect(poll).resolves.toEqual([]);
    // One wait for the whole poll, not one every couple of seconds.
    expect(waits).toEqual([config.mcpBridge.pollMaxWaitMs]);
    expect(claim).toHaveBeenCalledTimes(2);
  });
});
