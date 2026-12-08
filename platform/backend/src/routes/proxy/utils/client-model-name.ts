/**
 * Answer a model pool's caller with the name it asked for.
 *
 * A client that calls a pool by its name (`acme/coder`) must not learn which
 * member served it: the pool is how an organization keeps the model behind a
 * name its own business. Provider responses carry the member's real model, so
 * the proxy swaps it for the pool's name on the way out. Logs, costs and
 * telemetry keep the real model; only what reaches the client changes.
 *
 * The fields are each wire's model field: `model` (OpenAI chat and Responses,
 * Anthropic), `modelVersion` (Gemini), and the envelopes streams nest them in
 * (`message` in Anthropic's `message_start`, `response` in Responses events).
 */

const NESTED_ENVELOPES = ["message", "response"] as const;

/** The response, or chunk, with its model fields set to `name`. */
export function withClientModelName<T>(value: T, name: string): T {
  if (!isRecord(value)) return value;
  let result: Record<string, unknown> = value;
  const set = (key: string, next: unknown) => {
    if (result === value) result = { ...value };
    result[key] = next;
  };
  if (typeof value.model === "string" && value.model !== name)
    set("model", name);
  if (typeof value.modelVersion === "string" && value.modelVersion !== name)
    set("modelVersion", name);
  for (const key of NESTED_ENVELOPES) {
    const nested = value[key];
    if (!isRecord(nested)) continue;
    const renamed = withClientModelName(nested, name);
    if (renamed !== nested) set(key, renamed);
  }
  return result as T;
}

/**
 * The same for server-sent events text: each `data:` line holding JSON with a
 * model field is rewritten, every other line passes through untouched. A
 * frame that isn't whole JSON is left as it is rather than broken.
 */
export function withClientModelNameInSse(data: string, name: string): string {
  if (!data.includes('"model')) return data;
  return data
    .split("\n")
    .map((line) => {
      if (!line.startsWith("data:") || !line.includes('"model')) return line;
      const payload = line.slice(5).trimStart();
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return line;
      }
      const renamed = withClientModelName(parsed, name);
      return renamed === parsed ? line : `data: ${JSON.stringify(renamed)}`;
    })
    .join("\n");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
