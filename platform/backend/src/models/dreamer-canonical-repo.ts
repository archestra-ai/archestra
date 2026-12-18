import { type SQL, type SQLWrapper, sql } from "drizzle-orm";

/**
 * The canonical identity of a repository: lowercase `host/owner/repo` (owner
 * may span segments, like GitLab subgroups) from any spelling of its git
 * remote, or null for a remote that names no `owner/repo` on a host (a bare
 * name, a local path, a `file://` URL).
 *
 * Mirrors `canonical_repo` in dreamer-core, and `canonicalRepoSql` mirrors
 * both; `archestra-rs/dreamer-core/src/canonical_repo_cases.json` holds the
 * three to the same answers. Change all three together.
 */
export type CanonicalRepo = string & { readonly __brand: "CanonicalRepo" };

/** `canonicalRepoOf` as a Postgres expression over a text value. */
export function canonicalRepoSql(raw: SQLWrapper): SQL<CanonicalRepo | null> {
  // Same steps as `canonicalRepoOf`: trim, split into host and path (URL or
  // scp-like `[user@]host:path`), drop trailing slashes and `.git`, keep
  // non-empty segments, need at least two.
  return sql<CanonicalRepo | null>`(
    select case
      when s.host <> ''
        and cardinality(s.segs) >= 2
        and not ('.' = any(s.segs) or '..' = any(s.segs))
      then lower(s.host || '/' || array_to_string(s.segs, '/'))
    end
    from (
      select m.parts[1] as host,
        array_remove(string_to_array(regexp_replace(regexp_replace(
          coalesce(m.parts[2], ''), '/+$', ''), '[.]git$', ''), '/'), '') as segs
      from (
        select case
          when t.v ~ '[[:space:]]' then null
          when t.v ~ '^[A-Za-z][A-Za-z0-9+.-]*://' then case
            when t.v ~* '^file://' then null
            else regexp_match(t.v, '^[A-Za-z][A-Za-z0-9+.-]*://(?:[^/]*@)?([^/:@]*)(?::[0-9]*)?(?:/(.*))?$')
          end
          else regexp_match(t.v, '^(?:[^/:]*@)?([^/:@]{2,}):(.*)$')
        end as parts
        from (select btrim(${raw}, ' ' || chr(9) || chr(10) || chr(13)) as v) t
      ) m
    ) s
  )`;
}
