import { brotliDecompressSync, gunzipSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { compressText, preferredEncoding } from "./compress";

const TEXT = "The quick brown fox jumps over the lazy dog. ".repeat(200);

describe("preferredEncoding", () => {
  it.each([
    ["br, gzip", "br"],
    ["gzip, deflate, br, zstd", "br"],
    ["gzip, deflate", "gzip"],
    ["GZIP", "gzip"],
    ["br;q=0, gzip", "gzip"],
    ["br;q=0.5, gzip;q=1.0", "br"],
    ["*", "br"],
    ["*;q=0", null],
    ["br;q=0, *", "gzip"],
    ["identity", null],
    ["deflate", null],
    ["", null],
    [undefined, null],
  ])("answers %j with %j", (header, encoding) => {
    expect(preferredEncoding(header)).toBe(encoding);
  });

  it("reads a header sent more than once", () => {
    expect(preferredEncoding(["deflate", "gzip"])).toBe("gzip");
  });
});

describe("compressText", () => {
  it("compresses with Brotli, and the text comes back whole", async () => {
    const { body, encoding } = await compressText(TEXT, "br, gzip");

    expect(encoding).toBe("br");
    expect(body.length).toBeLessThan(TEXT.length / 10);
    expect(brotliDecompressSync(body as Buffer).toString()).toBe(TEXT);
  });

  it("falls back to gzip", async () => {
    const { body, encoding } = await compressText(TEXT, "gzip");

    expect(encoding).toBe("gzip");
    expect(gunzipSync(body as Buffer).toString()).toBe(TEXT);
  });

  it("leaves the text alone when nothing is accepted or it is small", async () => {
    expect(await compressText(TEXT, undefined)).toEqual({
      body: TEXT,
      encoding: null,
    });
    expect(await compressText("small", "br")).toEqual({
      body: "small",
      encoding: null,
    });
  });

  it("keeps characters outside ASCII", async () => {
    const text = "Zażółć gęślą jaźń — 日本語 🙂 ".repeat(100);

    const { body } = await compressText(text, "br");

    expect(brotliDecompressSync(body as Buffer).toString()).toBe(text);
  });
});
