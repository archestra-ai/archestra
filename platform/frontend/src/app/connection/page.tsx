"use client";

import { useLocalMode } from "@/lib/local-mode.context";
import { LocalConnectPage } from "./_parts/local-connect-page";
import { ConnectPage } from "./connect-page";

export default function ConnectionPage() {
  // The local app has only this computer's agents to show.
  return useLocalMode() ? <LocalConnectPage /> : <ConnectPage />;
}
