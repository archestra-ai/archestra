"use client";

import {
  connectComputerLink,
  offersProgramLinks,
  type ProgramTarget,
  programDownload,
} from "../connect-program.utils";
import { detectPlatform } from "../platform.utils";
import { openProgramLink } from "./program-link";
import type { ConnectOverview } from "./use-connect-overview";
import { useProgramTarget } from "./use-program-target";

/** The ways a computer gets the app and connects, as this page offers them. */
export interface AppWays {
  /** The system of this browser's computer. */
  target: ProgramTarget;
  /** What the page downloads for this system; null where it offers no app. */
  file: { href: string; fileName: string } | null;
  /**
   * The link that has the app on this computer sign in and connect; null
   * where the served app takes no links.
   */
  connectLink: string | null;
  /** Opens that link, and watches for the app's sign-in. */
  connect: () => void;
}

export function useAppWays(overview: ConnectOverview): AppWays {
  const { manifest, appOffered } = overview;
  const target = useProgramTarget();
  const file =
    manifest && appOffered
      ? programDownload({ target, appTargets: manifest.appTargets })
      : null;
  const connectLink =
    manifest && offersProgramLinks({ manifest, platform: detectPlatform() })
      ? connectComputerLink(window.location.origin)
      : null;
  return {
    target,
    file,
    connectLink,
    connect: () => {
      if (!connectLink) return;
      openProgramLink(connectLink);
      overview.watchForApp();
    },
  };
}
