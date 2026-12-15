import {
  ENVIRONMENT_VALIDATIONS_FOLDER,
  ENVIRONMENTS_FOLDER,
} from "@/openappa/environment-folders";
import { serverIdentity } from "@/openappa/environment-identities";
import { DEFAULT_ENVIRONMENT_KEY } from "@/openappa/environment-key";

/**
 * Whose validation a file is, and how it is replayed.
 *
 * Every validation belongs to one environment and runs there alone. A file
 * directly in the validations' folder is the built-in environment's: it is
 * replayed once, exactly as written, so its calls are ruled as that
 * environment's servers' are, by the policy itself. This is where every
 * validation written before environments had policies of their own sits, and
 * they keep meaning what they meant.
 *
 * A named environment's validations are kept with its policy: in `traces/`
 * inside the environment's policy folder under Git sync, which is found by
 * the id in its manifest and never by its name, and under
 * `environments/<environment id>/traces/` without Git sync. Such a file is
 * replayed once, with its calls made as that environment's servers. Every
 * reader tells a file's environment by that id, so a rename changes nothing
 * a validation means.
 */

/**
 * Where a named environment's validations are saved without Git sync: under
 * its key, which is its id.
 */
export function localValidationFolder(environmentKey: string): string {
  return `${ENVIRONMENTS_FOLDER}/${environmentKey}/${ENVIRONMENT_VALIDATIONS_FOLDER}`;
}

/**
 * Whose validation a path is: a named environment's, when it sits directly
 * in that environment's folder, or the built-in environment's (`environment:
 * null`). Under Git sync the built-in environment's sit directly in the
 * validations' directory. Without it they are saved under any path outside
 * `environments/`, as they always were. `error` says why a path is neither:
 * its author meant an environment, and none can be told.
 */
export function validationPlace(params: {
  path: string;
  source: "local" | "github";
  /** The validations' directory. */
  directory: string;
  /**
   * Each environment's folder, as the collection lists them. The built-in
   * environment's entry gives its name; its files are told by the rule above.
   */
  environments: ReadonlyArray<{
    environment: string;
    folder: string;
    name?: string;
  }>;
  /** Why the environments' folders could not be read, when they could not. */
  environmentsError?: string | null;
}): { environment: string | null } | { error: string } {
  const { path, directory } = params;
  const named = params.environments.filter(
    ({ environment }) => environment !== DEFAULT_ENVIRONMENT_KEY,
  );
  const kept = named.find(({ folder }) => isDirectlyIn({ path, folder }));
  if (kept) return { environment: kept.environment };
  if (
    params.source === "github"
      ? isDirectlyIn({ path, folder: directory })
      : !path.startsWith(`${ENVIRONMENTS_FOLDER}/`)
  )
    return { environment: null };
  if (params.environmentsError) return { error: params.environmentsError };
  const builtIn = params.environments.find(
    ({ environment }) => environment === DEFAULT_ENVIRONMENT_KEY,
  )?.name;
  const folders = named.map(({ folder }) => folder);
  return {
    error: `${path} is in no folder validations are kept in. ${builtIn ? `${builtIn}'s` : "The built-in environment's"} validations sit ${params.source === "github" ? `directly in ${directory}` : `outside ${ENVIRONMENTS_FOLDER}/`}${folders.length > 0 ? `, and another environment's directly in its own folder: ${folders.join(", ")}` : ""}.`,
  };
}

/**
 * A named environment's validation as it is replayed: its text with its
 * calls made by that environment's servers. Each `mcp/<server>/<tool>` call
 * names the server's identity in that environment where the composed policy
 * binds it. A call to a server the environment does not have is ruled as it
 * is written, as an agent's call to it would be. Only call lines change, so
 * every line keeps its number. The built-in environment's validation is
 * replayed as written instead: its servers are ruled under their plain names.
 */
export function environmentCalls(params: {
  content: string;
  environmentKey: string;
  bound: ReadonlySet<string>;
}): string {
  if (params.bound.size === 0) return params.content;
  // Lines as the trace parser reads them: split at each line feed, and
  // nowhere else.
  return params.content
    .split("\n")
    .map((line) =>
      line.replace(
        CALL_LINE,
        (start: string, indent: string, prefix: string) => {
          const identity = serverIdentity({
            prefix,
            environmentKey: params.environmentKey,
          });
          return params.bound.has(identity)
            ? `${indent}mcp/${identity}/`
            : start;
        },
      ),
    )
    .join("\n");
}

// ===

/** Whether `path` is a file directly in `folder`. */
function isDirectlyIn(params: { path: string; folder: string }): boolean {
  const prefix = `${params.folder}/`;
  if (!params.path.startsWith(prefix)) return false;
  const name = params.path.slice(prefix.length);
  return name !== "" && !name.includes("/");
}

/**
 * The start of a call to an MCP server's tool, up to the tool's name: a line
 * that opens the call's arguments, after any white space the trace parser
 * trims (Unicode's, which is not quite what `\s` matches). An argument's line
 * starts with its name, never with a tool's. A server's own name holds no
 * `.`, so a call that names an identity already is bound to nothing more and
 * stays as written.
 */
const CALL_LINE =
  /^([\t\v\f\r \u0085\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]*)mcp\/([^/{]+)\/(?=[^/{]+\{)/;
