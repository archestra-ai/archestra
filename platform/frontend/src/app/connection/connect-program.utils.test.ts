// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  connectComputerLink,
  defaultProgramTarget,
  PROGRAM_TARGETS,
  programDownload,
  programTargetOs,
} from "./connect-program.utils";

describe("connectComputerLink", () => {
  it("carries the page's origin, encoded, and nothing else", () => {
    expect(connectComputerLink("http://127.0.0.1:3611")).toBe(
      "archestra://connect?url=http%3A%2F%2F127.0.0.1%3A3611",
    );
    expect(connectComputerLink("https://acme.example.com")).toBe(
      "archestra://connect?url=https%3A%2F%2Facme.example.com",
    );
  });
});

describe("program downloads", () => {
  it("downloads each system's program, and the context file, from the deployment", () => {
    expect(
      PROGRAM_TARGETS.map(
        (target) => programDownload({ target: target.id, appTargets: [] }).href,
      ),
    ).toEqual([
      "/api/archestra-cli/darwin-arm64",
      "/api/archestra-cli/darwin-x86_64",
      "/api/archestra-cli/linux-x86_64",
      "/api/archestra-cli/linux-arm64",
      "/api/archestra-cli/windows-x86_64",
      "/api/archestra-cli/windows-arm64",
    ]);
    expect(PROGRAM_TARGETS.map((target) => programTargetOs(target.id))).toEqual(
      ["macos", "macos", "linux", "linux", "windows", "windows"],
    );
  });

  it("downloads the app for a Mac the deployment serves it for, and the program file otherwise", () => {
    const appTargets = ["darwin-arm64"] as const;
    expect(programDownload({ target: "darwin-arm64", appTargets })).toEqual({
      href: "/api/archestra-cli/darwin-arm64/app",
      fileName: "Archestra.dmg",
      app: true,
    });
    // No app for this Mac, or none at all: the program file.
    for (const [target, served] of [
      ["darwin-x86_64", appTargets],
      ["darwin-arm64", []],
    ] as const) {
      expect(programDownload({ target, appTargets: served })).toEqual({
        href: `/api/archestra-cli/${target}`,
        fileName: "archestra",
        app: false,
      });
    }
    expect(programDownload({ target: "windows-x86_64", appTargets })).toEqual({
      href: "/api/archestra-cli/windows-x86_64",
      fileName: "archestra.exe",
      app: false,
    });
  });

  it("offers this browser's system first, with its processor when known", () => {
    expect(
      defaultProgramTarget({ platform: "macos", architecture: null }),
    ).toBe("darwin-arm64");
    expect(
      defaultProgramTarget({ platform: "macos", architecture: "x86" }),
    ).toBe("darwin-x86_64");
    expect(
      defaultProgramTarget({ platform: "linux", architecture: null }),
    ).toBe("linux-x86_64");
    expect(
      defaultProgramTarget({ platform: "linux", architecture: "arm" }),
    ).toBe("linux-arm64");
    expect(
      defaultProgramTarget({ platform: "windows", architecture: null }),
    ).toBe("windows-x86_64");
    expect(
      defaultProgramTarget({ platform: "windows", architecture: "arm" }),
    ).toBe("windows-arm64");
  });
});
