/**
 * Pure SKILL.md manifest helpers that read: the frontmatter fields the form
 * shows, and what a save would drop. They parse YAML, as the backend does, so
 * only the skill editor's pages load this module. Composing a manifest is in
 * `manifest-compose.ts`.
 */

import { load as parseYaml } from "js-yaml";

/**
 * The `name`, `description` and `templated` a manifest's frontmatter holds,
 * for the form's fields and hints.
 *
 * Read as YAML, as the backend does, so the fields show the values a save
 * would store: a comment after a value is not part of it, and a description
 * written over several lines (`description: >-`) is its text, not its
 * indicator. While the frontmatter is not valid YAML, which it often is not
 * between two keystrokes, the lines are scanned instead, so the fields keep
 * what they showed.
 */
export function parseManifestFields(raw: string): {
  hasName: boolean;
  hasDescription: boolean;
  templated: boolean;
  /** The frontmatter `name` value, unquoted — null when absent. */
  name: string | null;
  /** The frontmatter `description` value, unquoted — null when absent. */
  description: string | null;
} {
  const match = raw.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  const frontmatter = match?.[1] ?? "";
  const read = readFrontmatter(frontmatter) ?? scanFrontmatter(frontmatter);
  return {
    hasName: Boolean(read.name?.trim()),
    hasDescription: Boolean(read.description?.trim()),
    ...read,
  };
}

/**
 * What a save would drop from the manifest's frontmatter.
 *
 * A skill's frontmatter is stored as columns, one per field listed in
 * `STORED_FRONTMATTER_KEYS`, and `metadata` as a flat map of text. Anything
 * else an author writes there is parsed and then not kept: a key the columns
 * have no place for (`model`, `argument-hint`) is gone on the next load, and a
 * nested value under `metadata` comes back as one line of JSON text. Until the
 * storage keeps the whole block, the form says so before the save instead of
 * after the reload.
 *
 * Empty for frontmatter that is not valid YAML: the save is refused then, with
 * its own message.
 */
export function findFrontmatterNotKept(manifest: string): {
  /** Top-level keys with no column to be stored in. */
  keys: string[];
  /** `metadata` entries whose value is a map or a list. */
  nestedMetadataKeys: string[];
} {
  const nothing = { keys: [], nestedMetadataKeys: [] };
  const match = manifest.match(/^\uFEFF?---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return nothing;
  let frontmatter: unknown;
  try {
    frontmatter = parseYaml(match[1]);
  } catch {
    return nothing;
  }
  if (!isPlainMap(frontmatter)) return nothing;
  return {
    keys: Object.keys(frontmatter).filter(
      (key) => !STORED_FRONTMATTER_KEYS.has(key),
    ),
    nestedMetadataKeys: isPlainMap(frontmatter.metadata)
      ? Object.entries(frontmatter.metadata)
          .filter(([, value]) => value !== null && typeof value === "object")
          .map(([key]) => key)
      : [],
  };
}

/** The frontmatter fields the backend parser (`skills/parser.ts`) stores. */
const STORED_FRONTMATTER_KEYS = new Set([
  "name",
  "description",
  "license",
  "compatibility",
  "allowed-tools",
  "agent",
  "templated",
  "metadata",
]);

function isPlainMap(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface FrontmatterFields {
  name: string | null;
  description: string | null;
  templated: boolean;
}

/** The fields as YAML reads them, or null for frontmatter it cannot read. */
function readFrontmatter(frontmatter: string): FrontmatterFields | null {
  let parsed: unknown;
  try {
    parsed = parseYaml(frontmatter);
  } catch {
    return null;
  }
  if (!isPlainMap(parsed)) return null;
  const text = (value: unknown) =>
    typeof value === "string"
      ? value
      : typeof value === "number" || typeof value === "boolean"
        ? String(value)
        : null;
  return {
    name: text(parsed.name),
    description: text(parsed.description),
    // the backend parser also accepts a quoted "true"; keep the hint in sync
    templated: parsed.templated === true || parsed.templated === "true",
  };
}

/** The same fields from the lines themselves, for frontmatter mid-edit. */
function scanFrontmatter(frontmatter: string): FrontmatterFields {
  const nameMatch = frontmatter.match(/^name:\s*(\S.*?)\s*$/m);
  const descriptionMatch = frontmatter.match(/^description:\s*(\S.*?)\s*$/m);
  return {
    name: nameMatch ? unquoteScalar(nameMatch[1]) : null,
    description: descriptionMatch ? unquoteScalar(descriptionMatch[1]) : null,
    templated: /^templated:\s*['"]?true['"]?\s*$/m.test(frontmatter),
  };
}

function unquoteScalar(value: string): string {
  if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
    try {
      return JSON.parse(value);
    } catch {
      return value.slice(1, -1);
    }
  }
  if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
    return value.slice(1, -1);
  }
  return value;
}
