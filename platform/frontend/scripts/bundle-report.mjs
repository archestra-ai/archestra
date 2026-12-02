#!/usr/bin/env node
// Prints a summary of the report `pnpm analyze` writes into .bundle-report:
// what the app's entry is made of, and how many files each page needs on top
// of it. The treemap beside it (.bundle-report/treemap.html) shows the rest.

import { readFileSync, statSync } from "node:fs";
import path from "node:path";

const reportDir = path.resolve(import.meta.dirname, "../.bundle-report");
const dist = path.join(reportDir, "dist");
const { nodeMetas, nodeParts } = JSON.parse(
  readFileSync(path.join(reportDir, "modules.json"), "utf8"),
);
const { preloads = {} } = JSON.parse(
  readFileSync(path.join(dist, "routes.json"), "utf8"),
);

const SMALL_BYTES = 2048;
const kb = (bytes) => `${(bytes / 1024).toFixed(0).padStart(6)} kB`;
const sizeOf = (url) => statSync(path.join(dist, url)).size;

/** `node_modules/<package>` of a module id, or `src` for the app's own code. */
function ownerOf(id) {
  const match = /node_modules\/(?:\.pnpm\/[^/]+\/node_modules\/)?((?:@[^/]+\/)?[^/]+)/.exec(id);
  if (match) return match[1];
  if (id.startsWith("/src/")) return "src (the app)";
  // The workspace's shared package, which the build reads from its folder.
  return /\/shared\/[^/]+/.test(id) ? "shared (workspace package)" : "other";
}

// === The entry: the files index.html names, which every page loads.
const entryFiles = [
  ...readFileSync(path.join(dist, "index.html"), "utf8").matchAll(
    /(?:src|href)="\/(assets\/[^"]+\.js)"/g,
  ),
].map((match) => match[1]);
const byOwner = new Map();
let entryBytes = 0;
for (const meta of Object.values(nodeMetas)) {
  for (const [file, partUid] of Object.entries(meta.moduleParts)) {
    if (!entryFiles.includes(file)) continue;
    const { renderedLength } = nodeParts[partUid];
    entryBytes += renderedLength;
    const owner = ownerOf(meta.id);
    byOwner.set(owner, (byOwner.get(owner) ?? 0) + renderedLength);
  }
}
console.log(
  `Entry (${entryFiles.length} files, every page loads them): ${kb(entryBytes).trim()} before minification`,
);
for (const [owner, bytes] of [...byOwner].sort((a, b) => b[1] - a[1]).slice(0, 15)) {
  console.log(`  ${kb(bytes)}  ${owner}`);
}

// === Pages: what each needs beyond the entry.
const pages = Object.entries(preloads)
  .map(([pattern, urls]) => ({
    pattern,
    files: urls.length,
    bytes: urls.reduce((total, url) => total + sizeOf(url), 0),
    small: urls.filter((url) => sizeOf(url) < SMALL_BYTES).length,
  }))
  .sort((a, b) => b.files - a.files);
console.log(`\nPages by the files they need beyond the entry (${pages.length} pages):`);
console.log("  files  under 2 kB       size  page");
for (const page of pages.slice(0, 12)) {
  console.log(
    `  ${String(page.files).padStart(5)}  ${String(page.small).padStart(10)}  ${kb(page.bytes)}  ${page.pattern}`,
  );
}
const median = pages[Math.floor(pages.length / 2)];
console.log(`  median page: ${median.files} files, ${kb(median.bytes).trim()}`);
