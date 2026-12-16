import { describe, expect, it } from "vitest";
import {
  bridgeCommand,
  installCliCommand,
  installCommand,
  UNINSTALL_COMMAND,
} from "./mcp-bridge-command";

describe("installCommand", () => {
  it("runs the install script of the deployment, at its address without /v1", () => {
    expect(installCommand("https://archestra.example.com/v1", false)).toBe(
      "curl -fsSL https://archestra.example.com/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url https://archestra.example.com",
    );
  });

  it("gives Windows a PowerShell command that works in PowerShell 5.1", () => {
    expect(installCommand("https://archestra.example.com/v1", true)).toBe(
      `$env:ARCHESTRA_URL = 'https://archestra.example.com'; \`\n` +
        "  irm https://archestra.example.com/api/archestra-cli/install.ps1 | iex",
    );
  });

  it("accepts a base URL that ends with a slash", () => {
    expect(installCommand("https://gateway.example.com/v1/", false)).toContain(
      "--url https://gateway.example.com",
    );
    expect(installCommand("https://gateway.example.com/v1/", true)).toContain(
      "$env:ARCHESTRA_URL = 'https://gateway.example.com';",
    );
  });

  it("keeps a path that is before /v1, and a base URL that has no /v1", () => {
    expect(installCommand("https://example.com/archestra/v1", true)).toContain(
      "irm https://example.com/archestra/api/archestra-cli/install.ps1",
    );
    expect(installCommand("http://localhost:3000", false)).toContain(
      "--url http://localhost:3000",
    );
  });

  it("does not start the MCP bridge", () => {
    for (const windows of [false, true]) {
      expect(
        installCommand("https://archestra.example.com/v1", windows),
      ).not.toContain("bridge");
    }
  });
});

describe("installCliCommand", () => {
  it("installs, then adds the deployment as a context with the installed program", () => {
    expect(installCliCommand("http://localhost:3000", false, false)).toBe(
      "curl -fsSL http://localhost:3000/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url http://localhost:3000 && \\\n" +
        "  ~/.archestra/bin/archestra context add http://localhost:3000",
    );
  });

  it("gives Windows the same steps with no &&, which PowerShell 5.1 does not have", () => {
    const command = installCliCommand(
      "https://archestra.example.com/v1",
      true,
      false,
    );
    expect(command).toBe(
      `$env:ARCHESTRA_URL = 'https://archestra.example.com'; \`\n` +
        "  irm https://archestra.example.com/api/archestra-cli/install.ps1 | iex; `\n" +
        '  & "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" `\n' +
        "    context add https://archestra.example.com",
    );
    expect(command).not.toContain("&&");
  });

  it("is the install alone where the served program adds the deployment itself", () => {
    for (const windows of [false, true]) {
      expect(
        installCliCommand("https://archestra.example.com/v1", windows, true),
      ).toBe(installCommand("https://archestra.example.com/v1", windows));
    }
  });

  it("does not switch the current context or start the MCP bridge", () => {
    for (const windows of [false, true]) {
      const command = installCliCommand(
        "http://localhost:3000",
        windows,
        false,
      );
      expect(command).not.toContain("--use");
      expect(command).not.toContain("bridge");
    }
  });
});

describe("bridgeCommand", () => {
  it("installs, then starts the MCP bridge with the installed program", () => {
    expect(bridgeCommand("https://archestra.example.com/v1", false)).toBe(
      "curl -fsSL https://archestra.example.com/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url https://archestra.example.com && \\\n" +
        "  ~/.archestra/bin/archestra bridge start \\\n" +
        "    --url https://archestra.example.com",
    );
  });

  it("gives Windows the same steps with no &&, which PowerShell 5.1 does not have", () => {
    const command = bridgeCommand("https://archestra.example.com/v1", true);
    expect(command).toBe(
      `$env:ARCHESTRA_URL = 'https://archestra.example.com'; \`\n` +
        "  irm https://archestra.example.com/api/archestra-cli/install.ps1 | iex; `\n" +
        '  & "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" `\n' +
        "    bridge start --url https://archestra.example.com",
    );
    expect(command).not.toContain("&&");
  });

  it("passes the setup code of the dialog to the program", () => {
    expect(
      bridgeCommand(
        "https://archestra.example.com/v1",
        false,
        "AbCdEfGhIjKlMnOpQrStUv",
      ),
    ).toContain(
      "--url https://archestra.example.com \\\n    --setup-code AbCdEfGhIjKlMnOpQrStUv",
    );
    expect(
      bridgeCommand(
        "https://archestra.example.com/v1",
        true,
        "AbCdEfGhIjKlMnOpQrStUv",
      ),
    ).toContain(
      "bridge start --url https://archestra.example.com --setup-code AbCdEfGhIjKlMnOpQrStUv",
    );
  });
});

describe("UNINSTALL_COMMAND", () => {
  it("uses the bare program name, which the install puts on the PATH", () => {
    expect(UNINSTALL_COMMAND).toBe("archestra uninstall");
  });
});
