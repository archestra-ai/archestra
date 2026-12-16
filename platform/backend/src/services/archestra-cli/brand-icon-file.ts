import sharp, { type Sharp } from "sharp";

/**
 * The brand icon of a deployment as an `.ico` file, for the tray icon of the
 * `archestra` program. It has the same images as the program's own icon
 * (`archestra-cli/assets/archestra.ico`), so the program reads both with the
 * same code: the sizes of {@link BITMAP_SIZES} as 32-bit bitmaps, which the
 * program draws its badge on, and the sizes of {@link PNG_SIZES} as PNG. The
 * file is never larger than the program takes ({@link MAX_FILE_BYTES}).
 */

/**
 * The `.ico` file of a picture (PNG or SVG): each image is square, with the
 * whole picture inside it and clear margins where its shape is not square.
 * Throws when the picture cannot be read.
 */
export async function renderBrandIconFile(picture: Buffer): Promise<Buffer> {
  const drawn = await vectorSize(picture);
  const images: IconImage[] = [];
  for (const size of BITMAP_SIZES) {
    const { data, info } = await fitted({ picture, size, drawn })
      .raw()
      .toBuffer({ resolveWithObject: true });
    if (info.width !== size || info.height !== size || info.channels !== 4) {
      throw new Error(`The image of ${size} pixels is not RGBA.`);
    }
    images.push({ size, data: bitmap(data, size) });
  }
  for (const size of PNG_SIZES) {
    images.push({
      size,
      data: await fitted({ picture, size, drawn }).png().toBuffer(),
    });
  }
  const file = iconFile(images);
  if (file.length > MAX_FILE_BYTES) {
    throw new Error(`The icon file has ${file.length} bytes.`);
  }
  return file;
}

/**
 * The bytes of a stored picture: a data URL (`data:image/png;base64,…`), or
 * its base64 text alone.
 */
export function storedPictureBytes(stored: string): Buffer {
  return Buffer.from(stored.slice(stored.indexOf(",") + 1), "base64");
}

// === Internal helpers

/** The largest file the program takes. */
const MAX_FILE_BYTES = 1024 * 1024;

/** The images that are 32-bit bitmaps, by their side in pixels. */
const BITMAP_SIZES = [16, 20, 24, 28, 32, 36, 40, 48, 56];

/** The images that are PNG, by their side in pixels. */
const PNG_SIZES = [64, 72, 80, 96, 128, 256];

type IconImage = { size: number; data: Buffer };

/** The largest picture read, in pixels: 4096 × 4096. */
const MAX_PICTURE_PIXELS = 16_777_216;

/** The dots per inch at which an SVG has its own size in pixels. */
const SVG_DENSITY = 72;

/**
 * The size of an SVG as it is drawn at {@link SVG_DENSITY}; null for a
 * picture of pixels. An SVG is drawn again for each image at that image's
 * size, so that no image is a scaled drawing.
 */
async function vectorSize(
  picture: Buffer,
): Promise<{ width: number; height: number } | null> {
  const { format, width, height } = await sharp(picture, {
    limitInputPixels: MAX_PICTURE_PIXELS,
  }).metadata();
  return format === "svg" && width && height ? { width, height } : null;
}

/** The picture inside a clear square of `size` pixels, as 8-bit RGBA. */
function fitted(params: {
  picture: Buffer;
  size: number;
  drawn: { width: number; height: number } | null;
}): Sharp {
  const { picture, size, drawn } = params;
  const density = drawn
    ? Math.min(
        Math.max((SVG_DENSITY * size) / Math.max(drawn.width, drawn.height), 1),
        100_000,
      )
    : undefined;
  return sharp(picture, { limitInputPixels: MAX_PICTURE_PIXELS, density })
    .resize(size, size, {
      fit: "contain",
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    })
    .ensureAlpha()
    .toColourspace("srgb");
}

/** The length of the header of a bitmap in an `.ico` file. */
const BITMAP_HEADER = 40;

/**
 * An image of an `.ico` file that is no PNG, from RGBA pixels with the top
 * row first: the header, the pixels as BGRA from the bottom row up, then
 * the mask of the clear pixels, for a reader that does not know the alpha.
 */
function bitmap(rgba: Buffer, size: number): Buffer {
  const pixels = size * size * 4;
  const maskRow = Math.ceil(size / 32) * 4;
  const out = Buffer.alloc(BITMAP_HEADER + pixels + maskRow * size);
  out.writeUInt32LE(BITMAP_HEADER, 0);
  out.writeInt32LE(size, 4);
  // The height counts the mask too.
  out.writeInt32LE(size * 2, 8);
  out.writeUInt16LE(1, 12);
  out.writeUInt16LE(32, 14);
  for (let y = 0; y < size; y++) {
    const row = BITMAP_HEADER + (size - 1 - y) * size * 4;
    const mask = BITMAP_HEADER + pixels + (size - 1 - y) * maskRow;
    for (let x = 0; x < size; x++) {
      const from = (y * size + x) * 4;
      const to = row + x * 4;
      out[to] = rgba[from + 2];
      out[to + 1] = rgba[from + 1];
      out[to + 2] = rgba[from];
      out[to + 3] = rgba[from + 3];
      if (rgba[from + 3] === 0) out[mask + (x >> 3)] |= 0x80 >> (x & 7);
    }
  }
  return out;
}

/** The `.ico` file of the images: its directory, then each image. */
function iconFile(images: IconImage[]): Buffer {
  const ENTRY = 16;
  const directory = Buffer.alloc(6 + ENTRY * images.length);
  directory.writeUInt16LE(1, 2);
  directory.writeUInt16LE(images.length, 4);
  let offset = directory.length;
  images.forEach(({ size, data }, index) => {
    const entry = 6 + ENTRY * index;
    // A side of 256 pixels is written as 0.
    directory[entry] = size & 0xff;
    directory[entry + 1] = size & 0xff;
    directory.writeUInt16LE(1, entry + 4);
    directory.writeUInt16LE(32, entry + 6);
    directory.writeUInt32LE(data.length, entry + 8);
    directory.writeUInt32LE(offset, entry + 12);
    offset += data.length;
  });
  return Buffer.concat([directory, ...images.map((image) => image.data)]);
}
