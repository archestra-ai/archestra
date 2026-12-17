import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import config from "@/config";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerSetupDocuments } from "./index";

// The documents give an app's `archestra` commands when the deployment sets
// it up with the program (it has the plan, serves a program new enough, and
// the program accepts the address), and today's text otherwise.
describe("setup documents and the archestra program", () => {
  const configuredDir = config.archestraCli.downloadDir;
  let downloadDir: string;
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    downloadDir = await mkdtemp(path.join(tmpdir(), "setup-documents-"));
    config.archestraCli.downloadDir = downloadDir;
    app = createFastifyInstance();
    registerSetupDocuments(app);
    await app.ready();
  });
  afterEach(async () => {
    await app.close();
    config.archestraCli.downloadDir = configuredDir;
    await rm(downloadDir, { recursive: true, force: true });
  });

  /** The program version this deployment serves. */
  const serve = (version: string) =>
    writeFile(
      path.join(downloadDir, "manifest.json"),
      JSON.stringify({ version }),
    );
  const read = async (url: string, host = "127.0.0.1:3611") => {
    const response = await app.inject({ url, headers: { host } });
    expect(response.statusCode, response.body).toBe(200);
    return response.body;
  };

  test("disconnect.md has the program remove Claude Code's setup first, and keeps the steps for an earlier one", async () => {
    await serve("0.1.9");
    const today = await read("/disconnect.md?client=claude-code");
    await serve("0.2.0");
    const program = await read("/disconnect.md?client=claude-code");

    expect(today).not.toContain("archestra disconnect");
    expect(program).toContain(
      "run archestra disconnect --list --json. It changes nothing.\n  When it lists claude-code with its deployment at http://127.0.0.1:3611,",
    );
    expect(program).toContain("Run archestra disconnect claude-code");
    // The program removes an earlier version's setup too, and cannot revoke it.
    expect(program).toContain(
      'That holds for a setup of an earlier version too (its status is\n  "earlier_version").',
    );
    expect(program).toContain(
      "the program removes it from this computer and says that http://127.0.0.1:3611 still lists it.",
    );
    // The program's steps come first; every line of today's text follows,
    // in its order, for a setup the program does not list.
    expect(
      program.indexOf("### If the archestra program lists it"),
    ).toBeLessThan(program.indexOf("### If the startup check is installed"));
    expect(isSubsequence(lines(today), lines(program))).toBe(true);
  });

  test("disconnect.md has the program remove Codex's setup once the program has Codex's plan", async () => {
    await serve("0.3.0");
    const program = await read("/disconnect.md?client=codex");
    expect(program).toContain(
      "When it lists codex with its deployment at http://127.0.0.1:3611,",
    );
    expect(program).toContain("Run archestra disconnect codex");
    expect(
      program.indexOf("### If the archestra program lists it"),
    ).toBeLessThan(program.indexOf("### If the startup check is installed"));
  });

  test("disconnect.md finds the program's setup by this deployment, also when the connection goes to another host", async () => {
    await serve("0.2.0");
    const text = await read(
      "/disconnect.md?client=claude-code&base=https://gateway.example.com/v1",
    );
    expect(text).toContain(
      "When it lists claude-code with its deployment at http://127.0.0.1:3611, the program removes that",
    );
    expect(text).toContain(
      "The gateway is the server whose URL starts with https://gateway.example.com/v1/mcp/.",
    );
  });

  test.each([
    ["no program is served", null, "127.0.0.1:3611", "claude-code"],
    [
      "the address is one the program refuses",
      "0.2.0",
      "archestra.internal:3000",
      "claude-code",
    ],
    ["the app has no plan", "0.3.0", "127.0.0.1:3611", "copilot-cli"],
    [
      "the program is older than the app's plan needs",
      "0.2.0",
      "127.0.0.1:3611",
      "codex",
    ],
  ])(
    "disconnect.md keeps today's text when %s",
    async (_, version, host, client) => {
      if (version) await serve(version);
      const text = await read(`/disconnect.md?client=${client}`, host);
      expect(text).not.toContain("archestra disconnect");
      expect(text).toContain("### If the startup check is installed");
    },
  );

  test("connect.md points to the program's steps on the Connect page, and has the agent run nothing", async () => {
    await serve("0.1.9");
    const today = await read("/connect.md?client=claude-code");
    await serve("0.2.0");
    const program = await read("/connect.md?client=claude-code");
    const otherApp = await read("/connect.md?client=cursor");

    expect(today).toContain("a terminal command for apps with an installer");
    expect(today).not.toContain("archestra");
    expect(program).toContain(
      "Ask the user to open http://127.0.0.1:3611/connection?clientId=claude-code and follow the steps\nshown there for Claude Code:",
    );
    // The program and the file that names this deployment, from this
    // deployment, into one folder; then the program in that folder.
    expect(program).toContain(
      "1. Save the archestra program and archestra-context.json into the same folder.",
    );
    expect(program).toContain(
      "http://127.0.0.1:3611/api/archestra-cli/<system>-<cpu>",
    );
    expect(program).toContain(
      "http://127.0.0.1:3611/api/archestra-cli/context",
    );
    expect(program).toContain(
      "2. In a terminal, run the program in that folder with connect claude-code",
    );
    expect(program).toContain(
      "chmod +x ~/Downloads/archestra && ~/Downloads/archestra connect claude-code\n",
    );
    expect(program).toContain(
      '& "$HOME\\Downloads\\archestra.exe" connect claude-code\n',
    );
    // No command carries the address: the context file does.
    expect(program).not.toContain("--url");
    expect(program).toContain(
      "The command opens a browser tab where the user approves its request.",
    );
    expect(program).toContain(
      "Do not run the archestra program or an installer",
    );
    expect(otherApp).toContain("a terminal command for apps with an installer");
    expect(otherApp).not.toContain("archestra");
  });
});

// ===

function lines(text: string): string[] {
  return text.split("\n");
}

/** Whether every item of `part` is in `whole`, in the same order. */
function isSubsequence(part: string[], whole: string[]): boolean {
  let next = 0;
  for (const item of whole) {
    if (item === part[next]) next++;
  }
  return next === part.length;
}
