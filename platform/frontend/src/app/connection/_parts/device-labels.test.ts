import { describe, expect, it } from "vitest";
import {
  devicePlatformLabel,
  deviceProgramUpdateNotice,
} from "./device-labels";

describe("devicePlatformLabel", () => {
  it("names each system that the app runs on", () => {
    expect(devicePlatformLabel("macos")).toBe("macOS");
    expect(devicePlatformLabel("windows")).toBe("Windows");
    expect(devicePlatformLabel("linux")).toBe("Linux");
  });
});

describe("deviceProgramUpdateNotice", () => {
  const notice = (
    device: Partial<Parameters<typeof deviceProgramUpdateNotice>[0]>,
  ) =>
    deviceProgramUpdateNotice({
      programUpdate: { version: "0.2.0" },
      programAutoUpdate: true,
      ...device,
    });
  const sentence = (device: Parameters<typeof notice>[0]) => {
    const text = notice(device)?.text;
    return text && `${text.before}${text.command}${text.after}`;
  };

  it("shows nothing for a device with no update", () => {
    expect(notice({ programUpdate: null })).toBeNull();
  });

  it("names the new version when it is known", () => {
    expect(notice({})?.title).toBe(
      "A new version of the Archestra app (0.2.0) is available",
    );
    expect(notice({ programUpdate: { version: null } })?.title).toBe(
      "A new version of the Archestra app is available",
    );
  });

  it("says that a device whose app updates by itself does so, and how to update now", () => {
    expect(sentence({ programAutoUpdate: true })).toBe(
      "The device updates by itself when no tool call is running. To update now, run archestra update in a terminal on that device.",
    );
  });

  it("tells the user to run the command on a device that does not update by itself", () => {
    expect(sentence({ programAutoUpdate: false })).toBe(
      "Run archestra update in a terminal on that device.",
    );
  });

  it("gives the command apart from the words around it", () => {
    expect(notice({ programAutoUpdate: false })?.text).toEqual({
      before: "Run ",
      command: "archestra update",
      after: " in a terminal on that device.",
    });
  });
});
