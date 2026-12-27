import { createHash } from "node:crypto";
import { FAILSAFE_SCHEMA, load } from "js-yaml";
import { z } from "zod";

/**
 * Labels for a source's files, read from a rules file kept at the root of the
 * source itself. For connectors that index files by path: load the rules once
 * per repository, drive or depot path with `BaseConnector.loadMetadataRules`,
 * then resolve each file and spread the result into its document metadata
 * before the connector's own keys.
 *
 * A connector that reads only changed files must also re-read everything when
 * `fingerprint` differs from the one its checkpoint holds, or unchanged files
 * would keep their old labels.
 */
export class MetadataRules {
  static readonly MAX_BYTES = 64 * 1024;
  static readonly NONE = new MetadataRules([], [], undefined);

  /** In order of preference. */
  static readonly PATHS = [
    ".archestra/knowledge.yaml",
    ".archestra/knowledge.yml",
  ];

  private constructor(
    private readonly rules: CompiledRule[],
    /** Front matter fields copied from Markdown files; empty reads none. */
    private readonly frontMatter: string[],
    /** Identifies this version of the rules; undefined without a rules file. */
    readonly fingerprint: string | undefined,
  ) {}

  static isRulesFile(path: string): boolean {
    return MetadataRules.PATHS.includes(path);
  }

  static findRulesFile<T extends { path?: string }>(files: T[]): T | undefined {
    for (const path of MetadataRules.PATHS) {
      const file = files.find((entry) => entry.path === path);
      if (file) return file;
    }
  }

  /**
   * Throws with a message naming the offending entry, so the caller can report
   * it instead of indexing files unlabelled.
   */
  static parse(
    text: string,
    options: {
      /** Keys the connector writes itself, which a rule may not set. */
      reservedKeys: readonly string[];
    },
  ): MetadataRules {
    // The failsafe schema keeps every scalar as the text the author wrote, so
    // `version: 1.10` or `reviewed: 2026-01-31` is not turned into a number or
    // a date on its way to becoming a label.
    const parsed = makeRulesFileSchema([
      ...options.reservedKeys,
      "notes",
      "contentTruncation",
    ]).safeParse(load(text, { schema: FAILSAFE_SCHEMA }));
    if (!parsed.success) {
      throw new Error(describeIssue(parsed.error.issues[0]));
    }
    return new MetadataRules(
      (parsed.data.rules ?? []).map((rule) => ({
        globs: rule.paths.map(compileGlob),
        metadata: rule.metadata ?? {},
        notes: rule.notes ?? [],
      })),
      parsed.data.frontMatter ?? [],
      createHash("sha256").update(text).digest("base64url").slice(0, 22),
    );
  }

  /**
   * Labels for one file, with any notes under `notes`. Matching rules apply in
   * order: a later rule's value replaces an earlier value for the same key, and
   * each distinct note is kept once. The file's own front matter wins over
   * every rule.
   */
  resolve(file: {
    path: string;
    content: string;
  }): Record<string, MetadataValue> {
    const metadata: Record<string, MetadataValue> = {};
    const notes = new Set<string>();
    const segments = file.path.split("/");
    for (const rule of this.rules) {
      if (!rule.globs.some((glob) => matchesGlob(glob, segments))) continue;
      Object.assign(metadata, rule.metadata);
      for (const note of rule.notes) notes.add(note);
    }
    if (
      this.frontMatter.length > 0 &&
      /\.(md|mdx|markdown)$/i.test(file.path)
    ) {
      Object.assign(metadata, readFrontMatter(file.content, this.frontMatter));
    }
    if (notes.size > 0) metadata.notes = [...notes];
    return metadata;
  }
}

// ===== Internal helpers =====

/**
 * An array whose length is checked before its entries are. YAML aliases let a
 * small file expand to millions of entries.
 */
function boundedArray<T extends z.ZodType>(item: T, max: number, min = 1) {
  const message = `Must be a list of ${min}-${max} entries`;
  return z
    .array(z.unknown(), message)
    .min(min, message)
    .max(max, message)
    .pipe(z.array(item));
}

const MetadataTextSchema = z.string().trim().min(1).max(256);
const MetadataValueSchema = z.union(
  [MetadataTextSchema, boundedArray(MetadataTextSchema, 50)],
  "Use text or a list of 1-50 texts, each 1-256 characters",
);
type MetadataValue = z.infer<typeof MetadataValueSchema>;

