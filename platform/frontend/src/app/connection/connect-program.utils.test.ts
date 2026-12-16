// @vitest-environment node
import { describe, expect, it } from "vitest";
import type { ConnectManifest } from "@/lib/connect-program.query";
import {
  CONTEXT_FILE_DOWNLOAD_PATH,
  connectProgramCommand,
  connectsWithProgram,
  defaultProgramTarget,
  installAddsContext,
  offersProgramLinks,
  PROGRAM_TARGETS,
  programDownload,
  programDownloadPath,
  programFileName,
  programLink,
  programTargetOs,
} from "./connect-program.utils";

describe("connectsWithProgram", () => {
  const origin = "https://archestra.example.com";

  it("offers the program for an app with a plan the served program can run", () => {
    expect(
      connectsWithProgram({
        manifest: manifest(),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(true);
  });

  it("keeps today's command for an app without a plan", () => {
    expect(
      connectsWithProgram({ manifest: manifest(), clientId: "cursor", origin }),
    ).toBe(false);
  });

  it("keeps today's command for an app the deployment does not list or show", () => {
    expect(
      connectsWithProgram({
        manifest: manifest({ apps: [app({ enabled: false })] }),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(false);
    expect(
      connectsWithProgram({
        manifest: manifest({ apps: [] }),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(false);
  });

  it("keeps today's command while the served program is older than a minimum, or missing", () => {
    // Older than the deployment's minimum.
    expect(
      connectsWithProgram({
        manifest: manifest({ programVersion: "0.1.9" }),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(false);
    // Meets the deployment's minimum, not the app's own.
    expect(
      connectsWithProgram({
        manifest: manifest({
          programVersion: "0.2.0",
          apps: [app({ minProgramVersion: "0.3.0" })],
        }),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(false);
    expect(
      connectsWithProgram({
        manifest: manifest({ programVersion: null }),
        clientId: "claude-code",
        origin,
      }),
    ).toBe(false);
  });

  it("keeps today's command when the program would refuse the page's address", () => {
    expect(
      connectsWithProgram({
        manifest: manifest(),
        clientId: "claude-code",
        origin: "http://archestra.internal:3000",
      }),
    ).toBe(false);
    expect(
      connectsWithProgram({
        manifest: manifest(),
        clientId: "claude-code",
        origin: "http://localhost:3000",
      }),
    ).toBe(true);
  });

  it("keeps today's command without the deployment's answer", () => {
    expect(
      connectsWithProgram({ manifest: null, clientId: "claude-code", origin }),
    ).toBe(false);
  });
});

describe("connectProgramCommand", () => {
  it("names the deployment by the host of the page, with its port when it has one", () => {
    expect(connectProgramCommand("claude-code", "127.0.0.1:3611")).toBe(
      "archestra connect claude-code --host 127.0.0.1:3611",
    );
    expect(connectProgramCommand("codex", "acme.example.com")).toBe(
      "archestra connect codex --host acme.example.com",
    );
  });

  it("quotes a host that a shell would read as a pattern", () => {
    expect(connectProgramCommand("claude-code", "[::1]:3000")).toBe(
      'archestra connect claude-code --host "[::1]:3000"',
    );
  });
});

describe("programLink", () => {
  it("carries the page's origin, encoded, and the app to connect", () => {
    expect(
      programLink({
        action: "connect",
        origin: "http://localhost:3000",
        clientId: "claude-code",
      }),
    ).toBe(
      "archestra://connect?url=http%3A%2F%2Flocalhost%3A3000&app=claude-code",
    );
    expect(
      programLink({
        action: "connect",
        origin: "https://archestra.example.com",
        clientId: "codex",
      }),
    ).toBe(
      "archestra://connect?url=https%3A%2F%2Farchestra.example.com&app=codex",
    );
  });

  it("carries the page's connect run last, when there is one", () => {
    expect(
      programLink({
        action: "connect",
        origin: "http://localhost:3000",
        clientId: "claude-code",
        run: "0123456789abcdef0123456789abcdef",
      }),
    ).toBe(
      "archestra://connect?url=http%3A%2F%2Flocalhost%3A3000&app=claude-code&run=0123456789abcdef0123456789abcdef",
    );
  });

  it("carries only the app to disconnect", () => {
    expect(programLink({ action: "disconnect", clientId: "claude-code" })).toBe(
      "archestra://disconnect?app=claude-code",
    );
  });
});

describe("installAddsContext", () => {
  it("is one command from the program that adds the deployment at its install", () => {
    expect(installAddsContext(manifest({ programVersion: "0.2.5" }))).toBe(
      true,
    );
    expect(installAddsContext(manifest({ programVersion: "0.3.0" }))).toBe(
      true,
    );
  });

  it("keeps the context add for an older program, none served, or no manifest", () => {
    expect(installAddsContext(manifest({ programVersion: "0.2.4" }))).toBe(
      false,
    );
    expect(installAddsContext(manifest({ programVersion: null }))).toBe(false);
    expect(installAddsContext(null)).toBe(false);
  });
});

describe("offersProgramLinks", () => {
  it("offers the links on Windows and Linux with a program that opens them", () => {
    for (const platform of ["windows", "linux"] as const) {
      expect(offersProgramLinks({ manifest: manifest(), platform })).toBe(true);
      expect(
        offersProgramLinks({
          manifest: manifest({ programVersion: "0.3.1" }),
          platform,
        }),
      ).toBe(true);
    }
  });

  it("keeps the command alone on macOS where the deployment serves no app", () => {
    expect(
      offersProgramLinks({ manifest: manifest(), platform: "macos" }),
    ).toBe(false);
  });

  it("offers the links on macOS where the deployment serves the app, which takes them", () => {
    for (const appTargets of [
      ["darwin-arm64", "darwin-x86_64"],
      ["darwin-x86_64"],
    ] as const) {
      expect(
        offersProgramLinks({
          manifest: manifest({ appTargets: [...appTargets] }),
          platform: "macos",
        }),
      ).toBe(true);
    }
    expect(
      offersProgramLinks({
        manifest: manifest({
          appTargets: ["darwin-arm64"],
          programVersion: null,
        }),
        platform: "macos",
      }),
    ).toBe(false);
  });

  it("keeps the command alone with an older program, or without one", () => {
    expect(
      offersProgramLinks({
        manifest: manifest({
          programVersion: "0.1.9",
          minProgramVersion: "0.1.0",
        }),
        platform: "windows",
      }),
    ).toBe(false);
    expect(
      offersProgramLinks({
        manifest: manifest({ programVersion: null }),
        platform: "linux",
      }),
    ).toBe(false);
    expect(offersProgramLinks({ manifest: null, platform: "windows" })).toBe(
      false,
    );
  });
});

describe("program downloads", () => {
  it("downloads each system's program, and the context file, from the deployment", () => {
    expect(
      PROGRAM_TARGETS.map((target) => programDownloadPath(target.id)),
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
    expect(CONTEXT_FILE_DOWNLOAD_PATH).toBe("/api/archestra-cli/context");
  });

  it("adds the deployment of the page to the program, with nothing but its address", () => {
    expect(
      programLink({ action: "context", origin: "http://127.0.0.1:3611" }),
    ).toBe("archestra://context?url=http%3A%2F%2F127.0.0.1%3A3611");
    expect(
      programLink({ action: "context", origin: "https://acme.example.com" }),
    ).toBe("archestra://context?url=https%3A%2F%2Facme.example.com");
  });

  it("names the page's connect run in the download, and saves the file under the program's name", () => {
    expect(
      programDownloadPath("windows-x86_64", "0123456789abcdef0123456789abcdef"),
    ).toBe(
      "/api/archestra-cli/windows-x86_64?run=0123456789abcdef0123456789abcdef",
    );
    expect(PROGRAM_TARGETS.map((target) => programFileName(target.id))).toEqual(
      [
        "archestra",
        "archestra",
        "archestra",
        "archestra",
        "archestra.exe",
        "archestra.exe",
      ],
    );
  });

  it("downloads the app for a Mac the deployment serves it for, and the program file otherwise", () => {
    const run = "0123456789abcdef0123456789abcdef";
    const appTargets = ["darwin-arm64"] as const;
    expect(programDownload({ target: "darwin-arm64", appTargets })).toEqual({
      href: "/api/archestra-cli/darwin-arm64/app",
      fileName: "Archestra.dmg",
      app: true,
    });
    expect(
      programDownload({ target: "darwin-arm64", appTargets, run }),
    ).toEqual({
      href: `/api/archestra-cli/darwin-arm64/app?run=${run}`,
      fileName: "Archestra.dmg",
      app: true,
    });
    // No app for this Mac, or none at all: the program file, as before.
    for (const [target, served] of [
      ["darwin-x86_64", appTargets],
      ["darwin-arm64", []],
    ] as const) {
      expect(programDownload({ target, appTargets: served, run })).toEqual({
        href: `/api/archestra-cli/${target}?run=${run}`,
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

// ===

function app(
  overrides: Partial<ConnectManifest["apps"][number]> = {},
): ConnectManifest["apps"][number] {
  return {
    id: "claude-code",
    label: "Claude Code",
    enabled: true,
    hasPlan: true,
    revision: 1,
    minProgramVersion: null,
    command: "claude",
    detect: [],
    footprint: [],
    quitsApp: false,
    ...overrides,
  };
}

function manifest(overrides: Partial<ConnectManifest> = {}): ConnectManifest {
  return {
    format: 1,
    deploymentId: null,
    appName: "Example Platform",
    programVersion: "0.2.0",
    programSha256: null,
    appTargets: [],
    minProgramVersion: "0.2.0",
    mcpToolPrefix: "archestra__",
    resultFields: ["parts", "signIn"],
    startFields: ["exclude"],
    setupRefresh: true,
    platformVersion: "1.6.0",
    icon: null,
    apps: [app(), app({ id: "cursor", label: "Cursor", hasPlan: false })],
    ...overrides,
  };
}
