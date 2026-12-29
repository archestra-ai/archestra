import { readFileSync } from "node:fs";
import { getTableConfig, PgTable } from "drizzle-orm/pg-core";
import { describe, expect, test } from "vitest";
import * as schemas from "./schemas";

/**
 * The local app (`archestra-rs/nocturne-local`) keeps Nocturne in SQLite with
 * the cloud's table and column names, but for the prefix (`nocturne_` there,
 * `dreamer_` in Postgres, which keeps its first names), so a shared storage
 * interface later has two close implementations. Its tables are checked in as
 * JSON by a Rust test; this compares them with the `dreamer_*` tables here.
 * A change on either side fails until the other follows or the difference is
 * in the allowlist, with why.
 */
describe("the local app's SQLite tables", () => {
  test("match the cloud's nocturne tables, but for the listed differences", () => {
    expect(differences().filter((d) => !(d.key in allowed))).toEqual([]);
  });

  test("list no difference that is gone", () => {
    const found = new Set(differences().map((d) => d.key));
    expect(Object.keys(allowed).filter((key) => !found.has(key))).toEqual([]);
  });
});

// === internal ===

type Column = { name: string; type: string; notNull: boolean };

const fixtures = new URL(
  "../../../archestra-rs/nocturne-local/tests/fixtures/",
  import.meta.url,
);

const local: Record<string, Column[]> = JSON.parse(
  readFileSync(new URL("sqlite-schema.json", fixtures), "utf8"),
);

/** `table` or `table.column`, each with why it differs. */
const allowed: Record<string, string> = JSON.parse(
  readFileSync(new URL("sqlite-schema.allowlist.json", fixtures), "utf8"),
);

/** How a Postgres column is kept in SQLite. */
const SQLITE_TYPE: Record<string, string> = {
  PgUUID: "text",
  PgText: "text",
  PgTimestamp: "text",
  PgTimestampString: "text",
  PgDate: "text",
  PgDateString: "text",
  PgJsonb: "text",
  PgArray: "text",
  PgBoolean: "integer",
  PgInteger: "integer",
  PgReal: "real",
  PgDoublePrecision: "real",
};

const CLOUD_PREFIX = "dreamer_";
const LOCAL_PREFIX = "nocturne_";

function cloudTables(): Record<string, Column[]> {
  const tables: Record<string, Column[]> = {};
  for (const value of Object.values(schemas)) {
    if (!(value instanceof PgTable)) continue;
    const config = getTableConfig(value);
    if (!config.name.startsWith(CLOUD_PREFIX)) continue;
    tables[LOCAL_PREFIX + config.name.slice(CLOUD_PREFIX.length)] =
      config.columns.map((column) => ({
        name: column.name,
        type: SQLITE_TYPE[column.columnType] ?? column.columnType,
        notNull: column.notNull,
      }));
  }
  return tables;
}

function differences(): { key: string; what: string }[] {
  const cloud = cloudTables();
  const out: { key: string; what: string }[] = [];
  for (const table of new Set([...Object.keys(cloud), ...Object.keys(local)])) {
    const [ours, theirs] = [local[table], cloud[table]];
    if (!ours || !theirs) {
      out.push({ key: table, what: ours ? "local only" : "cloud only" });
      continue;
    }
    const names = new Set([...ours, ...theirs].map((c) => c.name));
    for (const name of names) {
      const [a, b] = [ours, theirs].map((cs) =>
        cs.find((c) => c.name === name),
      );
      const what = !a
        ? "cloud only"
        : !b
          ? "local only"
          : a.type !== b.type
            ? `type ${a.type} here, ${b.type} in the cloud`
            : a.notNull !== b.notNull
              ? `not null ${a.notNull} here, ${b.notNull} in the cloud`
              : null;
      if (what) out.push({ key: `${table}.${name}`, what });
    }
  }
  return out;
}
