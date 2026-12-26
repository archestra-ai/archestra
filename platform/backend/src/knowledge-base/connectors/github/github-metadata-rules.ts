import type { GithubMetadataRule } from "@/types/knowledge-connector";

type MetadataValue = string | string[];

export type ResolvedFileMetadata = {
  metadata: Record<string, MetadataValue>;
  notes: string[];
};

type CompiledRule = {
  patterns: RegExp[];
  metadata: Record<string, MetadataValue>;
  notes: string[];
};

/**
 * Compile the rules that apply to one repository, once per sync of that
 * repository. Rules naming other repositories are dropped here, so matching a
 * file only tests paths.
 */
export function compileGithubMetadataRules(
  rules: GithubMetadataRule[] | undefined,
  repository: { owner: string; name: string },
): CompiledRule[] {
  const fullName = `${repository.owner}/${repository.name}`.toLowerCase();
  return (rules ?? [])
    .filter(
      (rule) =>
        !rule.repositories?.length ||
        rule.repositories.some((entry) => entry.toLowerCase() === fullName),
    )
    .map((rule) => ({
      patterns: rule.paths.map(globToRegExp),
      metadata: rule.metadata ?? {},
      notes: rule.notes ?? [],
    }));
}

/**
 * Metadata and notes for one file path. Matching rules apply in order: a later
 * rule's value replaces an earlier value for the same key, and notes are
 * appended (each note once).
 */
export function resolveGithubFileMetadata(
  compiled: CompiledRule[],
  filePath: string,
): ResolvedFileMetadata {
  const metadata: Record<string, MetadataValue> = {};
  const notes: string[] = [];
  for (const rule of compiled) {
    if (!rule.patterns.some((pattern) => pattern.test(filePath))) continue;
    for (const [key, value] of Object.entries(rule.metadata)) {
      metadata[key] = Array.isArray(value) ? [...value] : value;
    }
    for (const note of rule.notes) {
      if (!notes.includes(note)) notes.push(note);
    }
  }
  return { metadata, notes };
}

/**
 * Translate a path glob into an anchored regular expression. `**` matches any
 * number of whole path segments (including none), `*` anything inside one
 * segment, `?` one character other than `/`. A leading `/` or `./` is ignored,
 * and a pattern ending in `/` matches everything beneath that folder.
 */
function globToRegExp(glob: string): RegExp {
  let pattern = glob.trim().replace(/^\.\//, "").replace(/^\/+/, "");
  if (pattern.endsWith("/")) pattern += "**";

  let source = "";
  for (let i = 0; i < pattern.length; i++) {
    const char = pattern[i];
    if (char === "*") {
      if (pattern[i + 1] === "*") {
        const atSegmentStart = i === 0 || pattern[i - 1] === "/";
        const atSegmentEnd = i + 2 === pattern.length || pattern[i + 2] === "/";
        if (atSegmentStart && atSegmentEnd) {
          if (i + 2 === pattern.length) {
            // Trailing `**`: everything below, including nothing at all when
            // the pattern is only `**`.
            source += ".*";
          } else {
            // `**/`: zero or more leading segments.
            source += "(?:[^/]*/)*";
            i++;
          }
          i++;
          continue;
        }
        // `**` inside a segment (`a**b`) behaves like `*`.
        source += "[^/]*";
        i++;
        continue;
      }
      source += "[^/]*";
    } else if (char === "?") {
      source += "[^/]";
    } else {
      source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${source}$`);
}
