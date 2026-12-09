// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { InlineSpawnReturnFields } from "@/types/openappa-inline-spawn-return";
import { recordedCallId } from "./call-id";
import {
  declaredInputSchema,
  declaredToolEntries,
  type ProviderWire,
  providerToolCalls,
} from "./wire";

export type SpawnReturnLabel = {
  trust?: string;
  audience?: string[];
};

/** How a subagent spawn call's child may return. */
export type SpawnReturnDeclaration =
  | { kind: "as_spoken" }
  | { kind: "floor"; label: SpawnReturnLabel }
  | {
      kind: "attested";
      schema: Record<string, unknown>;
      label?: SpawnReturnLabel;
    }
  | { kind: "no_return" }
  | { kind: "deferred" };

export const NO_RETURN_SUBAGENT_COMPLETED =
  "The subagent finished its task (no_return was set, so no answer was returned).";

export function withoutInlineSpawnReturnFields(args: unknown): unknown {
  if (!isPlainRecord(args)) return args;
  if (!hasInlineSpawnReturnField(args)) return args;
  return Object.fromEntries(
    Object.entries(args).filter(
      ([key]) => !INLINE_SPAWN_RETURN_FIELD_SET.has(key),
    ),
  );
}

/**
 * Picks any model-authored `return_mode`, `return_label`, `return_schema`, or
 * `no_return` properties present on a spawn call's arguments before stripping
 * them for the client wire.
 */
export function pickInlineSpawnReturnFields(
  args: Record<string, unknown>,
): InlineSpawnReturnFields | undefined {
  const picked: InlineSpawnReturnFields = {};
  let found = false;
  if (Object.hasOwn(args, "return_mode") && args.return_mode !== undefined) {
    picked.return_mode = args.return_mode;
    found = true;
  }
  if (Object.hasOwn(args, "return_label") && args.return_label !== undefined) {
    picked.return_label = args.return_label;
    found = true;
  }
  if (
    Object.hasOwn(args, "return_schema") &&
    args.return_schema !== undefined
  ) {
    picked.return_schema = args.return_schema;
    found = true;
  }
  if (Object.hasOwn(args, "no_return") && args.no_return !== undefined) {
    picked.no_return = args.no_return;
    found = true;
  }
  return found ? picked : undefined;
}

/**
 * Re-attaches stripped inline spawn return fields onto serialized or parsed
 * tool-call arguments (for example, when packaging a denied spawn notice).
 */
export function withInlineSpawnReturnFields(
  args: unknown,
  fields: InlineSpawnReturnFields | undefined,
): unknown {
  if (!fields) return args;
  if (typeof args === "string") {
    const parsed = parseJsonRecord(args);
    if (!parsed) return args;
    const merged = mergeInlineSpawnReturnFields(parsed, fields);
    return merged === parsed ? args : JSON.stringify(merged);
  }
  if (!isPlainRecord(args)) return args;
  return mergeInlineSpawnReturnFields(args, fields);
}

/**
 * Returns the recorded policy call IDs of native spawn calls in provider-bound
 * history that carry no inline return-contract fields and may have had them
 * stripped when emitted to the client.
 */
export function collectStrippedInlineSpawnCallIds(params: {
  wire: ProviderWire;
  body: unknown;
  isSpawnTool: (
    name: string,
    namespace: string | undefined,
    args: Record<string, unknown>,
  ) => boolean;
}): string[] {
  const ids = new Set<string>();
  for (const call of providerToolCalls({
    wire: params.wire,
    body: params.body,
  })) {
    if (call.kind !== "function" || !call.id) continue;
    const args = call.readArguments();
    if (!args || hasInlineSpawnReturnField(args)) continue;
    if (!params.isSpawnTool(call.name, call.namespace, args)) continue;
    ids.add(recordedCallId(call.id));
  }
  return [...ids];
}

/**
 * Restores stripped `return_mode`, `return_label`, `return_schema`, and
 * `no_return` fields onto replayed spawn tool calls in provider-bound history
 * across all wires.
 */
export function restoreInlineSpawnReturnsOnWire(params: {
  wire: ProviderWire;
  body: unknown;
  isSpawnTool: (
    name: string,
    namespace: string | undefined,
    args: Record<string, unknown>,
  ) => boolean;
  contractsByCallId: ReadonlyMap<string, InlineSpawnReturnFields>;
}): number {
  if (params.contractsByCallId.size === 0) return 0;
  let restored = 0;
  for (const call of providerToolCalls({
    wire: params.wire,
    body: params.body,
  })) {
    if (call.kind !== "function" || !call.id) continue;
    const fields = params.contractsByCallId.get(recordedCallId(call.id));
    if (!fields) continue;
    const args = call.readArguments();
    if (!args || hasInlineSpawnReturnField(args)) continue;
    if (!params.isSpawnTool(call.name, call.namespace, args)) continue;
    const next = mergeInlineSpawnReturnFields(args, fields);
    if (next === args) continue;
    call.writeArguments(next);
    restored++;
  }
  return restored;
}

