import { createHash } from "node:crypto";
import sharp from "sharp";
import { authPlugin } from "@/auth/fastify-plugin";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationModel from "@/models/organization";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import archestraCliRoutes from "./archestra-cli.routes";

// The routes are rate limited per IP.
setupTestCacheManager();

describe("GET /api/archestra-cli/icon", () => {
  const ctx = useRouteTestApp(archestraCliRoutes);

  const icon = (query = "") =>
    ctx.app.inject({ url: `/api/archestra-cli/icon${query}` });
  /** What the manifest says about the icon. */
  const manifestIcon = async () => {
    const response = await ctx.app.inject({
      url: "/api/archestra-cli/connect-manifest?platform=windows",
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().icon;
  };

  test("a deployment with no icon logo and no favicon has none", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: null,
      iconLogoDark: await picture("#ffffff"),
      favicon: null,
    });

    const response = await icon();

    expect(response.statusCode, response.body).toBe(404);
    expect((await icon("?theme=dark")).statusCode).toBe(404);
    expect(await manifestIcon()).toBeNull();
  });

  test("is the icon logo as an .ico file, whose hash the manifest names", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: await picture("#2f6fed"),
      iconLogoDark: null,
      favicon: await picture("#f5a524"),
    });

    const response = await icon();

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["content-type"]).toBe("image/x-icon");
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
    const file = response.rawPayload;
    expect(response.headers["content-length"]).toBe(String(file.length));
    expect(file.length).toBeLessThanOrEqual(1024 * 1024);
    // The icon logo, not the favicon.
    expect(await colourOf(file)).toEqual([0x2f, 0x6f, 0xed, 0xff]);
    expect(await manifestIcon()).toEqual({
      sha256: sha256(file),
      darkSha256: null,
    });
    // With no icon logo for dark mode, a dark surface gets the same file.
    const dark = await icon("?theme=dark");
    expect(dark.statusCode, dark.body).toBe(200);
    expect(dark.rawPayload.equals(file)).toBe(true);
    expect((await icon("?theme=light")).rawPayload.equals(file)).toBe(true);
  });

  test("is the favicon for a deployment with no icon logo", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: null,
      favicon: await picture("#f5a524"),
    });

    const response = await icon();

    expect(response.statusCode, response.body).toBe(200);
    expect(await colourOf(response.rawPayload)).toEqual([
      0xf5, 0xa5, 0x24, 0xff,
    ]);
    expect(await manifestIcon()).toEqual({
      sha256: sha256(response.rawPayload),
      darkSha256: null,
    });
  });

  test("theme=dark is the icon logo for dark mode", async () => {
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: await picture("#2f6fed"),
      iconLogoDark: await picture("#ffffff"),
    });

    const light = await icon();
    const dark = await icon("?theme=dark");

    expect(dark.statusCode, dark.body).toBe(200);
    expect(dark.headers["content-type"]).toBe("image/x-icon");
    expect(await colourOf(light.rawPayload)).toEqual([0x2f, 0x6f, 0xed, 0xff]);
    expect(await colourOf(dark.rawPayload)).toEqual([0xff, 0xff, 0xff, 0xff]);
    expect(await manifestIcon()).toEqual({
      sha256: sha256(light.rawPayload),
      darkSha256: sha256(dark.rawPayload),
    });
  });

  test("an SVG icon logo is an .ico file too", async () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" width="28" height="28"><rect width="28" height="28" fill="#2f6fed"/></svg>';
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
    });

    const response = await icon();

    expect(response.statusCode, response.body).toBe(200);
    expect(await colourOf(response.rawPayload)).toEqual([
      0x2f, 0x6f, 0xed, 0xff,
    ]);
  });

  test("a picture that cannot be read counts as none", async () => {
    const unreadable = `data:image/png;base64,${Buffer.from("not a picture").toString("base64")}`;
    await OrganizationModel.patch(ctx.organizationId, {
      iconLogo: unreadable,
      iconLogoDark: unreadable,
      favicon: await picture("#f5a524"),
    });

    // The favicon stands in for the icon logo, and nothing for the dark one.
    const response = await icon();
    expect(response.statusCode, response.body).toBe(200);
    expect(await colourOf(response.rawPayload)).toEqual([
      0xf5, 0xa5, 0x24, 0xff,
    ]);
    expect(await manifestIcon()).toEqual({
      sha256: sha256(response.rawPayload),
      darkSha256: null,
    });
    expect(
      (await icon("?theme=dark")).rawPayload.equals(response.rawPayload),
    ).toBe(true);

    await OrganizationModel.patch(ctx.organizationId, { favicon: null });
    expect((await icon()).statusCode).toBe(404);
    expect(await manifestIcon()).toBeNull();
  });

  test("another theme is refused", async () => {
    expect((await icon("?theme=sepia")).statusCode).toBe(400);
  });
});

describe("GET /api/archestra-cli/icon without a session", () => {
  test("is answered to a program that is not signed in", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      iconLogo: await picture("#2f6fed"),
    });
    const app = createFastifyInstance();
    await app.register(authPlugin);
    await app.register(archestraCliRoutes);
    try {
      const response = await app.inject({ url: "/api/archestra-cli/icon" });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["content-type"]).toBe("image/x-icon");
    } finally {
      await app.close();
    }
  });
});

// === Internal helpers

/** A stored picture: a square of one colour, as a data URL. */
async function picture(colour: string): Promise<string> {
  const png = await sharp({
    create: { width: 28, height: 28, channels: 4, background: colour },
  })
    .png()
    .toBuffer();
  return `data:image/png;base64,${png.toString("base64")}`;
}

function sha256(file: Buffer): string {
  return createHash("sha256").update(file).digest("hex");
}

/**
 * The colour in the middle of an `.ico` file's first image, a bitmap of 16
 * pixels: the file begins with its directory, and each pixel is blue, green,
 * red and alpha.
 */
async function colourOf(file: Buffer): Promise<number[]> {
  expect([file.readUInt16LE(0), file.readUInt16LE(2)]).toEqual([0, 1]);
  expect(file[6]).toBe(16);
  const pixels = file.readUInt32LE(6 + 12) + 40;
  const [blue, green, red, alpha] = file.subarray(
    pixels + (8 * 16 + 8) * 4,
    pixels + (8 * 16 + 8) * 4 + 4,
  );
  return [red, green, blue, alpha];
}
