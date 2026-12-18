import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { describe, expect, test } from "vitest";
import { renderBrandIconFile, storedPictureBytes } from "./brand-icon-file";

/**
 * The brand icon of a deployment, checked in where the `archestra` program's
 * tests read it: the program reads the file a deployment serves with the code
 * that reads its own icon, and its tests need one such file. Rewrite the file
 * with `UPDATE_PLAN_FIXTURES=1` after a deliberate change of how it is made.
 */
const DESKTOP_DIR = path.resolve(__dirname, "../../../../desktop");
const FIXTURE = path.join(DESKTOP_DIR, "tests/fixtures/brand-icon.ico");
/** The program's own icon: a brand icon has the same images. */
const OWN_ICON = path.join(DESKTOP_DIR, "assets/archestra.ico");
const UPDATE = process.env.UPDATE_PLAN_FIXTURES === "1";

/**
 * The picture of the fixture: 24 × 16 pixels, the upper half blue and the
 * lower half amber. Wider than high, so every image has clear margins above
 * and below it.
 */
const PICTURE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABgAAAAQCAYAAAAMJL+VAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAJUlEQVQ4y2PQz3/7n5aYYdSCUQuGgAVfl6r8pyUetWDUgiFgAQAze/VuBUX0SwAAAABJRU5ErkJggg==";
const BLUE = [0x2f, 0x6f, 0xed, 0xff];
const AMBER = [0xf5, 0xa5, 0x24, 0xff];

test("brand-icon.ico is the icon file a deployment makes from the picture", async () => {
  const made = await renderBrandIconFile(storedPictureBytes(PICTURE));
  if (UPDATE) {
    writeFileSync(FIXTURE, made);
    return;
  }
  expect(
    existsSync(FIXTURE),
    `${FIXTURE} is missing: run this test with UPDATE_PLAN_FIXTURES=1`,
  ).toBe(true);
  const kept = imagesOf(readFileSync(FIXTURE));
  const fresh = imagesOf(made);
  const hint =
    "The brand icon changed: run this test with UPDATE_PLAN_FIXTURES=1";
  expect(kept.map(encodingOf), hint).toEqual(fresh.map(encodingOf));
  // The pixels, not the bytes: another build of the image library may round
  // a pixel the other way.
  for (const [index, image] of kept.entries()) {
    expect(
      furthestApart(await pixelsOf(image), await pixelsOf(fresh[index])),
      `${hint} (the image of ${image.size} pixels)`,
    ).toBeLessThanOrEqual(3);
  }
});

describe("renderBrandIconFile", () => {
  test("has the images of the program's own icon, in the same sizes and encodings", async () => {
    const own = imagesOf(readFileSync(OWN_ICON)).map(encodingOf);
    const grey = await sharp({
      create: { width: 8, height: 8, channels: 3, background: "#808080" },
    })
      .greyscale()
      .png()
      .toBuffer();
    const pictures = {
      "a PNG": storedPictureBytes(PICTURE),
      "a grey PNG with no alpha": grey,
      "an SVG": Buffer.from(HALVES_SVG),
    };
    for (const [name, picture] of Object.entries(pictures)) {
      const made = await renderBrandIconFile(picture);
      expect(imagesOf(made).map(encodingOf), name).toEqual(own);
    }
  });

  test("fits the whole picture inside each image, with clear margins and never stretched", async () => {
    const made = await renderBrandIconFile(storedPictureBytes(PICTURE));

    for (const image of imagesOf(made)) {
      const { size } = image;
      const pixels = await pixelsOf(image);
      const at = (x: number, y: number) => [
        ...pixels.subarray((y * size + x) * 4, (y * size + x) * 4 + 4),
      ];
      const middle = Math.floor(size / 2);
      // The picture is as wide as the image and two thirds as high: its
      // upper half is above the middle, and a sixth of the image is clear
      // above it and below it.
      expectColour(at(middle, Math.floor(size * 0.35)), BLUE, size);
      expectColour(at(middle, Math.floor(size * 0.65)), AMBER, size);
      expectColour(at(0, Math.floor(size * 0.35)), BLUE, size);
      expectColour(at(size - 1, Math.floor(size * 0.65)), AMBER, size);
      expect(at(middle, 0)[3], `${size}`).toBe(0);
      expect(at(middle, size - 1)[3], `${size}`).toBe(0);
      if (image.png) continue;
      // The mask of a bitmap names its clear pixels: the top row is the
      // last row of the mask.
      const maskRow = Math.ceil(size / 32) * 4;
      const mask = image.bytes.subarray(40 + size * size * 4);
      const top = mask.subarray((size - 1) * maskRow, size * maskRow);
      expect(top[0], `${size}`).toBe(0xff);
      const through = mask.subarray(middle * maskRow, (middle + 1) * maskRow);
      expect(
        [...through].every((byte) => byte === 0),
        `${size}`,
      ).toBe(true);
    }
  });

  test("draws an SVG at the size of each image", async () => {
    const made = await renderBrandIconFile(Buffer.from(HALVES_SVG));

    // The SVG is 2 pixels wide by itself. Scaled up from those, the edge
    // between its halves would be a blur many pixels wide.
    for (const image of imagesOf(made)) {
      const { size } = image;
      const pixels = await pixelsOf(image);
      const row = Math.floor(size / 2) * size;
      const left = (row + size / 2 - 2) * 4;
      const right = (row + size / 2 + 1) * 4;
      expectColour([...pixels.subarray(left, left + 4)], BLACK, size);
      expectColour([...pixels.subarray(right, right + 4)], WHITE, size);
    }
  });

  test("the file of a picture of noise is still within the size the program takes", async () => {
    const side = 512;
    const noise = Buffer.alloc(side * side * 4);
    let seed = 1;
    for (let index = 0; index < noise.length; index++) {
      seed = (seed * 1_103_515_245 + 12_345) & 0x7fff_ffff;
      noise[index] = seed >>> 16;
    }
    const picture = await sharp(noise, {
      raw: { width: side, height: side, channels: 4 },
    })
      .png()
      .toBuffer();

    const made = await renderBrandIconFile(picture);

    // 1 MB, as the program refuses a larger one.
    expect(made.length).toBeLessThanOrEqual(1024 * 1024);
  });

  test("refuses what is no picture", async () => {
    await expect(
      renderBrandIconFile(Buffer.from("not a picture")),
    ).rejects.toThrow();
    await expect(renderBrandIconFile(Buffer.alloc(0))).rejects.toThrow();
  });
});

