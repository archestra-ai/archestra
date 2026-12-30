/**
 * A2A protocol extensions this server implements.
 *
 * A2A v1.0 defines no field for child tasks, tool progress or usage. Its
 * sanctioned route for such data is an extension: the agent card declares it
 * under `capabilities.extensions`, a client activates it per request with the
 * `A2A-Extensions` header, and the data travels in the `metadata` map of the
 * core objects under the extension's URI. All extensions here are data-only,
 * so none is `required`, and each stays inactive until a client asks for it.
 */

import { A2A_RUNTIME_SELECTION_EXTENSION_URI } from "@/agents/a2a/a2a-protocol";

/** Child runs a task delegated to, and the task a follow-up answers. */
export const A2A_DELEGATED_RUNS_EXTENSION_URI =
  "https://archestra.ai/a2a/extensions/delegated-runs/v1";

/** Tool and delegation progress events on the task's stream. */
export const A2A_ACTIVITY_EXTENSION_URI =
  "https://archestra.ai/a2a/extensions/activity/v1";

/** Token, cost and tool-call totals of a task and the runs it delegated to. */
export const A2A_USAGE_EXTENSION_URI =
  "https://archestra.ai/a2a/extensions/usage/v1";

/** Lets a message pick one of the agent's named runtimes for its run. */
export { A2A_RUNTIME_SELECTION_EXTENSION_URI };

/** Request header that activates extensions, and response header that echoes them. */
export const A2A_EXTENSIONS_HEADER = "a2a-extensions";

const SUPPORTED_EXTENSIONS: ReadonlyArray<{
  uri: string;
  description: string;
}> = [
  {
    uri: A2A_DELEGATED_RUNS_EXTENSION_URI,
    description:
      "Adds the runs a task delegated to other agents to the task's metadata, each with the task ID to fetch or subscribe to, and marks a follow-up task with the run whose result it delivers.",
  },
  {
    uri: A2A_ACTIVITY_EXTENSION_URI,
    description:
      "Adds tool and delegation progress events to the task's stream as status updates. An event names the tool and its category, never its arguments or output.",
  },
  {
    uri: A2A_USAGE_EXTENSION_URI,
    description:
      "Adds token, cost, model request and tool-call totals to the task's metadata, for the task and the runs it delegated to, with each agent's share.",
  },
  {
    uri: A2A_RUNTIME_SELECTION_EXTENSION_URI,
    description:
      "Lets a message name one of the agent's runtimes for its run, in the message's metadata.",
  },
];

/** The extensions as an agent card declares them. */
export function buildA2AAgentCardExtensions() {
  return SUPPORTED_EXTENSIONS.map(({ uri, description }) => ({
    uri,
    description,
    required: false,
  }));
}

/**
 * The supported extensions a request activates, in card order. The header is a
 * comma-separated list of URIs. A URI this server does not implement is
 * ignored, as the specification asks: the response header tells the client
 * which ones took effect.
 */
export function resolveActivatedA2AExtensions(
  header: string | string[] | undefined,
): A2AActivatedExtensions {
  const requested = new Set(
    (Array.isArray(header) ? header : [header ?? ""])
      .flatMap((value) => value.split(","))
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
  );
  return new Set(
    SUPPORTED_EXTENSIONS.map(({ uri }) => uri).filter((uri) =>
      requested.has(uri),
    ),
  );
}

/** URIs of the extensions active for one request. */
export type A2AActivatedExtensions = ReadonlySet<string>;
