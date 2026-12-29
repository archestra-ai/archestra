import { describe, expect, it } from "vitest";
import {
  bridgeCommand,
  installCommand,
  loginCommand,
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

describe("loginCommand", () => {
  it("installs, then signs in to this deployment with the installed program", () => {
    expect(loginCommand("http://localhost:3000", false)).toBe(
      "curl -fsSL http://localhost:3000/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url http://localhost:3000 && \\\n" +
        "  ~/.archestra/bin/archestra login --url http://localhost:3000",
    );
  });

  it("gives Windows the same steps with no &&, which PowerShell 5.1 does not have", () => {
    const command = loginCommand("https://archestra.example.com/v1", true);
    expect(command).toBe(
      `$env:ARCHESTRA_URL = 'https://archestra.example.com'; \`\n` +
        "  irm https://archestra.example.com/api/archestra-cli/install.ps1 | iex; `\n" +
        '  & "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" `\n' +
        "    login --url https://archestra.example.com",
    );
    expect(command).not.toContain("&&");
  });

  it("does not start the MCP bridge", () => {
    for (const windows of [false, true]) {
      expect(loginCommand("http://localhost:3000", windows)).not.toContain(
        "bridge",
      );
    }
  });

  // The code goes in the program's environment: another user of the
  // computer can read a command line (`ps`), not another user's environment.
  it("carries the setup code of the page in the environment, so the login needs no browser", () => {
    const command = loginCommand("http://localhost:3000", false, "s3tup_C0de");
    expect(command).toBe(
      "curl -fsSL http://localhost:3000/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url http://localhost:3000 && \\\n" +
        "  ARCHESTRA_SETUP_CODE=s3tup_C0de \\\n" +
        "    ~/.archestra/bin/archestra login --url http://localhost:3000",
    );
    expect(command).not.toContain("--setup-code");
    const windows = loginCommand(
      "https://archestra.example.com/v1",
      true,
      "s3tup_C0de",
    );
    expect(windows).toBe(
      `$env:ARCHESTRA_URL = 'https://archestra.example.com'; \`\n` +
        "  irm https://archestra.example.com/api/archestra-cli/install.ps1 | iex; `\n" +
        "  $env:ARCHESTRA_SETUP_CODE = 's3tup_C0de'; `\n" +
        '  & "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" `\n' +
        "    login --url https://archestra.example.com; `\n" +
        "  Remove-Item Env:ARCHESTRA_SETUP_CODE",
    );
    expect(windows).not.toContain("--setup-code");
  });
});

describe("bridgeCommand", () => {
  it("installs, then starts the MCP bridge with the installed program", () => {
    expect(bridgeCommand("https://archestra.example.com/v1", false)).toBe(
      "curl -fsSL https://archestra.example.com/api/archestra-cli/install.sh \\\n" +
        "  | sh -s -- --url https://archestra.example.com && \\\n" +
        "  ~/.archestra/bin/archestra bridge start --url https://archestra.example.com",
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

  it("passes the setup code of the dialog to the program in its environment", () => {
    const command = bridgeCommand(
      "https://archestra.example.com/v1",
      false,
      "AbCdEfGhIjKlMnOpQrStUv",
    );
    expect(command).toContain(
      "  ARCHESTRA_SETUP_CODE=AbCdEfGhIjKlMnOpQrStUv \\\n" +
        "    ~/.archestra/bin/archestra bridge start --url https://archestra.example.com",
    );
    expect(command).not.toContain("--setup-code");
    const windows = bridgeCommand(
      "https://archestra.example.com/v1",
      true,
      "AbCdEfGhIjKlMnOpQrStUv",
    );
    expect(windows).toContain(
      "  $env:ARCHESTRA_SETUP_CODE = 'AbCdEfGhIjKlMnOpQrStUv'; `\n",
    );
    expect(windows).toMatch(/Remove-Item Env:ARCHESTRA_SETUP_CODE$/);
    expect(windows).not.toContain("--setup-code");
  });
});

describe("UNINSTALL_COMMAND", () => {
  it("uses the bare program name, which the install puts on the PATH", () => {
    expect(UNINSTALL_COMMAND).toBe("archestra uninstall");
  });
});