test("a stored picture is a data URL, or its base64 text alone", () => {
  const text = PICTURE.slice(PICTURE.indexOf(",") + 1);

  expect(storedPictureBytes(PICTURE)).toEqual(Buffer.from(text, "base64"));
  expect(storedPictureBytes(text)).toEqual(Buffer.from(text, "base64"));
});

// === Internal helpers

/** Black at the left, white at the right, 2 × 2 pixels by itself. */
const HALVES_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" width="2" height="2" viewBox="0 0 2 2"><rect width="1" height="2" fill="#000"/><rect x="1" width="1" height="2" fill="#fff"/></svg>';
const BLACK = [0, 0, 0, 0xff];
const WHITE = [0xff, 0xff, 0xff, 0xff];

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47]);

type IconImage = {
  size: number;
  png: boolean;
  /** The entry of the directory after its width: height, colours, planes, bits. */
  entry: Buffer;
  bytes: Buffer;
};

/** The images of an `.ico` file, as the program's `pick_image` finds them. */
function imagesOf(ico: Buffer): IconImage[] {
  expect([ico.readUInt16LE(0), ico.readUInt16LE(2)]).toEqual([0, 1]);
  return Array.from({ length: ico.readUInt16LE(4) }, (_, index) => {
    const entry = 6 + 16 * index;
    const length = ico.readUInt32LE(entry + 8);
    const offset = ico.readUInt32LE(entry + 12);
    const bytes = ico.subarray(offset, offset + length);
    expect(bytes.length).toBe(length);
    return {
      // 0 is 256 pixels.
      size: ico[entry] || 256,
      png: bytes.subarray(0, 4).equals(PNG_SIGNATURE),
      entry: ico.subarray(entry + 1, entry + 8),
      bytes,
    };
  });
}

/**
 * How an image is written, without its pixels: its entry of the directory,
 * then the header of a bitmap with the length of the image, or the header of
 * a PNG (its size, 8 bits a channel, RGBA, not interlaced).
 */
function encodingOf(image: IconImage): string {
  const header = image.png
    ? image.bytes.subarray(12, 29)
    : image.bytes.subarray(0, 40);
  return [
    image.size,
    image.png ? "png" : `bitmap of ${image.bytes.length} bytes`,
    image.entry.toString("hex"),
    header.toString("hex"),
  ].join(" ");
}

/** The pixels of an image as RGBA, the top row first. */
async function pixelsOf(image: IconImage): Promise<Buffer> {
  const { size, bytes } = image;
  if (image.png) {
    const { data, info } = await sharp(bytes)
      .raw()
      .toBuffer({ resolveWithObject: true });
    expect([info.width, info.height, info.channels]).toEqual([size, size, 4]);
    return data;
  }
  const rgba = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const from = 40 + ((size - 1 - y) * size + x) * 4;
      rgba.set(
        [bytes[from + 2], bytes[from + 1], bytes[from], bytes[from + 3]],
        (y * size + x) * 4,
      );
    }
  }
  return rgba;
}

/**
 * The largest difference of a channel between two images, each colour
 * weighed by its alpha: the colour of a nearly clear pixel says little.
 */
function furthestApart(one: Buffer, other: Buffer): number {
  expect(one.length).toBe(other.length);
  let furthest = 0;
  for (let at = 0; at < one.length; at += 4) {
    for (let channel = 0; channel < 3; channel++) {
      furthest = Math.max(
        furthest,
        Math.abs(
          (one[at + channel] * one[at + 3]) / 255 -
            (other[at + channel] * other[at + 3]) / 255,
        ),
      );
    }
    furthest = Math.max(furthest, Math.abs(one[at + 3] - other[at + 3]));
  }
  return furthest;
}

/** The pixel has the colour, give or take what scaling adds near an edge. */
function expectColour(pixel: number[], colour: number[], size: number) {
  for (const [channel, value] of colour.entries()) {
    expect(
      Math.abs(pixel[channel] - value),
      `${pixel} is not ${colour} in the image of ${size} pixels`,
    ).toBeLessThanOrEqual(8);
  }
}
