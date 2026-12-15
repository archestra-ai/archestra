/**
 * The `archestra` program on the Connect page, for an app that the program
 * sets up (design §9.6): the command the page shows, the download of the
 * program for each system with the file that names this deployment, and the
 * `archestra://` links that start the program from the page.
 */

import {
  CONNECT_LINKS_MIN_PROGRAM_VERSION,
  connectCommandReady,
  connectContextFileName,
  INSTALL_ADDS_CONTEXT_MIN_PROGRAM_VERSION,
  programAcceptsDeploymentUrl,
  programVersionAtLeast,
} from "@archestra/shared/connect";
import type { ConnectManifest } from "@/lib/connect-program.query";

/**
 * Whether the Connect page sets this app up with `archestra connect`: the
 * deployment lists the app, has its plan and serves a program new enough for
 * it, and the program accepts the page's address. Otherwise the page keeps
 * today's command. Without the deployment's answer (`manifest` null, say a
 * failed read) it keeps today's command too.
 */
export function connectsWithProgram(params: {
  manifest: ConnectManifest | null;
  clientId: string;
  origin: string;
}): boolean {
  const { manifest, clientId, origin } = params;
  if (!manifest || !programAcceptsDeploymentUrl(origin)) return false;
  const app = manifest.apps.find((entry) => entry.id === clientId);
  if (!app?.enabled) return false;
  // The program must meet the deployment's minimum and the app's own.
  const ready = (minimum: string) =>
    connectCommandReady({
      programVersion: manifest.programVersion,
      minProgramVersion: minimum,
      hasPlan: app.hasPlan,
    });
  return (
    ready(manifest.minProgramVersion) &&
    (app.minProgramVersion === null || ready(app.minProgramVersion))
  );
}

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

/**
 * The download of the program for a target, on this deployment. With the
 * page's connect run: the file is the same, and the computer keeps the
 * address with it, where the program finds the run on its first start.
 */
export function programDownloadPath(
  target: ProgramTarget,
  run?: string,
): string {
  const path = `/api/archestra-cli/${target}`;
  return run ? `${path}?run=${encodeURIComponent(run)}` : path;
}

/** The name the browser saves the program under. */
export function programFileName(target: ProgramTarget): string {
  return programTargetOs(target) === "windows" ? "archestra.exe" : "archestra";
}

/** The Macs a deployment can serve the app for (the manifest's `appTargets`). */
export type AppTarget = ConnectManifest["appTargets"][number];

/**
 * What the page downloads for a target: on a Mac, the app (Archestra.app,
 * zipped, which Safari unpacks by itself) when the deployment serves it for
 * that Mac, else the program file. With the page's connect run, as
 * `programDownloadPath`.
 */
export function programDownload(params: {
  target: ProgramTarget;
  appTargets: readonly AppTarget[];
  run?: string;
}): { href: string; fileName: string; app: boolean } {
  const { target, appTargets, run } = params;
  if (!isServedApp(target, appTargets))
    return {
      href: programDownloadPath(target, run),
      fileName: programFileName(target),
      app: false,
    };
  const path = `/api/archestra-cli/${target}/app`;
  return {
    href: run ? `${path}?run=${encodeURIComponent(run)}` : path,
    fileName: APP_FILE_NAME,
    app: true,
  };
}