/**
 * Adds `return_mode`, `return_label`, `return_schema`, and `no_return` to an
 * MCP tool input schema without overwriting any property the tool already
 * defines.
 */
export function advertiseSpawnReturnProperties<
  TSchema extends { properties?: Record<string, unknown> },
>(schema: TSchema): TSchema {
  const existing = isPlainRecord(schema.properties) ? schema.properties : {};
  return {
    ...schema,
    properties: {
      ...SPAWN_RETURN_CONTRACT_PROPERTIES,
      ...existing,
    },
  };
}

/**
 * Augments every declared subagent spawn tool in a provider-bound request body
 * with optional `return_mode`, `return_label`, `return_schema`, and `no_return`
 * parameters. Clears OpenAI `strict: true` on augmented declarations so
 * optional properties and open `return_schema` objects are accepted by every
 * provider wire.
 */
export function advertiseSpawnReturnContractsOnWire(params: {
  body: unknown;
  isSpawnTool: (name: string, namespace?: string) => boolean;
  isFanOutSpawnTool?: (name: string, namespace?: string) => boolean;
}): number {
  let updated = 0;
  for (const entry of declaredToolEntries(params.body)) {
    // OpenAI's Responses backend reserves `collaboration.*` tools (such as
    // `collaboration.spawn_agent`) with a fixed server-enforced schema and
    // rejects requests that alter their parameters.
    if (entry.namespace === "collaboration") continue;
    if (!entry.name || !params.isSpawnTool(entry.name, entry.namespace)) {
      continue;
    }
    const fanOut =
      params.isFanOutSpawnTool?.(entry.name, entry.namespace) === true;
    const schema = declaredInputSchema(entry.tool);
    if (!schema) continue;
    if (schema.type === undefined) {
      schema.type = "object";
    }
    const existing = isPlainRecord(schema.properties) ? schema.properties : {};
    let added = false;
    const nextProperties: Record<string, unknown> = { ...existing };
    for (const [key, definition] of Object.entries(
      SPAWN_RETURN_CONTRACT_PROPERTIES,
    )) {
      if (fanOut && key === "return_schema") continue;
      if (!Object.hasOwn(nextProperties, key)) {
        nextProperties[key] = definition;
        added = true;
      }
    }
    if (!added) continue;
    schema.properties = nextProperties;
    if (entry.holder && entry.holder.strict === true) {
      entry.holder.strict = false;
    }
    const toolRecord = isPlainRecord(entry.tool) ? entry.tool : undefined;
    if (toolRecord && toolRecord.strict === true) {
      toolRecord.strict = false;
    }
    updated++;
  }
  return updated;
}

/**
 * Parses and strips inline `return_mode`, `return_label`, `return_schema`, and
 * `no_return` fields from a spawn call's arguments before native client
 * validation, runtime proof signing, or client execution.
 */
