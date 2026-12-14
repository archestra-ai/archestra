// Makes `app-logos.pixmaps`: the logo of each app and of each agent of the
// Connect page that `src/connect/apps.rs` lists (`app(…)`, `page_app(…)`),
// as the Connect page of the web UI draws it, at each size that a menu asks
// for. A dev tool, not a part of the build: run it again when a logo of the
// Connect page changes.
//
//   node assets/app-logos.mjs [the frontend folder] [the file to write]
//
// It serves the frontend's own tile component (`ClientIcon`) with the
// frontend's own styles from a Vite server of its own, draws each tile at
// each size in a headless browser, and reads the pixels: no picture is made
// larger or smaller. Vite and Playwright come from the frontend's
// `node_modules`.

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { inflateSync } from "node:zlib";

// The small icon of Windows at each scale from 100% to 300%. A menu of Linux
// takes one of them.
const SIZES = [16, 20, 24, 28, 32, 36, 40, 48];
const PAGE = "/app-logos.html";
const ENTRY = "virtual:app-logos";

const crate = path.resolve(import.meta.dirname, "..");
const frontend = path.resolve(process.argv[2] ?? path.join(crate, "../frontend"));
const out = path.resolve(process.argv[3] ?? path.join(crate, "assets/app-logos.pixmaps"));

const apps = [
  ...readFileSync(path.join(crate, "src/connect/apps.rs"), "utf8").matchAll(
    /\b(?:page_)?app\(\s*"([a-z0-9-]+)"/g,
  ),
].map((match) => match[1]);
if (apps.length === 0) {
  throw new Error("no app in src/connect/apps.rs");
}

const require = createRequire(path.join(frontend, "package.json"));
const { createServer } = await import(pathToFileURL(require.resolve("vite")).href);
const { chromium } = require("@playwright/test");

// The styles of the frontend are built from the folder of the frontend.
process.chdir(frontend);
const cache = mkdtempSync(path.join(tmpdir(), "app-logos-"));
const server = await createServer({
  configFile: false,
  root: frontend,
  // Not the cache of a dev server of this checkout.
  cacheDir: cache,
  logLevel: "warn",
  resolve: { alias: { "@": path.join(frontend, "src") } },
  server: { host: "127.0.0.1", port: 0, hmr: false, watch: null },
  // Only what the tiles use, not the whole app.
  optimizeDeps: {
    entries: ["src/app/connection/client-icon.tsx"],
    include: ["react", "react-dom/client"],
  },
  plugins: [
    {
      name: "app-logos",
      resolveId: (id) => (id === ENTRY ? `\0${ENTRY}` : undefined),
      load: (id) => (id === `\0${ENTRY}` ? entry() : undefined),
      configureServer(vite) {
        vite.middlewares.use((request, response, next) => {
          if (request.url !== PAGE) {
            return next();
          }
          response.setHeader("content-type", "text/html");
          response.end(
            `<!doctype html><html><body><div id="root"></div>` +
              `<script type="module" src="/@id/__x00__${ENTRY}"></script></body></html>`,
          );
        });
      },
    },
  ],
});

// The page: every tile at the same whole pixel, on no ground, and hidden.
// One shows at a time, so a tile has the same pixels wherever its app is
// in the list.
function entry() {
  return `
    import "/src/app/globals.css";
    import { DEFAULT_THEME_ID } from "@archestra/shared";
    import { createElement as h } from "react";
    import { createRoot } from "react-dom/client";
    import { ClientIcon } from "/src/app/connection/client-icon.tsx";
    import { CONNECT_CLIENTS } from "/src/app/connection/clients.ts";

    const apps = ${JSON.stringify(apps)};
    const sizes = ${JSON.stringify(SIZES)};
    const missing = apps.filter((id) => !CONNECT_CLIENTS.some((client) => client.id === id));
    // The light look of the default theme, as a new Archestra has it.
    document.documentElement.classList.add("light", "theme-" + DEFAULT_THEME_ID);
    document.documentElement.style.background = "transparent";
    document.body.style.cssText = "background: transparent; margin: 0; overflow: visible;";
    const tiles = apps.flatMap((id) => {
      const client = CONNECT_CLIENTS.find((client) => client.id === id);
      return client
        ? sizes.map((size) =>
            h(
              "div",
              {
                key: id + size,
                "data-logo": id + "/" + size,
                style: {
                  position: "absolute",
                  left: 8,
                  top: 8,
                  width: size,
                  height: size,
                  visibility: "hidden",
                },
              },
              h(ClientIcon, { client, size }),
            ),
          )
        : [];
    });
    createRoot(document.getElementById("root")).render(tiles);
    const drawn = async () => {
      const images = [...document.images];
      for (const image of images) {
        image.loading = "eager";
      }
      await Promise.all(images.map((image) => image.decode()));
      await document.fonts.ready;
      window.appLogos = { missing, tiles: document.querySelectorAll("[data-logo]").length };
    };
    // Shows one tile, and gives its place once it is drawn.
    window.showLogo = async (name) => {
      let shown;
      for (const tile of document.querySelectorAll("[data-logo]")) {
        tile.style.visibility = tile.dataset.logo === name ? "visible" : "hidden";
        shown = tile.dataset.logo === name ? tile : shown;
      }
      await new Promise((drawn) => requestAnimationFrame(() => requestAnimationFrame(drawn)));
      const { x, y, width, height } = shown.getBoundingClientRect();
      return { x, y, width, height };
    };
    requestAnimationFrame(() => requestAnimationFrame(drawn));
  `;
}

// The pixels of a PNG of the browser: 8 bits, RGBA, not interlaced.
function pixels(png) {
  let at = 8;
  let width = 0;
  let height = 0;
  const data = [];
  while (at < png.length) {
    const length = png.readUInt32BE(at);
    const type = png.toString("latin1", at + 4, at + 8);
    const body = png.subarray(at + 8, at + 8 + length);
    if (type === "IHDR") {
      width = body.readUInt32BE(0);
      height = body.readUInt32BE(4);
      if (body[8] !== 8 || body[9] !== 6 || body[12] !== 0) {
        throw new Error("not an 8-bit RGBA picture");
      }
    } else if (type === "IDAT") {
      data.push(body);
    }
    at += 12 + length;
  }
  const raw = inflateSync(Buffer.concat(data));
  const stride = width * 4;
  const rgba = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)];
    for (let x = 0; x < stride; x++) {
      const value = raw[y * (stride + 1) + 1 + x];
      const left = x >= 4 ? rgba[y * stride + x - 4] : 0;
      const up = y > 0 ? rgba[(y - 1) * stride + x] : 0;
      const corner = x >= 4 && y > 0 ? rgba[(y - 1) * stride + x - 4] : 0;
      let predicted = 0;
      if (filter === 1) {
        predicted = left;
      } else if (filter === 2) {
        predicted = up;
      } else if (filter === 3) {
        predicted = (left + up) >> 1;
      } else if (filter === 4) {
        const estimate = left + up - corner;
        const [byLeft, byUp, byCorner] = [left, up, corner].map((near) =>
          Math.abs(estimate - near),
        );
        predicted =
          byLeft <= byUp && byLeft <= byCorner ? left : byUp <= byCorner ? up : corner;
      }
      rgba[y * stride + x] = (value + predicted) & 0xff;
    }
  }
  return { width, height, rgba };
}

