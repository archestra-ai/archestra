/**
 * The built-in environment's key: it has no row, and so no id of its own. Its
 * policy is the policy itself, which every other environment follows, so no
 * level of the policy is stored under this key and no MCP server is told
 * apart by it: its servers are ruled under their plain names.
 */
export const DEFAULT_ENVIRONMENT_KEY = "default";

/**
 * An environment's key: its id, which stays the same when it is renamed, or
 * `default` for the built-in environment. A named environment's key is in
 * the names OpenAPPA tells its MCP servers apart by, and is what its own
 * level of the policy is stored under. A key is a namespace segment OpenAPPA
 * accepts, and never holds a `.`.
 */
export function environmentKey(
  environmentId: string | null | undefined,
): string {
  return environmentId ? environmentId.toLowerCase() : DEFAULT_ENVIRONMENT_KEY;
}

/** The environment a key names: its id, or null for the built-in one. */
export function environmentIdOf(key: string): string | null {
  return key === DEFAULT_ENVIRONMENT_KEY ? null : key;
}
