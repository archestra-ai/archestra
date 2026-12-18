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

const EDGE_WHITESPACE = /^[ \t\n\r]+|[ \t\n\r]+$/g;
const URL_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*$/;

export function canonicalRepoOf(raw: string | null): CanonicalRepo | null {
  if (raw === null) return null;
  const trimmed = raw.replace(EDGE_WHITESPACE, "");
  if (/\s/.test(trimmed)) return null;
  const hostAndPath = splitRemote(trimmed);
  if (hostAndPath === null) return null;
  const { host, path } = hostAndPath;
  if (host === "") return null;
  const stem = path.replace(/\/+$/, "").replace(/\.git$/, "");
  const segments = stem.split("/").filter((s) => s !== "");
  if (segments.length < 2 || segments.some((s) => s === "." || s === "..")) {
    return null;
  }
  return `${host}/${segments.join("/")}`.toLowerCase() as CanonicalRepo;
}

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

function splitRemote(raw: string): { host: string; path: string } | null {
  const schemeEnd = raw.indexOf("://");
  const scheme = schemeEnd === -1 ? null : raw.slice(0, schemeEnd);
  if (scheme !== null && URL_SCHEME.test(scheme)) {
    if (scheme.toLowerCase() === "file") return null;
    const rest = raw.slice(schemeEnd + 3);
    const slash = rest.indexOf("/");
    const authority = slash === -1 ? rest : rest.slice(0, slash);
    const path = slash === -1 ? "" : rest.slice(slash + 1);
    const hostPort = authority.slice(authority.lastIndexOf("@") + 1);
    const colon = hostPort.indexOf(":");
    const host = colon === -1 ? hostPort : hostPort.slice(0, colon);
    const port = colon === -1 ? "" : hostPort.slice(colon + 1);
    return /^[0-9]*$/.test(port) ? { host, path } : null;
  }
  // scp-like `[user@]host:path`; a `/` before the `:` makes it a local path.
  const colon = raw.indexOf(":");
  if (colon === -1) return null;
  const userHost = raw.slice(0, colon);
  if (userHost.includes("/")) return null;
  const host = userHost.slice(userHost.lastIndexOf("@") + 1);
  // `C:/src/repo` is a Windows path, not a host called `c`.
  if ([...host].length < 2) return null;
  return { host, path: raw.slice(colon + 1) };
}
