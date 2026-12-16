/**
 * The rows of a request that the `archestra` program makes: which apps the
 * approval shows, where each row's choices start, and what the program may
 * change on the computer for each app.
 */

import {
  type archestraApiTypes,
  isSupportedProvider,
  type SupportedProvider,
} from "@archestra/shared";
import {
  CONNECT_APP_FOOTPRINT,
  type ConnectFootprintEntry,
  type ConnectPathRef,
} from "@archestra/shared/connect";
import { defaultConnectChoices } from "@archestra/shared/connect-defaults";
import type { ConnectSetupPart } from "@archestra/shared/connection-setup";
import type { ConnectRowPreset } from "./connect-command-panel";
import { PROGRAM_NAME } from "./connect-program.utils";

export type ClientConnectionRequest =
  archestraApiTypes.GetClientConnectionResponses["200"];

/** One app of a request, as the server reports it. */
export type RequestedApp = ClientConnectionRequest["clients"][number];

/**
 * The apps the approval shows, in the request's order. An app that is
 * connected and current is shown only when its setup was revoked, or when a
 * click on the Connect page asked for other choices: approving connects it
 * again.
 */
export function shownRequestApps(
  clients: readonly RequestedApp[],
): RequestedApp[] {
  return clients.filter(
    (app) =>
      app.mode !== "current" || app.revokedInArchestra || app.fromPage !== null,
  );
}

/** Where a row's choices start. */
export interface RowStart {
  /** Optional parts the row starts without. */
  exclude: ConnectSetupPart[];
  preset: ConnectRowPreset;
  /** The earlier setup's gateway; null: the page's default gateway. */
  gatewayId: string | null;
  /** The earlier setup's provider; null: the page's default provider. */
  provider: SupportedProvider | null;
  /** Plugins kept on the Connect page, by slug; null: every plugin on offer. */
  pluginSlugs: string[] | null;
}

/**
 * The row starts from the choices the person made on the Connect page when
 * its click started the request: they just made them. Else from the app's
 * earlier setup when the request has one, else from the Connect page
 * defaults; with the parts the program asked for when the person turned a
 * part on in the terminal or the tray icon. How models authenticate and the base URL are not carried over:
 * an admin decides the first, and the page the second.
 */
export function rowStart(app: RequestedApp): RowStart {
  const earlier = earlierStart(app);
  const page = app.fromPage;
  if (!page) return withProgramParts(earlier, app.fromProgram);
  return {
    exclude: OPTIONAL_PARTS.filter((part) => page.exclude.includes(part)),
    // The page picks no skills one by one, nor a model: those stay the
    // earlier setup's. Its plugins are its own, by slug.
    preset: { ...earlier.preset, pluginIds: null },
    gatewayId: page.gateway ?? earlier.gatewayId,
    provider: earlier.provider,
    pluginSlugs: page.plugins,
  };
}

/**
 * The earlier start with the parts the program asked for. A part that the
 * earlier setup left out starts from the defaults of that part: nothing of
 * it was picked before.
 */
function withProgramParts(
  earlier: RowStart,
  program: RequestedApp["fromProgram"],
): RowStart {
  if (!program) return earlier;
  const turnedOn = (part: ConnectSetupPart) =>
    earlier.exclude.includes(part) && !program.exclude.includes(part);
  return {
    ...earlier,
    exclude: OPTIONAL_PARTS.filter((part) => program.exclude.includes(part)),
    preset: {
      model: turnedOn("proxy") ? null : earlier.preset.model,
      skillIds: turnedOn("skills") ? null : earlier.preset.skillIds,
      pluginIds: turnedOn("plugins") ? null : earlier.preset.pluginIds,
    },
  };
}

function earlierStart(app: RequestedApp): RowStart {
  const previous = app.previous;
  if (!previous) {
    const defaults = defaultConnectChoices(app.clientId);
    return {
      exclude: OPTIONAL_PARTS.filter((part) => !defaults[part]),
      preset: { model: null, skillIds: null, pluginIds: null },
      gatewayId: null,
      provider: null,
      pluginSlugs: null,
    };
  }
  // The server sends no provider for a setup that did not route its models.
  const previousProvider: string | null = previous.provider;
  const provider =
    previousProvider && isSupportedProvider(previousProvider)
      ? previousProvider
      : null;
  const exclude: ConnectSetupPart[] = [];
  if (previousProvider === null) exclude.push("proxy");
  if (!previous.includeSkills) exclude.push("skills");
  // An empty list is a choice of no plugins; null is the default list.
  if (previous.pluginIds?.length === 0) exclude.push("plugins");
  return {
    exclude,
    preset: {
      model:
        provider && previous.model ? { provider, id: previous.model } : null,
      skillIds: previous.includeSkills ? previous.skillIds : null,
      pluginIds: previous.pluginIds,
    },
    gatewayId: previous.mcpGatewayId,
    provider,
    pluginSlugs: null,
  };
}