/** Whether the deployment serves the app for this target. */
export function isServedApp(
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

/** The name the browser saves the macOS app under, before it is unpacked. */
const APP_FILE_NAME = `${PROGRAM_NAME}.zip`;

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
 * The download of the context file on this deployment: the file that
 * names it, which the page calls its profile. The page saves it to the
 * Downloads folder, beside the program, when the person copies the command
 * that starts a downloaded file, and a person who has the program adds the
 * deployment with it (`archestra context add`).
 */
export const CONTEXT_FILE_DOWNLOAD_PATH = "/api/archestra-cli/context";

/**
 * The name of that file in the Downloads folder: it carries the host of this
 * page (`archestra-context-acme.example.com.json`), so a person with the
 * profiles of two deployments sees which is which.
 */
export function contextFileName(): string {
  return connectContextFileName(window.location.origin);
}

/**
 * The `archestra connect` command for one app: the one command of the setup
 * card. It runs the program on the PATH, in a line that bash, zsh and
 * PowerShell all read, and names this deployment by `host`, the host of the
 * page's address with its port when it has one (`127.0.0.1:3611`,
 * `acme.example.com`): the program finds the deployment by it under any name
 * the person gave it, and opens the approval page in a new browser tab. The
 * command carries no address scheme, no code and no key.
 */
export function connectProgramCommand(clientId: string, host: string): string {
  // An IPv6 host has brackets, which zsh would read as a pattern.
  const word = /^[A-Za-z0-9.:-]+$/.test(host) ? host : `"${host}"`;
  return `archestra connect ${clientId} --host ${word}`;
}

/**
 * The first start of the file the browser just saved to the Downloads
 * folder, on macOS and Linux: a click opens no downloaded program there, so
 * one line makes it executable and runs its setup, which copies the program
 * to the home folder and puts it on the PATH. It carries no address: the
 * setup finds the deployment in the context file beside the file.
 * Windows has no such line: the person opens the downloaded file.
 */
export const PROGRAM_FIRST_START_COMMAND =
  "chmod +x ~/Downloads/archestra && ~/Downloads/archestra setup";

/**
 * The `archestra disconnect` command for one app, for the Disconnect dialog.
 * It runs the program that `archestra connect` installed on the PATH, takes
 * out the setup its receipt names, and revokes that setup only: the person's
 * other computers stay connected. One line that bash, zsh and PowerShell all
 * read.
 */
export function disconnectProgramCommand(clientId: string): string {
  return `archestra disconnect ${clientId}`;
}

/**
 * The `archestra://` link that asks the program on this computer to connect
 * an app to the deployment at `origin`, to disconnect one, or to add the
 * deployment at `origin` and use it. These are the only three forms the
 * program takes: the address percent-encoded, the page's connect run last
 * when there is one, no other parameter, no fragment, nothing after the
 * action. The program asks before it adds an address it does not know, and
 * before a disconnect.
 */
export function programLink(
  params:
    | { action: "connect"; origin: string; clientId: string; run?: string }
    | { action: "disconnect"; clientId: string }
    | { action: "context"; origin: string },
): string {
  if (params.action === "context")
    return `archestra://context?url=${encodeURIComponent(params.origin)}`;
  const app = encodeURIComponent(params.clientId);
  if (params.action === "disconnect")
    return `archestra://disconnect?app=${app}`;
  const link = `archestra://connect?url=${encodeURIComponent(params.origin)}&app=${app}`;
  return params.run ? `${link}&run=${encodeURIComponent(params.run)}` : link;
}

/**
 * Whether the page offers `archestra://` links: the program this deployment
 * serves opens them, and this browser's system has them once the program
 * ran. The program registers them on Windows and Linux. macOS gives links to
 * apps only: there the deployment must serve the app (Archestra.app, whose
 * Info.plist names the link type), which a release from before it does not.
 */
export function offersProgramLinks(params: {
  manifest: ConnectManifest | null;
  platform: "macos" | "linux" | "windows";
}): boolean {
  const { manifest, platform } = params;
  return (
    (platform !== "macos" || (manifest?.appTargets.length ?? 0) > 0) &&
    manifest?.programVersion != null &&
    programVersionAtLeast(
      manifest.programVersion,
      CONNECT_LINKS_MIN_PROGRAM_VERSION,
    )
  );
}

/**
 * Whether the program this deployment serves adds the deployment as a
 * context at `archestra install --url`: the CLI's install command is then
 * one line. Without a version (none served, or no manifest) it is not.
 */
export function installAddsContext(manifest: ConnectManifest | null): boolean {
  return (
    manifest?.programVersion != null &&
    programVersionAtLeast(
      manifest.programVersion,
      INSTALL_ADDS_CONTEXT_MIN_PROGRAM_VERSION,
    )
  );
}