function makeRulesFileSchema(reservedKeys: string[]) {
  const keySchema = z
    .string()
    .regex(
      /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/,
      "Keys start with a letter and use only letters, digits, '_', '.' or '-' (at most 64 characters)",
    )
    .refine(
      (key) => !reservedKeys.includes(key),
      `These keys are set by the connector: ${reservedKeys.join(", ")}`,
    );
  const ruleSchema = z.object({
    paths: boundedArray(z.string().trim().min(1).max(512), 50),
    metadata: z
      .record(z.string(), z.unknown())
      .refine((value) => Object.keys(value).length <= 50, "At most 50 keys")
      .pipe(z.record(keySchema, MetadataValueSchema))
      .optional(),
    notes: boundedArray(z.string().trim().min(1).max(1000), 20).optional(),
  });
  const message = "The file must contain `rules` or `frontMatter`";
  // Unknown fields are ignored so a file written for a newer version still
  // loads.
  return z
    .object(
      {
        rules: boundedArray(ruleSchema, 100, 0).optional(),
        frontMatter: boundedArray(keySchema, 50, 0).optional(),
      },
      message,
    )
    .refine((file) => file.rules || file.frontMatter, message);
}

/** `rules.0.metadata.tier` reads as "Rule 1, metadata.tier" to its author. */
function describeIssue(issue: z.core.$ZodIssue): string {
  const [section, index, ...rest] = issue.path;
  const where =
    section === "rules" && typeof index === "number"
      ? [`Rule ${index + 1}`, rest.join(".")].filter(Boolean).join(", ")
      : issue.path.join(".");
  const message =
    issue.code === "invalid_key" ? issue.issues[0].message : issue.message;
  return where ? `${where}: ${message}` : message;
}

type CompiledRule = {
  globs: string[][];
  metadata: Record<string, MetadataValue>;
  notes: string[];
};

/**
 * Front matter is written for other tools too, so a block that does not parse,
 * or a value that cannot be a label, is left out rather than reported.
 */
function readFrontMatter(
  content: string,
  keys: string[],
): Record<string, MetadataValue> {
  const block =
    /^\uFEFF?---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n|$)/.exec(
      content.slice(0, MetadataRules.MAX_BYTES),
    )?.[1];
  if (!block) return {};

  let fields: unknown;
  try {
    fields = load(block, { schema: FAILSAFE_SCHEMA });
  } catch {
    return {};
  }
  if (typeof fields !== "object" || fields === null) return {};

  const metadata: Record<string, MetadataValue> = {};
  for (const key of keys) {
    if (!Object.hasOwn(fields, key)) continue;
    const value = MetadataValueSchema.safeParse(
      (fields as Record<string, unknown>)[key],
    );
    if (value.success) metadata[key] = value.data;
  }
  return metadata;
}

/**
 * Split a glob into path segments. A leading `/` or `./` is ignored, and a
 * trailing `/` means everything beneath that folder.
 */
function compileGlob(glob: string): string[] {
  let pattern = glob.replace(/^\.\//, "").replace(/^\/+/, "");
  if (pattern.endsWith("/")) pattern += "**";
  const segments = pattern.split("/");
  // `docs/**` means the files beneath docs, not a file named docs.
  if (segments.at(-1) === "**") segments.push("*");
  return segments;
}

/** `**` spans any number of segments, including none. */
function matchesGlob(glob: string[], path: string[]): boolean {
  return matchesWildcard(glob, path, "**", matchesSegment);
}

/** `*` spans any characters within a segment and `?` is exactly one. */
function matchesSegment(glob: string, segment: string): boolean {
  return matchesWildcard(
    [...glob],
    [...segment],
    "*",
    (expected, actual) => expected === "?" || expected === actual,
  );
}

/**
 * Wildcard match that only ever backtracks to the latest wildcard, so its cost
 * is bounded by pattern × input. Anyone who can commit to a repository writes
 * these patterns, and the equivalent regular expression can take exponential
 * time.
 */
function matchesWildcard<T>(
  pattern: T[],
  input: T[],
  wildcard: T,
  matchesOne: (expected: T, actual: T) => boolean,
): boolean {
  let p = 0;
  let i = 0;
  let wildcardAt = -1;
  let resumeAt = 0;
  while (i < input.length) {
    if (p < pattern.length && pattern[p] === wildcard) {
      wildcardAt = p++;
      resumeAt = i;
    } else if (p < pattern.length && matchesOne(pattern[p], input[i])) {
      p++;
      i++;
    } else if (wildcardAt >= 0) {
      p = wildcardAt + 1;
      i = ++resumeAt;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === wildcard) p++;
  return p === pattern.length;
}