/** The row's status, as `archestra connect` names it in the terminal. */
export function rowStatus(app: RequestedApp, appName: string): string {
  if (app.revokedInArchestra) return `Disconnected in ${appName}`;
  if (app.mode === "update") return "Update available";
  // A connected app shows when the Connect page chose other parts for it.
  return app.mode === "current" ? "Connected" : "Not connected";
}

/** Under the app's name: where its choices start, when that needs saying. */
export function rowStartsFrom(params: {
  app: RequestedApp;
  label: string;
  deviceName: string | null;
  appName: string;
}): string | null {
  const { app, label, deviceName, appName } = params;
  if (app.revokedInArchestra)
    return app.previous && !app.fromPage
      ? `You revoked its access in ${appName}. Approving connects it again, starting from its earlier choices.`
      : `You revoked its access in ${appName}. Approving connects it again.`;
  if (app.mode === "current" && app.fromPage)
    return "Starts from your choices on the Connect page.";
  if (app.mode !== "update") return null;
  if (app.fromPage) return "Starts from your choices on the Connect page.";
  if (app.fromProgram)
    return "Starts from its current setup, with the parts you turned on.";
  if (!app.previous) return "Starts from the default choices.";
  return app.previous.source === "receipt"
    ? "Starts from the choices of its current setup."
    : `Starts from your latest setup of ${label} on ${deviceName ?? "that computer"}.`;
}

/** What the program may change on the computer for one app, in plain words. */
export interface ProgramChanges {
  lead: string;
  /** Paths, then a line about the shell profiles; empty when not known. */
  items: { text: string; path: boolean }[];
  note: string | null;
}

/**
 * Built from the app's footprint: every path its plan may change. Paths are
 * shown by the folder or file a person would look for, not one by one. An
 * app without a footprint gets no list, only what is true of every app.
 */
export function programChanges(params: {
  clientId: string;
  label: string;
  platform: "macos" | "linux" | "windows";
  deviceName: string | null;
}): ProgramChanges {
  const { clientId, label, platform, deviceName } = params;
  const computer = deviceName ?? "that computer";
  const separator = platform === "windows" ? "\\" : "/";
  const shown = (path: string) => path.replaceAll("/", separator);
  const footprint = (
    CONNECT_APP_FOOTPRINT as Partial<Record<string, ConnectFootprintEntry[]>>
  )[clientId];
  if (!footprint?.length)
    return {
      lead: `${PROGRAM_NAME} changes ${label}'s settings on ${computer}. It keeps a record of the setup in ${shown("~/.archestra/")}.`,
      items: [],
      note: null,
    };
  const paths = [...new Set(footprint.map(shownPath))].map(shown);
  const moved = footprint
    .map((entry) => BASE_FOLDERS[entry.path.base].env)
    .find((env) => env !== null);
  return {
    lead: `${PROGRAM_NAME} may change these on ${computer}:`,
    items: [
      ...paths.map((text) => ({ text, path: true })),
      // Profile files are not in the footprint: every plan may add its block.
      {
        text:
          platform === "windows"
            ? "Your PowerShell profiles"
            : "Your bash and zsh profiles",
        path: false,
      },
    ],
    note: moved
      ? `If ${moved} is set on ${computer}, ${label}'s files are in that folder instead.`
      : null,
  };
}

/** Names joined as a sentence reads them: "A, B and C". */
export function joinNames(names: readonly string[]): string {
  return new Intl.ListFormat("en", {
    style: "long",
    type: "conjunction",
  }).format(names);
}

// ===

const OPTIONAL_PARTS = ["skills", "proxy", "plugins"] as const;

/**
 * Where each path base is when no variable moves it, and the variable that
 * moves it. `claudeConfigHome` is the home folder unless CLAUDE_CONFIG_DIR is
 * set.
 */
const BASE_FOLDERS: Record<
  ConnectPathRef["base"],
  { folder: string; env: string | null }
> = {
  home: { folder: "~/", env: null },
  archestraDir: { folder: "~/.archestra/", env: null },
  claudeConfigDir: { folder: "~/.claude/", env: "CLAUDE_CONFIG_DIR" },
  claudeConfigHome: { folder: "~/", env: "CLAUDE_CONFIG_DIR" },
  codexHome: { folder: "~/.codex/", env: "CODEX_HOME" },
};

/**
 * A footprint path as a person finds it: the program's own folder as a
 * whole, a file at the top of its folder by name, and anything deeper by the
 * first folder it is in.
 */
function shownPath(entry: ConnectFootprintEntry): string {
  const { base, rel } = entry.path;
  if (base === "archestraDir") return "~/.archestra/";
  const { folder } = BASE_FOLDERS[base];
  const [first, ...rest] = rel.split("/");
  if (!first) return folder;
  return rest.length > 0 || entry.folder
    ? `${folder}${first}/`
    : `${folder}${first}`;
}
