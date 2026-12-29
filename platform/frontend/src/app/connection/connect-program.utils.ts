/**
 * The `archestra` app on the Connect page: its download for each system,
 * and the `archestra://` link that starts the app from the page.
 */

import type { ConnectManifest } from "@/lib/connect-program.query";

/**
 * The systems the deployment serves the program for, by the name its
 * download route takes (`GET /api/archestra-cli/:target`). The page draws
 * the logo of `os` in place of `system`, and says `processor` in words.
 */
export const PROGRAM_TARGETS = [
  {
    id: "darwin-arm64",
    os: "macos",
    system: "macOS",
    processor: "Apple silicon",
  },
  { id: "darwin-x86_64", os: "macos", system: "macOS", processor: "Intel" },
  { id: "linux-x86_64", os: "linux", system: "Linux", processor: "x86-64" },
  { id: "linux-arm64", os: "linux", system: "Linux", processor: "ARM64" },
  { id: "windows-x86_64", os: "windows", system: "Windows", processor: "x64" },
  {
    id: "windows-arm64",
    os: "windows",
    system: "Windows",
    processor: "ARM64",
  },
] as const;

export type ProgramTarget = (typeof PROGRAM_TARGETS)[number]["id"];

/** The Macs a deployment can serve the app for (the manifest's `appTargets`). */
type AppTarget = ConnectManifest["appTargets"][number];

/**
 * What the page downloads for a target: on a Mac, the app (Archestra.app
 * on a disk image) when the deployment serves it for that Mac, else the
 * program file.
 */
export function programDownload(params: {
  target: ProgramTarget;
  appTargets: readonly AppTarget[];
}): { href: string; fileName: string; app: boolean } {
  const { target, appTargets } = params;
  const path = `/api/archestra-cli/${target}`;
  if (!isServedApp(target, appTargets))
    return {
      href: path,
      fileName:
        programTargetOs(target) === "windows" ? "archestra.exe" : "archestra",
      app: false,
    };
  return { href: `${path}/app`, fileName: APP_FILE_NAME, app: true };
}

/** Whether the deployment serves the app for this target. */
function isServedApp(
  target: ProgramTarget,
  appTargets: readonly AppTarget[],
): boolean {
  return (appTargets as readonly string[]).includes(target);
}

/**
 * The program's name in the page's click flow: the name it has on the
 * computer, which the browser shows when it asks to open it.
 */
// white-label-ok: names the `archestra` program, which keeps its name in every deployment
export const PROGRAM_NAME = "Archestra";

/** The name the browser saves the macOS app's disk image under. */
const APP_FILE_NAME = `${PROGRAM_NAME}.dmg`;

export function programTargetOs(
  target: ProgramTarget,
): "macos" | "linux" | "windows" {
  return PROGRAM_TARGETS.find((option) => option.id === target)?.os ?? "macos";
}

/**
 * The target to offer first: the browser's system, with its processor when
 * the browser tells it (`architecture` from the user-agent client hints:
 * "arm" or "x86"). Other browsers do not tell it: a Mac then gets the Apple
 * silicon program, which most Macs run, and Linux and Windows the x86-64
 * one. The person can pick another target.
 */
export function defaultProgramTarget(params: {
  platform: "macos" | "linux" | "windows";
  architecture: string | null;
}): ProgramTarget {
  const { platform, architecture } = params;
  if (platform === "macos")
    return architecture === "x86" ? "darwin-x86_64" : "darwin-arm64";
  const arm = architecture === "arm";
  if (platform === "windows") return arm ? "windows-arm64" : "windows-x86_64";
  return arm ? "linux-arm64" : "linux-x86_64";
}

/**
 * The `archestra://` link that asks the app on this computer to connect to
 * the deployment at `origin`: it adds a deployment it does not know (it asks
 * first), signs in with one approval in the browser, and connects the agents
 * it finds. The address is percent-encoded; the link has no other parameter.
 */
export function connectComputerLink(origin: string): string {
  return `archestra://connect?url=${encodeURIComponent(origin)}`;
}
