/**
 * `processed_request` is the request as the proxy forwarded it, after its own
 * changes: a model swap, a filtered tool list, an injected system message.
 * Those changes are small next to a request that runs to megabytes, so a full
 * second copy is mostly a duplicate. It is stored instead as a marker that
 * rebuilds it from `request`: {@link SAME_AS_REQUEST} when nothing changed,
 * else a patch from the request. Every read rebuilds it.
 *
 * NULL keeps its meaning: the request was never forwarded.
 *
 * Both functions run in the content funnel (./audit-rows): the write path
 * before encryption, the read paths after decryption. They work on the values
 * as stored, after delta encoding, so a marker always rebuilds exactly the
 * stored processed request from the stored request beside it. A write keeps
 * the full copy when a patch would not be much smaller, or when rebuilding
 * from the patch does not give back the same JSON.
 */

/**
 * Write path: replace the row's processed request with a marker when one
 * rebuilds it from the row's request, in place.
 */
export function storeProcessedRequestCompactly<T extends object>(row: T): T {
  const target = row as Record<string, unknown>;
  for (const [requestKey, processedKey] of COLUMN_PAIRS) {
    if (!(requestKey in target) || !(processedKey in target)) continue;
    const marker = markerFor(target[requestKey], target[processedKey]);
    if (marker) target[processedKey] = marker;
  }
  return row;
}

/**
 * Read path: rebuild the processed request where a marker stands, in place.
 * Every read of `processed_request` also selects `request`; one that did not,
 * or whose request no longer fits the patch, gets NULL rather than the marker.
 */
export function restoreProcessedRequest<T extends object>(row: T): T {
  const target = row as Record<string, unknown>;
  for (const [requestKey, processedKey] of COLUMN_PAIRS) {
    const stored = target[processedKey];
    const same = isMarker(stored, SAME_KEY);
    const patched = isMarker(stored, DIFF_KEY);
    if (!same && !patched) continue;
    if (!(requestKey in target)) {
      target[processedKey] = null;
      continue;
    }
    const request = target[requestKey];
    if (same) {
      target[processedKey] = request;
      continue;
    }
    try {
      target[processedKey] = applyPatch(
        request,
        (stored as Record<string, Patch>)[DIFF_KEY],
      );
    } catch {
      target[processedKey] = null;
    }
  }
  return row;
}

// === Internal ===

const SAME_KEY = "__sameAsRequest";
const DIFF_KEY = "__diffFromRequest";

/** Stored in `processed_request` in place of a copy of `request`. */
const SAME_AS_REQUEST = { [SAME_KEY]: true } as const;

/**
 * A patch is kept only when its JSON is at most this share of the processed
 * request's: below that, a rebuild on every read buys too little.
 */
const MAX_PATCH_SHARE = 0.5;

/** camelCase (drizzle) and snake_case (raw SQL) spellings. */
const COLUMN_PAIRS = [
  ["request", "processedRequest"],
  ["request", "processed_request"],
] as const;

/**
 * How a value becomes the processed one:
 * - `s`: replaced by this value;
 * - `o`: an object, with these keys patched or added and the `d` keys removed;
 * - `a`: an array keeping its first `prefix` and last `suffix` items, with the
 *   items between replaced by `middle`: patches item by item (0 = unchanged)
 *   when the count is the same, else the new items as they are (`l`).
 */
type Patch =
  | { s: unknown }
  | { o: Record<string, Patch>; d?: string[] }
  | {
      a: [
        prefix: number,
        suffix: number,
        middle: Array<Patch | 0> | { l: unknown[] },
      ];
    };

function markerFor(request: unknown, processed: unknown): object | null {
  if (processed === null || processed === undefined) return null;
  if (processed === request) return SAME_AS_REQUEST;
  const patch = diff(request, processed);
  if (!patch) return SAME_AS_REQUEST;
  if (
    JSON.stringify(patch).length >
    JSON.stringify(processed).length * MAX_PATCH_SHARE
  ) {
    return null;
  }
  let rebuilt: unknown;
  try {
    rebuilt = applyPatch(request, patch);
  } catch {
    return null;
  }
  return jsonEqual(rebuilt, processed) ? { [DIFF_KEY]: patch } : null;
}

