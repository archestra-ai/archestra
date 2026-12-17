import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import config from "@/config";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

describe("GET /api/archestra-cli/:target/app", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);
  let downloadDir: string;

  beforeEach(async () => {
    downloadDir = await mkdtemp(path.join(tmpdir(), "archestra-cli-"));
    await writeFile(
      path.join(downloadDir, "Archestra-darwin-arm64.dmg"),
      "app for Apple silicon",
    );
    await writeFile(
      path.join(downloadDir, "archestra-darwin-x86_64"),
      "program for Intel Macs",
    );
    config.archestraCli.downloadDir = downloadDir;
  });
  afterEach(async () => {
    await rm(downloadDir, { recursive: true, force: true });
  });

  test("serves the macOS app as a disk image that the browser saves as Archestra.dmg", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/darwin-arm64/app",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toBe(
      "application/x-apple-diskimage",
    );
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="Archestra.dmg"',
    );
    expect(response.headers["content-length"]).toBe(
      String("app for Apple silicon".length),
    );
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    expect(response.body).toBe("app for Apple silicon");
  });

  test("a download that names a connect run, or the system as uname prints it, gets the same file", async () => {
    for (const url of [
      "/api/archestra-cli/darwin-arm64/app?run=0123456789abcdef0123456789abcdef",
      "/api/archestra-cli/darwin-arm64/app?run=not-a-run",
      "/api/archestra-cli/Darwin-aarch64/app",
    ]) {
      const response = await ctx.app.inject({ url });
      expect(response.statusCode, url).toBe(200);
      expect(response.body).toBe("app for Apple silicon");
    }
  });

  test("answers 404 for a Mac with no app, another system, and a folder in the place of the file", async () => {
    // The release has the program for Intel Macs, but no app for them.
    const noApp = await ctx.app.inject({
      url: "/api/archestra-cli/darwin-x86_64/app",
    });
    // An app file of another system is never served, even when present.
    await writeFile(
      path.join(downloadDir, "Archestra-linux-x86_64.dmg"),
      "not an app",
    );
    const linux = await ctx.app.inject({
      url: "/api/archestra-cli/linux-x86_64/app",
    });
    const windows = await ctx.app.inject({
      url: "/api/archestra-cli/windows-AMD64/app",
    });
    await mkdir(path.join(downloadDir, "Archestra-darwin-x86_64.dmg"));
    const folder = await ctx.app.inject({
      url: "/api/archestra-cli/darwin-x86_64/app",
    });
    const unknown = await ctx.app.inject({
      url: "/api/archestra-cli/..%2F..%2Fetc/app",
    });

    expect(noApp.statusCode).toBe(404);
    expect(noApp.json().error.message).toContain("the archestra app");
    expect(linux.statusCode).toBe(404);
    expect(windows.statusCode).toBe(404);
    expect(folder.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(400);
  });

  test("the program's own download is unchanged beside the app", async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/darwin-x86_64",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["content-disposition"]).toBe(
      'attachment; filename="archestra"',
    );
    expect(response.body).toBe("program for Intel Macs");
  });
});
