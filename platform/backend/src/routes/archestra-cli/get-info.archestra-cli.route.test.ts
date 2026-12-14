import config from "@/config";
import { describe, expect, test } from "@/test";
import { useServedProgramDir } from "@/test/desktop-mcp";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

describe("GET /api/archestra-cli/:target/info", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);
  const served = useServedProgramDir();

  test("describes the program for the asked system, with no sign-in", async () => {
    const sha256 = await served.writeProgram({
      file: "archestra-darwin-arm64",
      content: "program for Apple silicon",
    });
    await served.writeManifest(JSON.stringify({ version: "0.2.0" }));

    const response = await ctx.app.inject({
      // As `uname` prints it: the same file.
      url: "/api/archestra-cli/Darwin-arm64/info",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      version: "0.2.0",
      sha256,
      auto_update: true,
    });
  });

  test("says that auto-update is off when the deployment turned it off", async () => {
    config.mcpBridge.autoUpdateEnabled = false;
    await served.writeProgram({
      file: "archestra-linux-arm64",
      content: "program for Linux arm64",
    });

    const response = await ctx.app.inject({
      url: "/api/archestra-cli/linux-arm64/info",
    });

    expect(response.json()).toMatchObject({
      version: null,
      auto_update: false,
    });
  });

  test("answers 404 for a system with no program and 400 for an unknown one", async () => {
    const noProgram = await ctx.app.inject({
      url: "/api/archestra-cli/darwin-x86_64/info",
    });
    const unknownSystem = await ctx.app.inject({
      url: "/api/archestra-cli/windows-x86/info",
    });

    expect(noProgram.statusCode).toBe(404);
    expect(unknownSystem.statusCode).toBe(400);
  });
});
