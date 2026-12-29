import { describe, expect, test } from "vitest";
import {
  DESKTOP_MCP_ARGUMENTS_MIN_PROGRAM_VERSION,
  isProgramUpdate,
  MCP_BRIDGE_AUTO_UPDATE_MIN_PROGRAM_VERSION,
  programAppliesDesktopMcpArguments,
  programUpdatesByItself,
} from "./desktop-mcp";

describe("programAppliesDesktopMcpArguments", () => {
  test("the first version with arguments, and each one after it, applies them", () => {
    expect(
      programAppliesDesktopMcpArguments(
        DESKTOP_MCP_ARGUMENTS_MIN_PROGRAM_VERSION,
      ),
    ).toBe(true);
    for (const version of ["0.1.2", "0.1.3", "0.1.10", "0.2.0", "1.0.0"]) {
      expect(programAppliesDesktopMcpArguments(version), version).toBe(true);
    }
  });

  test("a version before it does not", () => {
    for (const version of ["0.1.0", "0.1.1", "0.0.9", "0.1"]) {
      expect(programAppliesDesktopMcpArguments(version), version).toBe(false);
    }
  });

  test("the numbers are compared as numbers, not as text", () => {
    expect(programAppliesDesktopMcpArguments("0.1.10")).toBe(true);
    expect(programAppliesDesktopMcpArguments("0.10.0")).toBe(true);
    expect(programAppliesDesktopMcpArguments("0.01.1")).toBe(false);
  });

  test("a part that is missing counts as 0", () => {
    expect(programAppliesDesktopMcpArguments("0.2")).toBe(true);
    expect(programAppliesDesktopMcpArguments("1")).toBe(true);
    expect(programAppliesDesktopMcpArguments("0.1.2.0")).toBe(true);
  });

  test("what comes after - or + is not compared", () => {
    expect(programAppliesDesktopMcpArguments("0.1.2-dev")).toBe(true);
    expect(programAppliesDesktopMcpArguments("0.1.2+build.7")).toBe(true);
    expect(programAppliesDesktopMcpArguments("v0.1.2")).toBe(true);
    expect(programAppliesDesktopMcpArguments(" 0.1.2 ")).toBe(true);
    expect(programAppliesDesktopMcpArguments("0.1.1-dev")).toBe(false);
  });

  test("a device with no version, or with a text that is not a version, does not", () => {
    for (const version of [
      null,
      undefined,
      "",
      "  ",
      "dev",
      "latest",
      "0.1.x",
      "0..2",
      ".1.2",
      "0.1.2.",
      "0.1.2rc1",
      "-1.0.0",
      "1.0.0.0.0",
    ]) {
      expect(programAppliesDesktopMcpArguments(version), String(version)).toBe(
        false,
      );
    }
  });
});

describe("programUpdatesByItself", () => {
  test("a Windows device does, with each version and with none", () => {
    for (const version of ["0.1.0", "0.1.8", "0.1.9", null, "dev"]) {
      expect(
        programUpdatesByItself({ platform: "windows", version }),
        String(version),
      ).toBe(true);
    }
  });

  test("a macOS or Linux device does from the first version that has it", () => {
    for (const platform of ["macos", "linux"]) {
      for (const version of [
        MCP_BRIDGE_AUTO_UPDATE_MIN_PROGRAM_VERSION,
        "0.1.9-dev",
        "0.1.10",
        "0.2.0",
      ]) {
        expect(
          programUpdatesByItself({ platform, version }),
          `${platform} ${version}`,
        ).toBe(true);
      }
      for (const version of ["0.1.8", "0.1.8-dev", "0.1.0", null, "dev"]) {
        expect(
          programUpdatesByItself({ platform, version }),
          `${platform} ${version}`,
        ).toBe(false);
      }
    }
  });
});

describe("isProgramUpdate", () => {
  const served = (version: string | null, sha256 = "b") => ({
    version,
    sha256,
  });
  const device = (version: string | null | undefined, sha256 = "a") => ({
    version,
    sha256,
  });

  test("another file of a newer version, or of the same one, is an update", () => {
    expect(
      isProgramUpdate({ served: served("0.5.4"), device: device("0.5.3") }),
    ).toBe(true);
    expect(
      isProgramUpdate({ served: served("0.5.4"), device: device("0.5.4") }),
    ).toBe(true);
  });

  test("an older program is no update: the device runs a newer one", () => {
    expect(
      isProgramUpdate({ served: served("0.5.4"), device: device("0.5.5") }),
    ).toBe(false);
    // A local build names its version with a suffix: only the numbers count.
    expect(
      isProgramUpdate({ served: served("0.5.4"), device: device("0.5.5-dev") }),
    ).toBe(false);
    expect(
      isProgramUpdate({ served: served("0.5.10"), device: device("0.5.9") }),
    ).toBe(true);
  });

  test("the file the device runs is no update, whatever the case of its SHA-256", () => {
    expect(
      isProgramUpdate({
        served: served("0.6.0", "ABCD"),
        device: device("0.5.0", "abcd"),
      }),
    ).toBe(false);
  });

  test("a served program whose version is unknown is no update, as the device would not install it", () => {
    expect(
      isProgramUpdate({ served: served(null), device: device("0.5.0") }),
    ).toBe(false);
    expect(
      isProgramUpdate({ served: served("latest"), device: device("0.5.0") }),
    ).toBe(false);
  });

  test("a device that reported no version runs a program from before the versions: any version is newer", () => {
    expect(
      isProgramUpdate({ served: served("0.1.0"), device: device(null) }),
    ).toBe(true);
    expect(
      isProgramUpdate({ served: served("0.1.0"), device: device(undefined) }),
    ).toBe(true);
  });
});
