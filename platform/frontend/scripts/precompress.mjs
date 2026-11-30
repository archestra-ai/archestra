#!/usr/bin/env node
// Writes a Brotli (.br) and a gzip (.gz) copy beside every text file of the
// build, at the highest compression level. The backend sends the copy a
// browser accepts instead of compressing on each request (see the backend's
// `server/spa`).
//
// The last step of `pnpm build`: the step before it rewrites the built
// scripts, and a copy has to hold the bytes that are served.
//
// - index.html and routes.json are left alone: the backend reads them and
//   never sends them as files.
// - Source maps are for error reporting, not for browsers.
// - Images and fonts in the build are compressed already.

import { globSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants, gzip } from "node:zlib";

const EXTENSIONS = ["js", "css", "svg", "json", "txt", "html"];
const NOT_SERVED = new Set(["index.html", "routes.json"]);
/** Below this a copy saves less than its response headers cost. */
const MIN_BYTES = 1024;

const brotli = promisify(brotliCompress);
const gzipAsync = promisify(gzip);

const dist = path.resolve(import.meta.dirname, "../dist");
const files = globSync(`**/*.{${EXTENSIONS.join(",")}}`, { cwd: dist }).filter(
  (file) => !NOT_SERVED.has(file),
);

let before = 0;
let after = 0;
await Promise.all(
  files.map(async (file) => {
    const content = await readFile(path.join(dist, file));
    if (content.length < MIN_BYTES) return;
    const [br, gz] = await Promise.all([
      brotli(content, {
        params: {
          [constants.BROTLI_PARAM_QUALITY]: constants.BROTLI_MAX_QUALITY,
          [constants.BROTLI_PARAM_SIZE_HINT]: content.length,
        },
      }),
      gzipAsync(content, { level: constants.Z_BEST_COMPRESSION }),
    ]);
    await Promise.all([
      writeFile(path.join(dist, `${file}.br`), br),
      writeFile(path.join(dist, `${file}.gz`), gz),
    ]);
    before += content.length;
    after += br.length;
  }),
);

const mib = (bytes) => (bytes / 1024 / 1024).toFixed(1);
console.log(
  `Precompressed ${files.length} files: ${mib(before)} MiB, ${mib(after)} MiB as Brotli`,
);
