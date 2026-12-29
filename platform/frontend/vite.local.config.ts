import { copyFileSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";
import platformPackage from "../package.json" with { type: "json" };
import { serviceIcons } from "./service-icons-plugin";

/**
 * The local app's build (`pnpm build:local`): `local.html` and the Nocturne
 * pages only, into `dist-local`, which the `archestra` program embeds
 * (`ARCHESTRA_LOCAL_UI_DIR`). The app's own build (`vite.config.ts`) does
 * not change.
 */

const root = import.meta.dirname;
const outDir = path.resolve(root, "dist-local");

/** The files of `public/` the local app uses; the rest are the app's. */
const PUBLIC_FILES = [
  "default-favicon.ico",
  "logo-icon.svg",
  "logo-icon-dark.svg",
  // The sidebar's wordmark.
  "logo.svg",
  // The logos the Connect page's agents show as images.
  "icons/codex.png",
  "icons/cursor.png",
];

export default defineConfig({
  plugins: [react(), serviceIcons(), localDocument()],
  resolve: {
    alias: [
      {
        find: /^@sentry\/react$/,
        replacement: path.resolve(root, "src/local/no-error-reporting.ts"),
      },
      { find: "@", replacement: path.resolve(root, "./src") },
    ],
  },
  define: {
    "import.meta.env.VITE_APP_VERSION": JSON.stringify(platformPackage.version),
    "import.meta.env.VITE_SENTRY_RELEASE": JSON.stringify(""),
  },
  // Copied one by one: most of `public/` is the app's.
  publicDir: false,
  build: {
    outDir,
    emptyOutDir: true,
    assetsDir: "assets",
    sourcemap: false,
    rolldownOptions: {
      input: path.resolve(root, "local.html"),
    },
  },
});

/**
 * Serves `local.html` as `index.html`, the document the local server answers
 * every page with, and copies the public files the local app uses.
 */
function localDocument(): Plugin {
  return {
    name: "archestra-local-document",
    apply: "build",
    closeBundle() {
      renameSync(
        path.join(outDir, "local.html"),
        path.join(outDir, "index.html"),
      );
      for (const file of PUBLIC_FILES) {
        mkdirSync(path.dirname(path.join(outDir, file)), { recursive: true });
        copyFileSync(
          path.resolve(root, "public", file),
          path.join(outDir, file),
        );
      }
    },
  };
}
