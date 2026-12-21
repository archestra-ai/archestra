/**
 * Which provider hosts the HTTPS proxy opens, and where each request on them
 * goes.
 *
 * A client such as Claude Code that is pointed at the proxy with HTTPS_PROXY
 * still believes it talks to the provider itself. On an opened host, the
 * inference calls go to the LLM Proxy's own route for that provider, so they
 * are authenticated, logged and checked like any other proxy call. Every other
 * request on the host is relayed to the provider unchanged. Every host that is
 * not opened is tunnelled without being read.
 *
 * The cloud providers' hosts (Amazon Bedrock, Microsoft Foundry, Google
 * Vertex AI) are opened, not api.anthropic.com: a client
 * with an Anthropic API key also uses the key for Anthropic's own account
 * endpoints, which an Archestra key cannot answer, so it reaches Anthropic
 * through a tunnel, as if the proxy were not there.
 */

export type InterceptedRoute =
  | {
      kind: "llm-proxy";
      /** Origin-form URL on the LLM Proxy, query string kept. */
      url: string;
      /** Header renames the LLM Proxy route needs, from → to. */
      renameHeaders?: Readonly<Record<string, string>>;
      /**
       * A Vertex AI call, whose body must be reshaped into the Anthropic
       * format and whose credential is the proxy's own (see index.ts).
       */
      vertex?: { model: string | null; stream: boolean };
    }
  | { kind: "origin" };

type InterceptedHost = "bedrock" | "foundry" | "vertex";

const BEDROCK_RUNTIME_HOST =
  /^bedrock-runtime(?:-fips)?\.[a-z0-9-]+\.amazonaws\.com$/;
const FOUNDRY_HOST = /^[a-z0-9][a-z0-9-]*\.services\.ai\.azure\.com$/;
const VERTEX_HOST = /^(?:[a-z0-9-]+-)?aiplatform\.googleapis\.com$/;
/** Claude on Vertex AI: `…/publishers/anthropic/models/<model>:<method>`. */
const VERTEX_ANTHROPIC_PATH =
  /^\/v1(?:beta1)?\/projects\/[^/]+\/locations\/[^/]+\/publishers\/anthropic\/models\/([^/:]+):(rawPredict|streamRawPredict)$/;
const BEDROCK_MODEL_PATH =
  /^\/model\/[^/]+\/(?:invoke|invoke-with-response-stream|converse|converse-stream)$/;

/** The provider whose host this is, when the proxy opens it. */
function interceptedHost(hostname: string): InterceptedHost | null {
  const host = hostname.toLowerCase();
  if (BEDROCK_RUNTIME_HOST.test(host)) return "bedrock";
  if (FOUNDRY_HOST.test(host)) return "foundry";
  if (VERTEX_HOST.test(host)) return "vertex";
  return null;
}

/** Whether a CONNECT to this host and port is opened rather than tunnelled. */
export function isInterceptedHost(hostname: string, port: number): boolean {
  return port === 443 && interceptedHost(hostname) !== null;
}

/** Where a request on an opened host goes. */
export function resolveInterceptedRoute(params: {
  hostname: string;
  method: string;
  url: string;
}): InterceptedRoute {
  const provider = interceptedHost(params.hostname);
  if (!provider || params.method.toUpperCase() !== "POST") {
    return { kind: "origin" };
  }
  const queryAt = params.url.indexOf("?");
  const path = queryAt === -1 ? params.url : params.url.slice(0, queryAt);
  const query = queryAt === -1 ? "" : params.url.slice(queryAt);

  switch (provider) {
    case "bedrock":
      return BEDROCK_MODEL_PATH.test(path)
        ? { kind: "llm-proxy", url: `/v1/bedrock${path}${query}` }
        : { kind: "origin" };
    case "foundry": {
      // Foundry serves Claude in the Anthropic format under /anthropic, and
      // its SDK sends the key as `api-key`, which the Anthropic route reads
      // as `x-api-key`.
      const anthropicPath = path.startsWith("/anthropic/")
        ? path.slice("/anthropic".length)
        : null;
      return anthropicPath && isMessagesPath(anthropicPath)
        ? {
            kind: "llm-proxy",
            url: `/v1/anthropic${anthropicPath}${query}`,
            renameHeaders: { "api-key": "x-api-key" },
          }
        : { kind: "origin" };
    }
    case "vertex":
      return vertexRoute(path);
  }
}

/**
 * Vertex AI serves Claude in the Anthropic format, except that the model is
 * in the URL, the API version is in the body and the method says whether to
 * stream. Token counting is the model `count-tokens`, with the model in the
 * body. Query strings are Vertex's own and are not passed on.
 */
function vertexRoute(path: string): InterceptedRoute {
  const match = path.match(VERTEX_ANTHROPIC_PATH);
  if (!match) return { kind: "origin" };
  const [, model, method] = match;
  if (model === "count-tokens") {
    return method === "rawPredict"
      ? {
          kind: "llm-proxy",
          url: "/v1/anthropic/v1/messages/count_tokens",
          vertex: { model: null, stream: false },
        }
      : { kind: "origin" };
  }
  return {
    kind: "llm-proxy",
    url: "/v1/anthropic/v1/messages",
    vertex: {
      model: safeDecode(model),
      stream: method === "streamRawPredict",
    },
  };
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function isMessagesPath(path: string): boolean {
  return path === "/v1/messages" || path === "/v1/messages/count_tokens";
}
