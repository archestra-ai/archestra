/**
 * Narrows an unknown value to a plain object record. Returns undefined for
 * null, arrays and primitives.
 */
export function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
