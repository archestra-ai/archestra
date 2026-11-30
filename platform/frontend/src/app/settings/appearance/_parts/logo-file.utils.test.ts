import { afterEach, describe, expect, it, vi } from "vitest";
import { readLogoFile } from "./logo-file.utils";

const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const SVG = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1 1"/>';

const file = (parts: BlobPart[], name: string, type: string) =>
  new File(parts, name, { type });

describe("readLogoFile", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("refuses a PNG whose pixels the browser cannot decode", async () => {
    vi.stubGlobal(
      "Image",
      class {
        decode = vi.fn().mockRejectedValue(new Error("Invalid image"));
      },
    );
    await expect(
      readLogoFile(file([PNG_SIGNATURE], "logo.png", "image/png"), {
        allowSvg: true,
      }),
    ).resolves.toEqual({ problem: "This file is not a valid PNG image." });
  });

  it("returns a PNG as the data URI the settings store", async () => {
    vi.stubGlobal(
      "Image",
      class {
        decode = vi.fn().mockResolvedValue(undefined);
      },
    );
    const base64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNwTe/8DwAEXwI1fV85JQAAAABJRU5ErkJggg==";
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
    await expect(
      readLogoFile(file([bytes], "logo.png", "image/png"), {
        allowSvg: true,
      }),
    ).resolves.toEqual({ dataUri: `data:image/png;base64,${base64}` });
  });

  it("returns an SVG document as a data URI", async () => {
    await expect(
      readLogoFile(file([SVG], "logo.svg", "image/svg+xml"), {
        allowSvg: true,
      }),
    ).resolves.toEqual({
      dataUri: `data:image/svg+xml;base64,${btoa(SVG)}`,
    });
  });

  it.each([
    [
      "a text file named .png",
      "just text",
      "image/png",
      "This file is not a valid PNG image.",
    ],
    [
      "an empty file named .png",
      "",
      "image/png",
      "This file is not a valid PNG image.",
    ],
    [
      "text named .svg",
      "just text",
      "image/svg+xml",
      "This file is not a valid SVG image.",
    ],
    [
      "another document named .svg",
      "<html><body/></html>",
      "image/svg+xml",
      "This file is not a valid SVG image.",
    ],
    ["a JPG", "x", "image/jpeg", "Upload a PNG or SVG file."],
  ])("refuses %s by its content or type", async (_, content, type, problem) => {
    await expect(
      readLogoFile(file([content], "logo", type), { allowSvg: true }),
    ).resolves.toEqual({ problem });
  });

  it("takes only PNG where SVG is not allowed (the favicon)", async () => {
    await expect(
      readLogoFile(file([SVG], "icon.svg", "image/svg+xml"), {
        allowSvg: false,
      }),
    ).resolves.toEqual({ problem: "Upload a PNG file." });
  });

  it("refuses a file over 2 MB, however valid", async () => {
    const big = new Uint8Array(2 * 1024 * 1024 + 1);
    big.set(PNG_SIGNATURE);
    await expect(
      readLogoFile(file([big], "big.png", "image/png"), { allowSvg: true }),
    ).resolves.toEqual({ problem: "File size must be less than 2 MB." });
  });

  it("encodes a file larger than one chunk without losing bytes", async () => {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg"><desc>${"a".repeat(100_000)}</desc></svg>`;
    const result = await readLogoFile(
      file([svg], "logo.svg", "image/svg+xml"),
      { allowSvg: true },
    );
    if (!("dataUri" in result)) throw new Error("expected a data URI");
    expect(atob(result.dataUri.split(",")[1])).toBe(svg);
  });
});
