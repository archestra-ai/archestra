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

  test("disconnect.md has the program remove Antigravity's setup, and by hand only the files that the program names", async () => {
    await serve("0.5.14");
    const today = await read("/disconnect.md?client=antigravity");
    await serve("0.5.15");
    const program = await read("/disconnect.md?client=antigravity");

    expect(today).not.toContain("archestra disconnect");
    expect(program).toContain("Run archestra disconnect antigravity");
    expect(program).toContain("~/.gemini/config/mcp_config.json");
    expect(program).toContain("~/.archestra/connect/antigravity/*.json");
    expect(program).toContain(
      "~/.gemini/config/config.json: the gateway entry, only when its url starts\n  with http",
    );
    // Antigravity has no startup check.
    expect(program).not.toContain("startup check");
    expect(isSubsequence(lines(today), lines(program))).toBe(true);
  });

  test("disconnect.md gives the user the program's command for Claude Desktop, and keeps the steps by hand", async () => {
    await serve("0.5.12");
    const today = await read("/disconnect.md?client=claude-desktop");
    await serve("0.5.13");
    const program = await read("/disconnect.md?client=claude-desktop");

    expect(today).not.toContain("archestra disconnect");
    expect(program).toContain(
      "When it lists claude-desktop with its deployment at http://127.0.0.1:3611,",
    );
    // The agent runs in Claude Desktop, which the command closes: it looks
    // with the list, and the command itself is the user's to run.
    expect(program).toContain(
      "Do not run the command yourself. It closes Claude Desktop, the app you run in,",
    );
    // What an installer left beside the program's setup: the agent only
    // looks, and the user gets the steps for after the command. No second
    // run of the prompt, which the command can leave without a model.
    expect(program).toContain("Look for it now");
    expect(program).toContain("the user removes it after the command");
    expect(program).toContain(
      "hold only if that profile file is still there after the\ncommand",
    );
    // Another deployment's profile has the same id, and a third-party mode
    // with another profile applied is the person's own.
    expect(program).toContain("Leave out what names another host");
    expect(program).toContain(
      "Give the step for deploymentMode only when appliedId was the\nid of an installer's profile",
    );
    expect(program).not.toContain("once more");
    expect(program).not.toContain("Run archestra disconnect claude-desktop");
    expect(program).toContain("\n\narchestra disconnect claude-desktop\n\n");
    // Desktop has no startup check, and the program keeps the sign-in to
    // Claude unless it is told to forget it.
    expect(program).toContain(
      "revokes this computer's setup on http://127.0.0.1:3611, and opens Claude Desktop again.",
    );
    expect(program).not.toContain("startup check");
    expect(program).toContain("with --forget at its end, it removes that too.");
    // The program's steps come first; every line of today's text follows,
    // in its order, for a setup the program does not list.
    expect(
      program.indexOf("### If the archestra program lists it"),
    ).toBeLessThan(program.indexOf("### Otherwise, by hand"));
    expect(isSubsequence(lines(today), lines(program))).toBe(true);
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

  test("connect.md points to the Connect page for the app, and has the agent run nothing", async () => {
    await serve("0.4.0");
    const anyApp = await read("/connect.md");
    // An app in the link changes nothing: the app connects what it finds.
    expect(await read("/connect.md?client=cursor")).toBe(anyApp);

    expect(anyApp).toContain(
      "Ask the user to open http://127.0.0.1:3611/connection and get the app from there.",
    );
    expect(anyApp).toContain("Do not run the app or an installer");
    // No command to run, and none that carries the address.
    expect(anyApp).not.toContain("--url");
    expect(anyApp).not.toContain("curl");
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
