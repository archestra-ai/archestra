// Makes the icons of the macOS app from the mark of the web UI
// (`frontend/public/logo-icon.svg`):
//
// - `assets/archestra.icns`: the icon of `Archestra.app`, the mark on the
//   dark tile of `archestra.ico`, on the grid of a macOS app icon (a tile of
//   824 of 1024 pixels), at every size from 16 to 1024 pixels.
// - `assets/macos/menu-bar.pixmaps`: the mark alone, black with alpha, for
//   the item in the menu bar, at 18 and 36 pixels (1x and 2x of 18 points).
//   The form of `archestra-tray.pixmaps`: the size (2 bytes), the count of
//   runs (4 bytes), then the runs, a count of equal pixels (1 byte) and the
//   pixel (A, R, G, B). All numbers big-endian.
//
// A dev tool, not a part of the build: run it again when the mark changes.
//
//   node assets/macos/make-icons.mjs [the platform folder]
//
// sharp comes from the backend's `node_modules`.

import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

const crate = path.resolve(import.meta.dirname, "../..");
const platform = path.resolve(process.argv[2] ?? path.join(crate, ".."));
const frontend = path.join(platform, "frontend");
const sharp = createRequire(path.join(platform, "backend/package.json"))("sharp");

const svg = readFileSync(path.join(frontend, "public/logo-icon.svg"), "utf8");
const mark = svg.match(/<path d="([^"]+)"/)?.[1];
if (!mark) {
  throw new Error("no path in logo-icon.svg");
}
// The box of the path in its own units.
const MARK_WIDTH = 20.886;
const MARK_HEIGHT = 19.9;
// The tile and the mark of `archestra.ico`.
const TILE = "#161412";

/** The app icon at 1024 pixels: the tile on the grid of macOS. */
function appIcon() {
  const tile = 824;
  const at = 100;
  // The mark covers as much of the tile as it does in `archestra.ico`.
  const scale = (0.711 * tile) / MARK_WIDTH;
  const x = at + 0.1445 * tile;
  const y = at + 0.156 * tile;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="1024" height="1024" viewBox="0 0 1024 1024">
  <rect x="${at}" y="${at}" width="${tile}" height="${tile}" rx="185" ry="185" fill="${TILE}"/>
  <path transform="translate(${x} ${y}) scale(${scale})" d="${mark}" fill="#ffffff"/>
</svg>`;
}

/** The mark alone, black, in a square of `size` pixels. */
function menuBarMark(size) {
  // One pixel of room at 18 pixels on each side.
  const room = size / 18;
  const scale = (size - 2 * room) / MARK_WIDTH;
  const x = room;
  const y = (size - MARK_HEIGHT * scale) / 2;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}">
  <path transform="translate(${x} ${y}) scale(${scale})" d="${mark}" fill="#000000"/>
</svg>`;
}

async function png(svgText, size) {
  return sharp(Buffer.from(svgText), { density: 72 * 4 })
    .resize(size, size)
    .png({ compressionLevel: 9 })
    .toBuffer();
}

async function rgba(svgText, size) {
  return sharp(Buffer.from(svgText), { density: 72 * 4 })
    .resize(size, size)
    .ensureAlpha()
    .raw()
    .toBuffer();
}

// The types of an `.icns` file whose images are PNG, by their pixels.
const ICNS_TYPES = [
  ["icp4", 16],
  ["icp5", 32],
  ["ic11", 32],
  ["icp6", 64],
  ["ic12", 64],
  ["ic07", 128],
  ["ic08", 256],
  ["ic13", 256],
  ["ic09", 512],
  ["ic14", 512],
  ["ic10", 1024],
];

const icon = appIcon();
const chunks = [];
for (const [type, size] of ICNS_TYPES) {
  const image = await png(icon, size);
  const header = Buffer.alloc(8);
  header.write(type, 0, "ascii");
  header.writeUInt32BE(8 + image.length, 4);
  chunks.push(header, image);
}
const body = Buffer.concat(chunks);
const head = Buffer.alloc(8);
head.write("icns", 0, "ascii");
head.writeUInt32BE(8 + body.length, 4);
writeFileSync(path.join(crate, "assets/archestra.icns"), Buffer.concat([head, body]));

const images = [];
for (const size of [18, 36]) {
  const pixels = await rgba(menuBarMark(size), size);
  const runs = [];
  for (let at = 0; at < pixels.length; at += 4) {
    // Black with the alpha of the mark: the system colours a template.
    const pixel = [pixels[at + 3], 0, 0, 0];
    const last = runs.at(-1);
    if (last && last[0] < 255 && last.slice(1).every((value, index) => value === pixel[index])) {
      last[0] += 1;
    } else {
      runs.push([1, ...pixel]);
    }
  }
  const header = Buffer.alloc(6);
  header.writeUInt16BE(size, 0);
  header.writeUInt32BE(runs.length, 2);
  images.push(header, Buffer.from(runs.flat()));
}
writeFileSync(path.join(crate, "assets/macos/menu-bar.pixmaps"), Buffer.concat(images));
