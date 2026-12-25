import "./app/globals.css";
import { DEFAULT_THEME_ID } from "@archestra/shared";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { reportRouteError } from "@/app/_parts/route-error-page";
import config from "@/lib/config/config";
import { errorReporting } from "@/lib/error-reporting";
import { staleBuildReload } from "@/lib/stale-build-reload";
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

staleBuildReload.install();

// The backend writes the organization's theme class when it fills the
// document. One it did not fill (the integration tests' dev server, opened
// directly) starts in the default theme rather than unthemed.
const themed = Array.from(document.documentElement.classList).some((name) =>
  name.startsWith("theme-"),
);
if (!themed)
  document.documentElement.classList.add(`theme-${DEFAULT_THEME_ID}`);

const root = document.getElementById("root");
if (!root) throw new Error("index.html has no #root element");

createAppRouter().then((router) => {
  createRoot(root).render(
    <RouterProvider router={router} onError={reportRouteError} />,
  );
});
