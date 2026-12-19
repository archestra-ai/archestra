import "../app/globals.css";
import { DEFAULT_THEME_ID } from "@archestra/shared";
import { createRoot } from "react-dom/client";
import { RouterProvider } from "react-router";
import { createLocalRouter, LocalSignedOut } from "./local-app";
import { startLocalSession } from "./local-session";

// The entry of the local app (`local.html`, `pnpm build:local`): the
// Nocturne pages, served by the `archestra` program on this computer.

document.documentElement.classList.add(`theme-${DEFAULT_THEME_ID}`);

const root = document.getElementById("root");
if (!root) throw new Error("local.html has no #root element");

startLocalSession().then(async (signedIn) => {
  if (!signedIn) {
    createRoot(root).render(<LocalSignedOut />);
    return;
  }
  const router = await createLocalRouter();
  createRoot(root).render(<RouterProvider router={router} />);
});
