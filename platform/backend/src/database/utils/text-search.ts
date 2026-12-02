import {
  and,
  type Column,
  ilike,
  like,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { escapeLikePattern } from "@/utils/sql-search";

/**
 * Upper bound on how many tokens a single search string contributes to the
 * generated `WHERE`. Each token adds one `ILIKE` per searched column, so an
 * unbounded query string would let a caller grow the plan without limit.
 * Extra tokens beyond the cap are ignored rather than rejected — the search
 * simply stays broader than the user typed.
 */
const MAX_SEARCH_TOKENS = 10;

/**
 * Build a case-insensitive filter matching rows where **every** whitespace-
 * separated token of `query` appears in **at least one** of `columns`.
 *
 * Matching the whole query as a single substring makes results depend on the
 * order and punctuation a value happens to be stored with: searching
 * `"Ada Lovelace"` misses a directory-synced `"Lovelace, Ada M."` even though
 * both tokens are present. Requiring each token independently keeps the search
 * order- and punctuation-insensitive while staying a conjunction, so adding
 * words still narrows the result set.
 *
 * `foldAccents` also ignores accents and other marks on Latin letters, so
 * "zoe" finds "Zoë" and "soren" finds "Søren" (see {@link foldedText}). It
 * is opt-in: the folded comparison cannot use an index on the column.
 *
 * Returns `undefined` when the query has no usable tokens, so callers can
 * spread the result into a filter list and get "no filter" for a blank search.
 */
export function buildTokenizedSearchFilter({
  query,
  columns,
  foldAccents = false,
}: {
  query: string | undefined | null;
  columns: Column[];
  foldAccents?: boolean;
}): SQL | undefined {
  if (!query || columns.length === 0) {
    return undefined;
  }

  const tokens = query.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) {
    return undefined;
  }

  const tokenFilters = tokens
    .slice(0, MAX_SEARCH_TOKENS)
    .map((token) => {
      const pattern = `%${escapeLikePattern(token)}%`;
      if (foldAccents) {
        // The pattern goes through the same expression as the column, so the
        // two sides cannot disagree on what a letter folds to.
        const folded = foldedText(sql`${pattern}`);
        return or(...columns.map((column) => like(foldedText(column), folded)));
      }
      return or(...columns.map((column) => ilike(column, pattern)));
    })
    .filter((filter): filter is SQL => filter !== undefined);

  return and(...tokenFilters);
}

/**
 * A text value in the form people compare names by: lower case, with accents
 * and other marks on Latin letters removed ("Zoë" and "ZOE" both give "zoe",
 * "Søren" gives "soren", "Æble" gives "aeble"). Use it on both sides of a
 * comparison, or in `ORDER BY` for an order that ignores case and accents.
 *
 * Written with `translate()` over a fixed letter table because the database
 * has no `unaccent` extension, and adding one is a migration. The table is
 * built from Unicode's own decompositions, so it is not a hand-kept list.
 * Other scripts are only lower-cased.
 *
 * Cost: the letter table (about 700 characters) is part of the statement
 * text each time the expression is used, and the folded value is computed
 * for every candidate row, so a search or sort on it reads all of an
 * organization's rows and cannot use an index on the column. That is fine
 * for a members list; for a table of many thousands of rows per
 * organization, add `unaccent` with an expression index first and replace
 * this body: callers stay as they are.
 */
export function foldedText(value: SQLWrapper): SQL<string> {
  let folded: SQL = sql`lower(${value})`;
  for (const [ligature, letters] of LIGATURES) {
    folded = sql`replace(${folded}, ${sql.raw(`'${ligature}'`)}, ${sql.raw(`'${letters}'`)})`;
  }
  return sql<string>`translate(${folded}, ${sql.raw(`'${FOLD_TABLE.from}'`)}, ${sql.raw(`'${FOLD_TABLE.to}'`)})`;
}

// ===================================================================
// Internal helpers
// ===================================================================

/** Letters that stand for two; `translate()` maps one character to one. */
const LIGATURES: [string, string][] = [
  ["æ", "ae"],
  ["Æ", "ae"],
  ["œ", "oe"],
  ["Œ", "oe"],
  ["ß", "ss"],
  ["ẞ", "ss"],
];

/** Letters with a built-in stroke, which Unicode does not decompose. */
const UNDECOMPOSED: Record<string, string> = {
  ø: "o",
  Ø: "o",
  đ: "d",
  Đ: "d",
  ł: "l",
  Ł: "l",
  ħ: "h",
  Ħ: "h",
  ŧ: "t",
  Ŧ: "t",
  ı: "i",
};

const FOLD_TABLE = buildFoldTable();

/**
 * The `translate()` arguments: every accented Latin letter in the Latin-1
 * Supplement, Latin Extended-A and -B and Latin Extended Additional blocks
 * with the ASCII letter it is built on, then the combining marks, which have
 * no counterpart in `to` and are therefore removed (a name stored as "e" plus
 * a combining diaeresis folds like the single letter "ë").
 */
function buildFoldTable(): { from: string; to: string } {
  let from = "";
  let to = "";
  const ranges: [number, number][] = [
    [0x00c0, 0x024f],
    [0x1e00, 0x1eff],
  ];
  for (const [first, last] of ranges) {
    for (let codePoint = first; codePoint <= last; codePoint++) {
      const letter = String.fromCodePoint(codePoint);
      const base =
        UNDECOMPOSED[letter] ?? letter.normalize("NFD").replace(/\p{M}+/gu, "");
      if (base === letter || !/^[A-Za-z]$/.test(base)) continue;
      from += letter;
      to += base.toLowerCase();
    }
  }
  for (let codePoint = 0x0300; codePoint <= 0x036f; codePoint++) {
    from += String.fromCodePoint(codePoint);
  }
  return { from, to };
}
