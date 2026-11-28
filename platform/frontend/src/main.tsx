import "./app/globals.css";
import { DEFAULT_THEME_ID } from "@archestra/shared";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import config from "@/lib/config/config";
import { errorReporting } from "@/lib/error-reporting";
import { createAppRouter } from "./router";

const {
  sentry: { dsnOverride, environmentOverride },
} = config;

// The SDK itself loads after the app is interactive (see lib/error-reporting).
errorReporting.start({
  dsnOverride,
  environmentOverride,
  nodeEnv: process.env.NODE_ENV,
});

// A tab left open across a deployment asks for page code the new release no
// longer has under that name. The backend keeps the previous release's files,
// so this fires only for a tab more than one release old: reload it.
// Once per while: a file that keeps failing (a proxy that blocks it) must
// not reload the tab forever, and the page's error screen shows instead.
window.addEventListener("vite:preloadError", () => {
  const now = Date.now();
  try {
    const last = Number(sessionStorage.getItem(PRELOAD_RELOAD_KEY));
    if (now - last < PRELOAD_RELOAD_INTERVAL_MS) return;
    sessionStorage.setItem(PRELOAD_RELOAD_KEY, String(now));
  } catch {
    // Storage blocked: no way to tell a first failure from a repeat.
    return;
  }
  window.location.reload();
});

// The backend writes the organization's theme class when it fills the
// document. One it did not fill (the integration tests' dev server, opened
// directly) starts in the default theme rather than unthemed.
const themed = Array.from(document.documentElement.classList).some((name) =>
  name.startsWith("theme-"),
);
if (!themed)
  document.documentElement.classList.add(`theme-${DEFAULT_THEME_ID}`);

const PRELOAD_RELOAD_KEY = "archestra-preload-reload-at";
const PRELOAD_RELOAD_INTERVAL_MS = 60_000;

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createAppRouter().then((router) => {
  createRoot(root).render(<RouterProvider router={router} />);
});
