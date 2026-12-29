/**
 * What a new connection includes when nobody has chosen otherwise. The
 * Connect page, its approval page and the server all start from here, so a
 * setup made by `archestra connect` matches the one a person gets when they
 * keep the Connect page as it opens.
 */

/** The parts a connection can include ("Choose what to include"). */
export interface ConnectChoices {
  tools: boolean;
  skills: boolean;
  proxy: boolean;
  plugins: boolean;
}

export const ALL_INCLUDED: ConnectChoices = {
  tools: true,
  skills: true,
  proxy: true,
  plugins: true,
};

/**
 * Apps whose model routing starts switched off. Cursor's API key setting
 * covers every model and its own models refuse a custom key, so routing its
 * models replaces the person's Cursor plan instead of passing it through.
 */
const KEEPS_OWN_MODELS_BY_DEFAULT: ReadonlySet<string> = new Set(["cursor"]);

/** Whether the app's model routing starts switched on. */
export function routesModelsByDefault(clientId: string): boolean {
  return !KEEPS_OWN_MODELS_BY_DEFAULT.has(clientId);
}

/**
 * The choices that are not the person's to make. Tools are always included.
 * Pi always routes its models and takes no plugins.
 */
export function enforceConnectChoices(
  clientId: string,
  choices: ConnectChoices,
): ConnectChoices {
  return {
    ...choices,
    tools: true,
    ...(clientId === "pi" ? { proxy: true, plugins: false } : {}),
  };
}

/** What a new setup for the app includes when nobody has chosen. */
export function defaultConnectChoices(clientId: string): ConnectChoices {
  return enforceConnectChoices(clientId, {
    ...ALL_INCLUDED,
    proxy: routesModelsByDefault(clientId),
  });
}

/**
 * The apps a plugin can be made for. Only these get plugins, and a setup for
 * one of them gets every plugin on offer unless the person picks some.
 */
export const CONNECT_PLUGIN_CLIENT_IDS = [
  "claude-code",
  "claude-desktop",
  "copilot-cli",
  "codex",
  "cursor",
  "antigravity",
] as const;

export type ConnectPluginClientId = (typeof CONNECT_PLUGIN_CLIENT_IDS)[number];

/** Whether a setup for the app can deliver plugins. */
export function takesPlugins(
  clientId: string,
): clientId is ConnectPluginClientId {
  return (CONNECT_PLUGIN_CLIENT_IDS as readonly string[]).includes(clientId);
}

/** The plugin build a computer needs: one for Windows, one for the rest. */
export type ConnectPluginPlatform = "windows" | "posix";

export function connectPluginPlatform(
  platform: string | null | undefined,
): ConnectPluginPlatform {
  return platform === "windows" ? "windows" : "posix";
}

/**
 * The gateway a new setup uses: the one the admin set for connections, else
 * the person's default gateway.
 */
export function defaultConnectGatewayId(params: {
  adminDefaultId: string | null | undefined;
  memberDefaultId: string | null | undefined;
}): string | null {
  return params.adminDefaultId ?? params.memberDefaultId ?? null;
}
