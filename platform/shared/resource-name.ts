/**
 * One rule for the names people give to things they manage (roles, teams,
 * service accounts, OAuth clients, environments, credentials, ...), shared by
 * the API schemas and the forms so both refuse the same values with the same
 * words.
 *
 * Two names are the same when their keys are equal: white space at the ends
 * does not count, runs of white space count as one space, letter case does
 * not count, and neither do characters that draw nothing (a zero-width space,
 * a soft hyphen). That is how a person reads them in a list or a picker.
 *
 * The rules apply to a name that changes. A row saved before its resource had
 * them (a blank name, a duplicate, one that is too long) keeps its name until
 * it is renamed, and its other fields stay editable: see
 * {@link isStoredResourceName}.
 */

import { z } from "zod";

export function isSameResourceName(a: string, b: string): boolean {
  return resourceNameKey(a) === resourceNameKey(b);
}

/**
 * The comparison form of a name. Compare keys in application code rather than
 * with SQL `lower()`: PostgreSQL lower-cases by the database locale (ASCII
 * only under `C`), so SQL and the form could disagree on non-Latin names.
 *
 * Characters that draw nothing are dropped first, as Unicode's caseless
 * matching for identifiers does (NFKC_Casefold): "Admin" followed by a
 * zero-width space lists as a second "Admin", so it is the same name.
 *
 * The server stores a digest of this key with each name it saves (the name
 * claim), so the result for a given name must not change. A change of the
 * rule needs `NAME_KEY_VERSION` raised in the backend's name-claim module.
 */
export function resourceNameKey(name: string): string {
  return name
    .normalize("NFKC")
    .replace(INVISIBLE_CHARACTERS, "")
    .trim()
    .replace(/\s+/gu, " ")
    .toLowerCase();
}

/**
 * Whether a save leaves a row's name as it is stored (white space at the ends
 * is not a change). Such a name is not held against the rules, whatever it
 * is: the form shows no problem for it and the API keeps it.
 */
function isStoredResourceName(
  name: string,
  storedName: string | null | undefined,
): boolean {
  return storedName != null && name.trim() === storedName.trim();
}

/**
 * The first of `rows` that already holds `name`. `except` leaves out the row
 * being edited.
 */
export function findResourceNameConflict<Row extends { name: string }>(
  rows: readonly Row[],
  name: string,
  except?: (row: Row) => boolean,
): Row | undefined {
  const key = resourceNameKey(name);
  return rows.find(
    (row) => !except?.(row) && resourceNameKey(row.name) === key,
  );
}

/**
 * The row that stops `name` from being saved (`conflict`), and whether the
 * name was looked for at all (`checked`). On a create every row counts. On an
 * edit (`editingId`) the row itself does not, and a name that still reads the
 * same as the stored one is not checked at all: a row saved before its
 * resource had this rule keeps its name until it is renamed.
 *
 * The server uses `checked` to decide whether the save takes the name for
 * its row (the name claim).
 */
export function checkNameOnSave<
  Row extends { id: string; name: string },
>(params: {
  rows: readonly Row[];
  name: string;
  editingId?: string;
}):
  | { conflict: Row | undefined; checked: true }
  | { conflict: undefined; checked: false; storedName: string } {
  const { rows, name, editingId } = params;
  if (editingId !== undefined) {
    const current = rows.find((row) => row.id === editingId);
    if (current && isSameResourceName(current.name, name)) {
      return { conflict: undefined, checked: false, storedName: current.name };
    }
  }
  return {
    conflict: findResourceNameConflict(
      rows,
      name,
      (row) => row.id === editingId,
    ),
    checked: true,
  };
}

/** The name rule of one resource: see {@link RESOURCE_NAME_RULES}. */
interface ResourceNameRule {
  /** Starts the messages ("Role name"). */
  label: string;
  maxLength: number;
  /** Refuse a name made only of punctuation, symbols or emoji. */
  requireLetterOrNumber?: boolean;
}

/**
 * A required name, stored trimmed. `label` starts the messages ("Role name"),
 * so each sentence reads on its own in a toast or under a field.
 */
export function resourceNameSchema(params: ResourceNameRule) {
  const { label, maxLength } = params;
  const schema = z
    .string()
    .trim()
    .min(1, `${label} is required`)
    .max(maxLength, `${label} must be at most ${maxLength} characters`)
    // Invisible characters alone read as no name at all. A blank name is
    // already reported as missing; one message per problem.
    .refine((name) => name.length === 0 || resourceNameKey(name).length > 0, {
      message: `${label} is required`,
    });
  return params.requireLetterOrNumber
    ? schema.refine(
        // A name that reads as blank is already reported as missing.
        (name) => resourceNameKey(name).length === 0 || hasLetterOrNumber(name),
        { message: `${label} must include a letter or number` },
      )
    : schema;
}

/**
 * Shown under a name field when another row already holds the typed name —
 * the same sentence Plugins and Skills use.
 */
export const RESOURCE_NAME_TAKEN_MESSAGE =
  "Name is already in use. Try another one.";

/**
 * What stops `name` from being saved, as a sentence for the field, or null.
 * The form-side mirror of {@link resourceNameSchema}. `storedName` is the
 * name of the row being edited: left as it is, it has no problem.
 */
