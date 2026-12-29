import type { InternalMcpCatalog } from "@/types";
import {
  assertInstallValuesSecure,
  assertUserConfigValuesSecure,
  normalizeInstallEnvKey,
} from "./install-value-security";

/** The values an install supplies, by environment key and user config key. */
export type InstallValues = {
  environmentValues?: Record<string, string>;
  userConfigValues?: Record<string, string>;
};

/**
 * An MCP server's environment, without a word about how the runtime delivers
 * it. A secret is named only: its bytes come from the server's secret data, so
 * a runtime can hand them over by reference.
 */
type ContainerEnvironment = {
  variables: Array<
    | { kind: "plain"; name: string; value: string }
    | { kind: "secret"; name: string }
  >;
  /** Secrets the server reads from the file /secrets/<key>, not from its environment. */
  secretFiles: Array<{ key: string }>;
};

/**
 * Resolves the catalog's environment and the install's values into the
 * container's environment, and throws when an install value is not allowed.
 *
 * Quotes around a plain value are dropped: people often type them as
 * delimiters. A secret keeps its bytes as they are.
 */
export function resolveContainerEnvironment({
  catalogItem,
  environmentValues,
  userConfigValues,
}: InstallValues & {
  catalogItem?: InternalMcpCatalog | null;
}): ContainerEnvironment {
  const envMap = new Map<string, string>();
  const secretEnvVars = new Set<string>();
  const secretFileKeys = new Set<string>();

  if (catalogItem?.localConfig?.environment) {
    for (const envDef of catalogItem.localConfig.environment) {
      if (envDef.promptOnInstallation) {
        const installValue = environmentValues?.[envDef.key];
        if (installValue !== undefined) {
          assertInstallValuesSecure({ [envDef.key]: String(installValue) });
        }
      }

      if (envDef.type === "secret") {
        secretEnvVars.add(envDef.key);
        // Only a secret can be delivered as a file.
        if (envDef.mounted) {
          secretFileKeys.add(envDef.key);
        }
      }

      // Values may be booleans/numbers at runtime despite type annotations, so we convert to string
      let value: string | undefined;
      if (envDef.promptOnInstallation || envDef.credentialId) {
        // Value supplied via the install request (install-time input) —
        // read from environmentValues.
        const rawValue = environmentValues?.[envDef.key];
        value = rawValue != null ? String(rawValue) : undefined;
      } else {
        // Static value from catalog - get from envDef.value
        value = envDef.value != null ? String(envDef.value) : undefined;

        // Interpolate ${user_config.xxx} placeholders with actual values
        // Use environmentValues first (for internal catalog), fallback to userConfigValues (for external catalog)
        if (value && (environmentValues || userConfigValues)) {
          value = value.replace(USER_CONFIG_PLACEHOLDER, (match, configKey) => {
            const configValue =
              environmentValues?.[configKey] ?? userConfigValues?.[configKey];
            return configValue != null ? String(configValue) : match;
          });
        }
      }
      // A secret is kept even without a value: it is decided below whether it
      // is delivered at all.
      if (value || envDef.type === "secret") {
        envMap.set(envDef.key, value || "");
      }
    }
  } else if (environmentValues) {
    // Fallback: If no catalog item but environmentValues provided,
    // process them directly (backward compatibility for tests and direct usage)
    for (const [key, value] of Object.entries(environmentValues)) {
      envMap.set(key, value != null ? String(value) : "");
    }
  }

  if (userConfigValues) {
    addUserConfigValues({ envMap, catalogItem, userConfigValues });
  }

  const variables: ContainerEnvironment["variables"] = [];
  const secretFiles: ContainerEnvironment["secretFiles"] = [];
  for (const [key, value] of envMap) {
    if (secretFileKeys.has(key)) {
      if (value.trim() !== "") secretFiles.push({ key });
    } else if (secretEnvVars.has(key)) {
      // An empty secret has no bytes to deliver, so the variable is left out.
      if (value.trim() !== "") variables.push({ kind: "secret", name: key });
    } else {
      variables.push({ kind: "plain", name: key, value: stripQuotes(value) });
    }
  }
  return { variables, secretFiles };
}

/**
 * Points a localhost URL at the machine Archestra runs on, for a server in a
 * container on that machine. Assumes Docker Desktop's name for the host.
 */
export function rewriteLocalhostUrl(value: string): string {
  if (!URL.canParse(value)) return value;
  const url = new URL(value);
  const isHttp = url.protocol === "http:" || url.protocol === "https:";
  if (!isHttp || !["localhost", "127.0.0.1", "::1"].includes(url.hostname)) {
    return value;
  }
  url.hostname = "host.docker.internal";
  return url.toString();
}

/**
 * Fills ${user_config.xxx} placeholders in the server's arguments. An empty
 * value leaves the placeholder, unlike in the environment.
 */
export function interpolateArguments(
  args: string[],
  { environmentValues, userConfigValues }: InstallValues,
): string[] {
  if (!environmentValues && !userConfigValues) return [...args];
  return args.map((arg) =>
    arg.replace(
      USER_CONFIG_PLACEHOLDER,
      (match, configKey) =>
        environmentValues?.[configKey] ||
        userConfigValues?.[configKey] ||
        match,
    ),
  );
}

// =============================================================================
// Internal helpers
// =============================================================================

const USER_CONFIG_PLACEHOLDER = /\$\{user_config\.([^}]+)\}/g;

function addUserConfigValues({
  envMap,
  catalogItem,
  userConfigValues,
}: {
  envMap: Map<string, string>;
  catalogItem?: InternalMcpCatalog | null;
  userConfigValues: Record<string, string>;
}): void {
  const seenUserEnvKeys = new Set<string>();
  for (const [key, value] of Object.entries(userConfigValues)) {
    const envKey = normalizeInstallEnvKey(key);
    if (catalogItem) {
      const fieldConfig = catalogItem.userConfig?.[key];
      if (
        !fieldConfig ||
        (fieldConfig.headerName && fieldConfig.promptOnInstallation === false)
      ) {
        throw new Error(`${key} is not declared for installation`);
      }
    }
    assertUserConfigValuesSecure({ [key]: value != null ? String(value) : "" });
    if (catalogItem) {
      const conflictsWithAdminValue =
        catalogItem.localConfig?.environment?.some(
          (envDef) =>
            (!envDef.promptOnInstallation || envDef.credentialId) &&
            normalizeInstallEnvKey(envDef.key) === envKey,
        );
      if (conflictsWithAdminValue) {
        throw new Error(
          `${key} conflicts with an admin-fixed environment variable`,
        );
      }
      if (seenUserEnvKeys.has(envKey)) {
        throw new Error(
          `${key} conflicts with another user config key after normalization`,
        );
      }
    }
    seenUserEnvKeys.add(envKey);
    envMap.set(envKey, value != null ? String(value) : "");
  }
}

/** Drops one pair of matching quotes; a lone quote character stays. */
function stripQuotes(value: string): string {
  if (
    value.length > 1 &&
    ((value.startsWith("'") && value.endsWith("'")) ||
      (value.startsWith('"') && value.endsWith('"')))
  ) {
    return value.slice(1, -1);
  }
  return value;
}