/** The patch from `a` to `b`, or undefined when they store as the same JSON. */
function diff(a: unknown, b: unknown): Patch | undefined {
  if (a === b) return undefined;
  const kindA = kindOf(a);
  const kindB = kindOf(b);
  if (kindA === "object" && kindB === "object") {
    const objectA = a as Record<string, unknown>;
    const objectB = b as Record<string, unknown>;
    const keysA = new Set(storedKeys(objectA));
    const patched: Record<string, Patch> = {};
    for (const key of storedKeys(objectB)) {
      const patch = keysA.has(key)
        ? diff(objectA[key], objectB[key])
        : { s: objectB[key] };
      if (patch) patched[key] = patch;
    }
    const removed = [...keysA].filter(
      (key) => !Object.hasOwn(objectB, key) || !isStored(objectB[key]),
    );
    if (Object.keys(patched).length === 0 && removed.length === 0) {
      return undefined;
    }
    return removed.length > 0 ? { o: patched, d: removed } : { o: patched };
  }
  if (kindA === "array" && kindB === "array") {
    const arrayA = (a as unknown[]).map(asStoredItem);
    const arrayB = (b as unknown[]).map(asStoredItem);
    const shorter = Math.min(arrayA.length, arrayB.length);
    let prefix = 0;
    while (prefix < shorter && jsonEqual(arrayA[prefix], arrayB[prefix])) {
      prefix++;
    }
    let suffix = 0;
    while (
      suffix < shorter - prefix &&
      jsonEqual(
        arrayA[arrayA.length - 1 - suffix],
        arrayB[arrayB.length - 1 - suffix],
      )
    ) {
      suffix++;
    }
    if (prefix === arrayA.length && prefix === arrayB.length) return undefined;
    const middleA = arrayA.slice(prefix, arrayA.length - suffix);
    const middleB = arrayB.slice(prefix, arrayB.length - suffix);
    const middle =
      middleA.length === middleB.length
        ? middleB.map((item, index) => diff(middleA[index], item) ?? 0)
        : { l: middleB };
    return { a: [prefix, suffix, middle] };
  }
  return jsonEqual(a, b) ? undefined : { s: b };
}

function applyPatch(source: unknown, patch: Patch): unknown {
  if ("s" in patch) return patch.s;
  if ("o" in patch) {
    if (kindOf(source) !== "object") {
      throw new Error("object patch on a non-object");
    }
    const from = source as Record<string, unknown>;
    const out: Record<string, unknown> = { ...from };
    for (const key of patch.d ?? []) delete out[key];
    for (const [key, keyPatch] of Object.entries(patch.o)) {
      out[key] = applyPatch(
        Object.hasOwn(from, key) ? from[key] : undefined,
        keyPatch,
      );
    }
    return out;
  }
  if (!Array.isArray(source)) throw new Error("array patch on a non-array");
  const [prefix, suffix, middle] = patch.a;
  const middleStart = prefix;
  const middleEnd = source.length - suffix;
  if (middleEnd < middleStart) throw new Error("array patch out of range");
  const rebuiltMiddle = Array.isArray(middle)
    ? middle.map((item, index) =>
        item === 0
          ? source[middleStart + index]
          : applyPatch(source[middleStart + index], item),
      )
    : middle.l;
  if (Array.isArray(middle) && middle.length !== middleEnd - middleStart) {
    throw new Error("array patch length mismatch");
  }
  return [
    ...source.slice(0, middleStart),
    ...rebuiltMiddle,
    ...source.slice(middleEnd),
  ];
}

/**
 * Whether two values store as the same JSON. Key order does not matter (jsonb
 * does not keep it); keys whose value JSON drops count as absent, and array
 * items JSON turns into null count as null.
 */
function jsonEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  const kindA = kindOf(a);
  const kindB = kindOf(b);
  if (kindA === "array" && kindB === "array") {
    const arrayA = a as unknown[];
    const arrayB = b as unknown[];
    if (arrayA.length !== arrayB.length) return false;
    return arrayA.every((item, index) =>
      jsonEqual(asStoredItem(item), asStoredItem(arrayB[index])),
    );
  }
  if (kindA === "object" && kindB === "object") {
    const objectA = a as Record<string, unknown>;
    const objectB = b as Record<string, unknown>;
    const keysA = storedKeys(objectA);
    if (keysA.length !== storedKeys(objectB).length) return false;
    return keysA.every(
      (key) =>
        Object.hasOwn(objectB, key) &&
        isStored(objectB[key]) &&
        jsonEqual(objectA[key], objectB[key]),
    );
  }
  if (kindA !== "other" || kindB !== "other") return false;
  if (typeof a === "string" || typeof b === "string") return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

/** Plain objects and arrays are walked; anything else is compared as JSON. */
function kindOf(value: unknown): "object" | "array" | "other" {
  if (Array.isArray(value)) return "array";
  if (value === null || typeof value !== "object") return "other";
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) return "other";
  if (typeof (value as { toJSON?: unknown }).toJSON === "function") {
    return "other";
  }
  return "object";
}

/** Whether JSON keeps an object key holding this value. */
function isStored(value: unknown): boolean {
  return (
    value !== undefined &&
    typeof value !== "function" &&
    typeof value !== "symbol"
  );
}

function storedKeys(object: Record<string, unknown>): string[] {
  return Object.keys(object).filter((key) => isStored(object[key]));
}

/** An array item as JSON stores it. */
function asStoredItem(value: unknown): unknown {
  return isStored(value) ? value : null;
}

function isMarker(value: unknown, key: string): boolean {
  if (kindOf(value) !== "object") return false;
  const keys = Object.keys(value as object);
  return keys.length === 1 && keys[0] === key;
}
