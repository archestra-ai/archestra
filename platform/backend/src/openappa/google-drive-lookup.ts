// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { z } from "zod";

/** A search that only looks one file up by its name. */
export type NameLookup = {
  /** The same search in the Drive API's grammar. */
  query: string;
  /** The name it asks for, or the words of one, in lower case. */
  name: string;
};

/** What Claude reads about `search_files` before Google's own text, which prefers wide searches. */
export const LOOKUP_HINT = `To find one file or folder that the user names, set excludeContentSnippets to true and search only for its name: \`title contains 'first' and title contains 'second'\` with every word of the name, or \`title = 'Full name'\`. Leave out words that only say what it is, such as doc or file. You can add \`and mimeType = '...'\`. This lookup returns only the file's ID, and the session stays as open as it was. Every other search limits the session to the user, so later writes to shared files are refused. Use one only when a lookup does not find the file.`;

/**
 * The name a search asks for. Undefined for a search that asks for anything
 * else: its results can hold titles and text from many private files.
 */
export function nameLookup(args: unknown): NameLookup | undefined {
  const search = Search.safeParse(args);
  if (!search.success) return undefined;
  const { query } = search.data;
  const clauses: string[] = [];
  const words: string[] = [];
  let at = 0;
  while (at < query.length) {
    CLAUSE.lastIndex = at;
    const clause = CLAUSE.exec(query);
    if (!clause) return undefined;
    const [text, field, operator, value, joined] = clause;
    at += text.length;
    // Something follows a clause exactly when "and" joins it.
    if (!!joined !== at < query.length) return undefined;
    if (field === "title") words.push(value.replace(/\\(.)/g, "$1"));
    clauses.push(
      `${field === "title" ? "name" : field} ${operator} '${value}'`,
    );
  }
  if (!words.length) return undefined;
  return {
    query: [...clauses, "trashed = false"].join(" and "),
    name: words.join(" ").toLowerCase(),
  };
}

// === Internal ===

// A page, metadata or snippets would ask for more than one file's ID.
const Search = z.strictObject({
  query: z.string().max(1000),
  excludeContentSnippets: z.literal(true),
  includeRichMetadata: z.literal(false).optional(),
  includeExternalityState: z.literal(false).optional(),
  pageSize: z.number().optional(),
  orderBy: z.string().optional(),
  snippetVerbosity: z.string().optional(),
});
/** One clause, its value without the quotes, and the "and" before the next one. */
const CLAUSE =
  /\s*(title|mimeType)\s*(=|contains)\s*'((?:[^'\\]|\\['\\])+)'(?:(\s+and)\s+|\s*$)/y;