export function getResourceNameProblem(
  name: string,
  params: ResourceNameRule & { storedName?: string | null },
): string | null {
  if (isStoredResourceName(name, params.storedName)) return null;
  const parsed = resourceNameSchema(params).safeParse(name);
  if (parsed.success) return null;
  return parsed.error.issues[0]?.message ?? `${params.label} is not valid`;
}

/**
 * Checks `name` against both the resource's format rule and any already-loaded
 * `rows`, leaving an unchanged `storedName` (or `editingId`'s own row) alone.
 */
export function getResourceNameFieldProblem<
  Row extends { id: string; name: string },
>(
  name: string,
  params: ResourceNameRule & {
    storedName?: string | null;
    rows?: readonly Row[];
    editingId?: string;
  },
): string | null {
  const formatProblem = getResourceNameProblem(name, params);
  if (formatProblem) return formatProblem;
  if (
    params.storedName != null &&
    isSameResourceName(params.storedName, name)
  ) {
    return null;
  }
  if (params.rows && resourceNameKey(name).length > 0) {
    const { conflict } = checkNameOnSave({
      rows: params.rows,
      name,
      editingId: params.editingId,
    });
    if (conflict) return RESOURCE_NAME_TAKEN_MESSAGE;
  }
  return null;
}

/**
 * The name an update stores, for a route whose request may leave the name
 * out or send it back unchanged: `name` is undefined when the stored name
 * stays, else the name to store, trimmed. A new name is held against the
 * rule, and `problem` is the rule's sentence for one it refuses.
 */
export function resolveResourceNameUpdate(params: {
  rule: ResourceNameRule;
  name: string | undefined;
  storedName: string;
}): { name: string | undefined; problem: null } | { problem: string } {
  const { rule, name, storedName } = params;
  if (name === undefined) return { name: undefined, problem: null };
  const parsed = resourceNameSchema(rule).safeParse(name);
  if (isStoredResourceName(name, storedName)) {
    // A good name stored with white space at its ends is tidied on the way.
    const tidied = parsed.success && parsed.data !== storedName;
    return { name: tidied ? parsed.data : undefined, problem: null };
  }
  return parsed.success
    ? { name: parsed.data, problem: null }
    : {
        problem:
          parsed.error.issues[0]?.message ?? `${rule.label} is not valid`,
      };
}

/**
 * A stable ASCII identifier for a named thing, for the places that store the
 * identifier rather than the name (a member's role list, a credential's key).
 *
 * The identifier is only a handle: uniqueness of the name is decided on the
 * name itself. So two names that reduce to the same identifier (`Ops` and
 * `Ops!`) both get one, the second with a numeric suffix, and a name without
 * a Latin letter or digit (`角色`) gets `fallback`.
 */
export async function deriveResourceIdentifier(params: {
  name: string;
  /** Joins the words: `_` for role identifiers, `-` for credential keys. */
  separator: "_" | "-";
  /** Used when the name has no Latin letter or digit. */
  fallback: string;
  /** Prepended as is (`credential-`). */
  prefix?: string;
  /** The longest identifier to return, suffix included. */
  maxLength?: number;
  isTaken: (identifier: string) => boolean | Promise<boolean>;
}): Promise<string> {
  const { separator, prefix = "", maxLength = 128 } = params;
  const slug =
    slugify(params.name, separator) || slugify(params.fallback, separator);

  for (let attempt = 1; attempt <= MAX_IDENTIFIER_ATTEMPTS; attempt++) {
    const suffix = attempt === 1 ? "" : `${separator}${attempt}`;
    const room = Math.max(1, maxLength - prefix.length - suffix.length);
    const candidate = `${prefix}${trimSeparators(slug.slice(0, room), separator)}${suffix}`;
    if (!(await params.isTaken(candidate))) return candidate;
  }
  throw new Error(
    `No free identifier for "${params.name}" after ${MAX_IDENTIFIER_ATTEMPTS} attempts`,
  );
}

/**
 * The name rule of each resource, in one place: the API schema and the form
 * of a resource both read it from here.
 */
export const RESOURCE_NAME_RULES = {
  role: { label: "Role name", maxLength: 50, requireLetterOrNumber: true },
  team: { label: "Team name", maxLength: 256 },
  serviceAccount: { label: "Name", maxLength: 256 },
  oauthClient: { label: "Name", maxLength: 256 },
  environment: { label: "Name", maxLength: 50 },
  credential: { label: "Name", maxLength: 120, requireLetterOrNumber: true },
  blobProvider: { label: "Name", maxLength: 256 },
} as const satisfies Record<string, ResourceNameRule>;

// === Internal helpers

/** Zero-width spaces and joiners, soft hyphens, direction marks, the BOM. */
const INVISIBLE_CHARACTERS = /\p{Default_Ignorable_Code_Point}+/gu;

/** Whether a name has a letter or a digit in any script. */
function hasLetterOrNumber(name: string): boolean {
  return /[\p{L}\p{N}]/u.test(name);
}

const MAX_IDENTIFIER_ATTEMPTS = 1_000;

/** Lower-case ASCII words joined by the separator; accents are folded. */
function slugify(text: string, separator: "_" | "-"): string {
  const ascii = text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, separator);
  return trimSeparators(ascii, separator);
}

function trimSeparators(text: string, separator: "_" | "-"): string {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === separator) start++;
  while (end > start && text[end - 1] === separator) end--;
  return text.slice(start, end);
}
