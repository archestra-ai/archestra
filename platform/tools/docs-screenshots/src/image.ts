import fs from "node:fs";
import path from "node:path";
import sharp from "sharp";
import { DOCS_ASSETS_DIR } from "./env";

export type Theme = "light" | "dark";

/** `x.webp` is the light capture (what markdown embeds); `x.dark.webp` is its twin. */
export function assetPath(asset: string, theme: Theme): string {
  return path.join(
    DOCS_ASSETS_DIR,
    `${asset}${theme === "dark" ? ".dark" : ""}.webp`,
  );
}

/** A rounded card within its capture, in pixels of the capture. */
export type Card = {
  x: number;
  y: number;
  width: number;
  height: number;
  radius: number;
};

/**
 * Cuts a capture down to its rounded card. The docs site draws a rectangular
 * shadow under every image, moved down, so a rounded bottom corner would show a
 * light notch above it. The corners are transparent and continue that shadow.
 */
export async function cutOutCard(png: Buffer, card: Card): Promise<Buffer> {
  const { data, info } = await sharp(png)
    .ensureAlpha()
    .extract({
      left: Math.round(card.x),
      top: Math.round(card.y),
      width: Math.round(card.width),
      height: Math.round(card.height),
    })
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const scale = width / DOCS_IMAGE_WIDTH;
  const corner = Math.ceil(card.radius) + 1;

  for (let y = 0; y < height; y++) {
    if (y === corner && height > 2 * corner) y = height - corner;
    for (let x = 0; x < width; x++) {
      if (x === corner && width > 2 * corner) x = width - corner;
      const outside = Math.hypot(
        Math.max(card.radius - (x + 0.5), x + 0.5 - (width - card.radius), 0),
        Math.max(card.radius - (y + 0.5), y + 0.5 - (height - card.radius), 0),
      );
      const covered = clamp(card.radius - outside + 0.5);
      if (covered === 1) continue;
      const shadow = shadowAt((x + 0.5) / scale, (y + 0.5) / scale, {
        width: width / scale,
        height: height / scale,
      });
      const alpha = covered + (1 - covered) * shadow;
      const i = (y * width + x) * 4;
      for (let channel = 0; channel < 3; channel++) {
        data[i + channel] = (data[i + channel] * covered) / (alpha || 1);
      }
      data[i + 3] = alpha * 255;
    }
  }
  return sharp(data, { raw: info }).png().toBuffer();
}

/**
 * Writes the capture as WebP unless it is visually identical to the file already
 * there. Re-encoding alone changes bytes, so without this every run would rewrite
 * every image and CI would commit noise.
 */
export async function writeIfChanged(params: {
  png: Buffer;
  file: string;
}): Promise<"created" | "updated" | "unchanged"> {
  const webp = await sharp(params.png)
    .webp({ quality: WEBP_QUALITY, effort: 6 })
    .toBuffer();

  if (!fs.existsSync(params.file)) {
    fs.mkdirSync(path.dirname(params.file), { recursive: true });
    fs.writeFileSync(params.file, webp);
    return "created";
  }

  if (await looksTheSame(webp, fs.readFileSync(params.file))) {
    return "unchanged";
  }
  fs.writeFileSync(params.file, webp);
  return "updated";
}

// =============================================================================
// Internal helpers
// =============================================================================

const WEBP_QUALITY = 85;
/** The width at which the docs site shows an image in the text column. */
const DOCS_IMAGE_WIDTH = 640;
/** The docs site's image shadow: Tailwind's `shadow-md`, in CSS pixels. */
const DOCS_IMAGE_SHADOW = [
  { down: 4, blur: 6, inset: 1, opacity: 0.1 },
  { down: 2, blur: 4, inset: 2, opacity: 0.1 },
];
/** Per-channel difference below which a pixel counts as unchanged (lossy noise). */
const CHANNEL_TOLERANCE = 24;
/** Share of pixels allowed to differ before the image counts as changed. */
const CHANGED_PIXEL_RATIO = 0.0005;

async function looksTheSame(next: Buffer, previous: Buffer): Promise<boolean> {
  const [a, b] = await Promise.all([
    sharp(next).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(previous).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) {
    return false;
  }
  let changed = 0;
  for (let i = 0; i < a.data.length; i += 4) {
    if (
      Math.abs(a.data[i] - b.data[i]) > CHANNEL_TOLERANCE ||
      Math.abs(a.data[i + 1] - b.data[i + 1]) > CHANNEL_TOLERANCE ||
      Math.abs(a.data[i + 2] - b.data[i + 2]) > CHANNEL_TOLERANCE
    ) {
      changed++;
    }
  }
  return changed / (a.info.width * a.info.height) <= CHANGED_PIXEL_RATIO;
}

/** The opacity of the docs site's shadow at a point inside the image's box. */
function shadowAt(
  x: number,
  y: number,
  box: { width: number; height: number },
): number {
  let light = 1;
  for (const { down, blur, inset, opacity } of DOCS_IMAGE_SHADOW) {
    const within = (at: number, from: number, to: number) =>
      normalCdf((at - from) / (blur / 2)) - normalCdf((at - to) / (blur / 2));
    light *=
      1 -
      opacity *
        within(x, inset, box.width - inset) *
        within(y, inset + down, box.height - inset + down);
  }
  return 1 - light;
}

/** The normal distribution, which a CSS blur follows (logistic approximation). */
function normalCdf(z: number): number {
  return 1 / (1 + Math.exp(-0.07056 * z ** 3 - 1.5976 * z));
}

function clamp(value: number): number {
  return Math.min(1, Math.max(0, value));
}
