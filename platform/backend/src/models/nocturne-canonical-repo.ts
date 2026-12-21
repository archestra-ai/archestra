import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * The canonical identity of a repository: lowercase `host/owner/repo` (owner
 * may span segments, like GitLab subgroups) from any spelling of its git
 * remote, or null for a remote that names no `owner/repo` on a host (a bare
 * name, a local path, a `file://` URL).
 *
 * `canonicalRepoSql` mirrors `canonical_repo` in nocturne-core (which the
 * backend calls through `nocturneCore.canonicalRepo`);
 * `archestra-rs/nocturne-core/src/canonical_repo_cases.json` holds both to
 * the same answers. Change them together.
 */
export type CanonicalRepo = string & { readonly __brand: "CanonicalRepo" };

/** `canonical_repo`'s whitespace: ASCII's, `\v` included. */
const ASCII_WHITESPACE = sql.raw(
  "' ' || chr(9) || chr(10) || chr(11) || chr(12) || chr(13)",
);

/** nocturne-core's `canonical_repo` as a Postgres expression over a text value. */
export function canonicalRepoSql(raw: SQLWrapper): SQL<CanonicalRepo | null> {
  // Same steps as `canonical_repo`: refuse non-ASCII, trim ASCII whitespace
  // and refuse any left inside, split into host and path (URL or scp-like
  // `[user@]host:path`), drop the trailing run of `/` and `.git` (any case),
  // keep non-empty segments, need at least two. The "C" collation keeps the
  // case-insensitive match and `lower` ASCII-only whatever the database's
  // locale, as in Rust.
  return sql<CanonicalRepo | null>`(
    select case
      when s.host <> ''
        and cardinality(s.segs) >= 2
        and not ('.' = any(s.segs) or '..' = any(s.segs))
      then lower(s.host || '/' || array_to_string(s.segs, '/'))
    end
    from (
      select m.parts[1] as host,
        array_remove(string_to_array(regexp_replace(
          coalesce(m.parts[2], ''), '(/|[.]git)+$', '', 'i'), '/'), '') as segs
      from (
        select case
          when octet_length(t.v) <> char_length(t.v) then null
          when translate(t.v, ${ASCII_WHITESPACE}, '') <> t.v then null
          when t.v ~ '^[A-Za-z][A-Za-z0-9+.-]*://' then case
            when t.v ~* '^file://' then null
            else regexp_match(t.v, '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/]*@)?([^/:@]*)(?::[0-9]*)?(?:/(.*))?$')
          end
          else regexp_match(t.v, '^(?:[^/:]*@)?([^/:@]{2,}):(.*)$')
        end as parts
        from (select btrim(${raw}, ${ASCII_WHITESPACE}) collate "C" as v) t
      ) m
    ) s
  )`;
}