// One picture as `src/tray/app_icons.rs` reads it: the size (2 bytes), the
// count of runs (4 bytes), then the runs: a count of equal pixels (1 byte)
// and the pixel (A, R, G, B). A clear pixel has no colour.
function image(size, rgba) {
  const runs = [];
  let last = null;
  for (let at = 0; at < rgba.length; at += 4) {
    const alpha = rgba[at + 3];
    const pixel =
      alpha === 0 ? [0, 0, 0, 0] : [alpha, rgba[at], rgba[at + 1], rgba[at + 2]];
    if (last && last[0] < 255 && pixel.every((value, index) => value === last[index + 1])) {
      last[0] += 1;
    } else {
      last = [1, ...pixel];
      runs.push(last);
    }
  }
  const head = Buffer.alloc(6);
  head.writeUInt16BE(size, 0);
  head.writeUInt32BE(runs.length, 2);
  return Buffer.concat([head, Buffer.from(runs.flat())]);
}

let browser;
try {
  await server.listen();
  const { port } = server.httpServer.address();
  browser = await chromium.launch();
  const context = await browser.newContext({
    viewport: { width: 256, height: 256 },
    deviceScaleFactor: 1,
    colorScheme: "light",
  });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.error(`page: ${error.message}`));
  await page.goto(`http://127.0.0.1:${port}${PAGE}`);
  // The first load may start again, once Vite has found what the page uses.
  await page.waitForFunction(() => window.appLogos, null, { timeout: 120_000 });
  const { missing, tiles } = await page.evaluate(() => window.appLogos);
  if (missing.length > 0) {
    throw new Error(`the Connect page has no client ${missing.join(", ")}`);
  }
  if (tiles !== apps.length * SIZES.length) {
    throw new Error(`${tiles} tiles drawn, not ${apps.length * SIZES.length}`);
  }

  const parts = [];
  for (const id of apps) {
    const images = [];
    for (const size of SIZES) {
      const clip = await page.evaluate((name) => window.showLogo(name), `${id}/${size}`);
      const { width, height, rgba } = pixels(
        await page.screenshot({ clip, omitBackground: true }),
      );
      if (width !== size || height !== size) {
        throw new Error(`${id} at ${size}: a picture of ${width} x ${height}`);
      }
      images.push(image(size, rgba));
    }
    // An app: the length of its id (1 byte), the id, the length of its
    // pictures (4 bytes), the pictures.
    const block = Buffer.concat(images);
    const head = Buffer.alloc(1 + id.length + 4);
    head.writeUInt8(id.length, 0);
    head.write(id, 1, "latin1");
    head.writeUInt32BE(block.length, 1 + id.length);
    parts.push(head, block);
  }
  const file = Buffer.concat(parts);
  writeFileSync(out, file);
  console.log(`${out}: ${apps.length} apps, sizes ${SIZES.join(" ")}, ${file.length} bytes`);
} finally {
  await browser?.close();
  await server.close();
  rmSync(cache, { recursive: true, force: true });
}
