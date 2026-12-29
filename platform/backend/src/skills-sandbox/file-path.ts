/**
 * Path safety for stored file names. A caller-supplied name (a user's email, a
 * project name, an uploaded file name) becomes one segment of an object key;
 * {@link safeSegment} keeps it to a single level with no traversal.
 */

/**
 * A name could not be turned into a safe path segment, or a path escaped root.
 *
 * @public — thrown by safeSegment; asserted by name in tests.
 */
export class UnsafePathError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "UnsafePathError";
  }
}

/**
 * Validate a single path segment: no separators, traversal, leading dot, control
 * characters, or over-length. Returns the trimmed segment; throws otherwise.
 */
export function safeSegment(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw new UnsafePathError("empty path segment");
  if (trimmed === "." || trimmed === "..") {
    throw new UnsafePathError(`reserved path segment "${trimmed}"`);
  }
  if (trimmed.startsWith(".")) {
    throw new UnsafePathError("path segment may not start with a dot");
  }
  if (/[/\\]/.test(trimmed)) {
    throw new UnsafePathError("path segment contains a path separator");
  }
  if (hasControlChar(trimmed)) {
    throw new UnsafePathError("path segment contains a control character");
  }
  if (Buffer.byteLength(trimmed, "utf8") > MAX_SEGMENT_BYTES) {
    throw new UnsafePathError("path segment is too long");
  }
  return trimmed;
}

// === internal ===

const MAX_SEGMENT_BYTES = 255;

/** True if the string contains a NUL, a C0 control character, or DEL. */
function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