export function extractInlineSpawnReturn(
  args: Record<string, unknown>,
  options?: { fanOut?: boolean },
): ExtractedInlineSpawnReturn {
  const hasReturnMode = Object.hasOwn(args, "return_mode");
  const hasReturnLabel = Object.hasOwn(args, "return_label");
  const hasReturnSchema = Object.hasOwn(args, "return_schema");
  const hasNoReturn = Object.hasOwn(args, "no_return");

  if (!hasReturnMode && !hasReturnLabel && !hasReturnSchema && !hasNoReturn) {
    return { kind: "absent", strippedArgs: args, changed: false };
  }

  const strippedArgs = Object.fromEntries(
    Object.entries(args).filter(
      ([key]) => !INLINE_SPAWN_RETURN_FIELD_SET.has(key),
    ),
  );

  const rawMode = args.return_mode;
  const rawLabel = args.return_label;
  const rawSchema = args.return_schema;
  const rawNoReturn = args.no_return;

  let parsedMode: "deferred" | "as_spoken" | "no_return" | undefined;
  if (rawMode !== undefined && rawMode !== null) {
    if (
      rawMode !== "deferred" &&
      rawMode !== "as_spoken" &&
      rawMode !== "no_return"
    ) {
      return {
        kind: "invalid",
        message:
          '[appa] Invalid spawn return contract: `return_mode` must be `"deferred"`, `"as_spoken"`, or `"no_return"`.',
      };
    }
    parsedMode = rawMode;
  }

  if (
    rawNoReturn !== undefined &&
    rawNoReturn !== null &&
    typeof rawNoReturn !== "boolean"
  ) {
    return {
      kind: "invalid",
      message:
        "[appa] Invalid spawn return contract: `no_return` must be a boolean.",
    };
  }
  if (parsedMode === "no_return" && rawNoReturn === false) {
    return {
      kind: "invalid",
      message:
        '[appa] Invalid spawn return contract: `return_mode: "no_return"` conflicts with `no_return: false`.',
    };
  }
  const noReturn = rawNoReturn === true || parsedMode === "no_return";

  if (
    parsedMode === "deferred" &&
    (rawLabel != null || rawSchema != null || rawNoReturn === true)
  ) {
    return {
      kind: "invalid",
      message:
        '[appa] Invalid spawn return contract: `return_mode: "deferred"` cannot be combined with `return_label`, `return_schema`, or `no_return: true`.',
    };
  }

  if (noReturn && (rawLabel != null || rawSchema != null)) {
    return {
      kind: "invalid",
      message:
        "[appa] Invalid spawn return contract: `no_return: true` cannot be combined with `return_label` or `return_schema`. Omit `return_label` and `return_schema` for a no-return subagent, or omit `no_return`.",
    };
  }

  let parsedLabel: SpawnReturnLabel | undefined;
  let labelSpecified = false;
  if (rawLabel !== undefined && rawLabel !== null) {
    if (!isPlainRecord(rawLabel)) {
      return {
        kind: "invalid",
        message:
          "[appa] Invalid spawn return contract: `return_label` must be an object with optional `trust` (string) and `audience` (array of strings).",
      };
    }
    const unknownKeys = Object.keys(rawLabel).filter(
      (key) => key !== "trust" && key !== "audience",
    );
    if (unknownKeys.length > 0) {
      return {
        kind: "invalid",
        message: `[appa] Invalid spawn return contract: \`return_label\` accepts only \`trust\` and \`audience\` (unexpected: ${unknownKeys.map((k) => `\`${k}\``).join(", ")}).`,
      };
    }
    const nextLabel: SpawnReturnLabel = {};
    if (rawLabel.trust !== undefined && rawLabel.trust !== null) {
      if (
        typeof rawLabel.trust !== "string" ||
        rawLabel.trust.trim().length === 0
      ) {
        return {
          kind: "invalid",
          message:
            "[appa] Invalid spawn return contract: `return_label.trust` must be a non-empty string.",
        };
      }
      nextLabel.trust = rawLabel.trust.trim();
    }
    if (rawLabel.audience !== undefined && rawLabel.audience !== null) {
      if (
        !Array.isArray(rawLabel.audience) ||
        rawLabel.audience.some(
          (item) => typeof item !== "string" || item.trim().length === 0,
        )
      ) {
        return {
          kind: "invalid",
          message:
            "[appa] Invalid spawn return contract: `return_label.audience` must be an array of non-empty strings.",
        };
      }
      nextLabel.audience = rawLabel.audience.map((item: string) => item.trim());
    }
    parsedLabel = nextLabel;
    labelSpecified = true;
  }

  let parsedSchema: Record<string, unknown> | undefined;
  if (rawSchema !== undefined && rawSchema !== null) {
    if (options?.fanOut) {
      return {
        kind: "invalid",
        message:
          "[appa] Invalid spawn return contract: `return_schema` is not supported on fan-out spawns (`Workflow` / `AgentSwarm`). Use `return_mode`, `return_label`, or `no_return`, or omit them for deferred return mode.",
      };
    }
    if (!isPlainRecord(rawSchema)) {
      return {
        kind: "invalid",
        message:
          "[appa] Invalid spawn return contract: `return_schema` must be a JSON Schema object.",
      };
    }
    parsedSchema = rawSchema;
  }

  if (parsedMode === "as_spoken") {
    const hasNonEmptyLabel =
      parsedLabel !== undefined &&
      (parsedLabel.trust !== undefined || parsedLabel.audience !== undefined);
    if (
      hasNonEmptyLabel ||
      parsedSchema !== undefined ||
      rawNoReturn === true
    ) {
      return {
        kind: "invalid",
        message:
          '[appa] Invalid spawn return contract: `return_mode: "as_spoken"` cannot be combined with a non-empty `return_label`, `return_schema`, or `no_return: true`.',
      };
    }
    return {
      kind: "valid",
      declaration: { kind: "as_spoken" },
      strippedArgs,
      changed: true,
    };
  }

  if (parsedMode === "deferred") {
    return {
      kind: "valid",
      declaration: { kind: "deferred" },
      strippedArgs,
      changed: true,
    };
  }

  if (noReturn) {
    return {
      kind: "valid",
      declaration: { kind: "no_return" },
      strippedArgs,
      changed: true,
    };
  }

  if (parsedSchema) {
    const hasNonEmptyLabel =
      parsedLabel !== undefined &&
      (parsedLabel.trust !== undefined || parsedLabel.audience !== undefined);
    return {
      kind: "valid",
      declaration: {
        kind: "attested",
        schema: parsedSchema,
        ...(hasNonEmptyLabel ? { label: parsedLabel } : {}),
      },
      strippedArgs,
      changed: true,
    };
  }

  if (labelSpecified && parsedLabel) {
    const hasNonEmptyLabel =
      parsedLabel.trust !== undefined || parsedLabel.audience !== undefined;
    return {
      kind: "valid",
      declaration: hasNonEmptyLabel
        ? { kind: "floor", label: parsedLabel }
        : { kind: "as_spoken" },
      strippedArgs,
      changed: true,
    };
  }

  return { kind: "absent", strippedArgs, changed: true };
}

// ===

type ExtractedInlineSpawnReturn =
  | {
      kind: "absent";
      strippedArgs: Record<string, unknown>;
      changed: boolean;
    }
  | {
      kind: "valid";
      declaration: SpawnReturnDeclaration;
      strippedArgs: Record<string, unknown>;
      changed: true;
    }
  | {
      kind: "invalid";
      message: string;
    };

const RETURN_MODE_DESCRIPTION =
  'Optional Guardrails subagent return mode. Omit to use "deferred" (the default: the subagent runs under its own limits, and if its answer would narrow this session\'s label, you receive an Accept/Discard choice before it enters this session). Pass "as_spoken" to hold the subagent to this session\'s current label floor up front, or "no_return" to take no answer back.';

const RETURN_LABEL_DESCRIPTION =
  "Optional Guardrails return floor ({ trust, audience }) to pin up front when the subagent must return lower-trust or narrower-audience data directly without a deferred Accept/Discard prompt (or pass `{}` to hold the subagent to this session's current label as-spoken). Omit to use deferred return mode by default.";

const RETURN_SCHEMA_DESCRIPTION =
  "Optional. When you need structured facts back rather than prose, the JSON Schema the subagent's final answer must match. A match returns at your own trust, even when the subagent read untrusted data. Root: an object whose `properties` are all listed in `required`. Every leaf must be bounded: boolean; integer with `minimum` and `maximum`; number with `minimum`, `maximum` and `multipleOf` 10^-k; string with `enum`, `const` or `format`; array with `items` and `maxItems`. No free strings, optional fields, `additionalProperties` or combinators. Declare it before the subagent reads anything; omit it for a prose answer.";

const NO_RETURN_DESCRIPTION =
  "Optional. Set true when the subagent performs side effects or unbounded inspection and must return nothing (an empty final message), so its reads do not narrow this session.";

const SPAWN_RETURN_CONTRACT_PROPERTIES = {
  return_mode: {
    type: "string",
    enum: ["deferred", "as_spoken", "no_return"],
    description: RETURN_MODE_DESCRIPTION,
  },
  return_label: {
    type: "object",
    description: RETURN_LABEL_DESCRIPTION,
    properties: {
      trust: {
        type: "string",
        description:
          "Lowest trust rank this session accepts from the subagent's return.",
      },
      audience: {
        type: "array",
        items: { type: "string" },
        description:
          "Audience groups this session accepts on the subagent's return.",
      },
    },
    additionalProperties: false,
  },
  return_schema: {
    type: "object",
    description: RETURN_SCHEMA_DESCRIPTION,
  },
  no_return: {
    type: "boolean",
    description: NO_RETURN_DESCRIPTION,
  },
} as const;

const INLINE_SPAWN_RETURN_FIELD_NAMES = [
  "return_mode",
  "return_label",
  "return_schema",
  "no_return",
] as const;

const INLINE_SPAWN_RETURN_FIELD_SET: ReadonlySet<string> = new Set(
  INLINE_SPAWN_RETURN_FIELD_NAMES,
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseJsonRecord(value: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(value);
    return isPlainRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function hasInlineSpawnReturnField(args: Record<string, unknown>): boolean {
  return INLINE_SPAWN_RETURN_FIELD_NAMES.some((field) =>
    Object.hasOwn(args, field),
  );
}

function mergeInlineSpawnReturnFields(
  args: Record<string, unknown>,
  fields: InlineSpawnReturnFields,
): Record<string, unknown> {
  let added = false;
  const next: Record<string, unknown> = { ...args };
  for (const key of INLINE_SPAWN_RETURN_FIELD_NAMES) {
    if (
      !Object.hasOwn(next, key) &&
      Object.hasOwn(fields, key) &&
      fields[key] !== undefined
    ) {
      next[key] = fields[key];
      added = true;
    }
  }
  return added ? next : args;
}
