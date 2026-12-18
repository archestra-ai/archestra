import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import db from "@/database";
import { canonicalRepoSql } from "@/models/dreamer-canonical-repo";
import { canonicalRepoCases } from "./dreamer-canonical-repo.test-cases";

describe("canonicalRepoSql", () => {
  test("normalizes a column as canonicalRepoOf does", async () => {
    const result = await db.execute<{ raw: string; canonical: string | null }>(
      sql`select x.raw, ${canonicalRepoSql(sql`x.raw`)} as canonical
          from jsonb_to_recordset(${JSON.stringify(canonicalRepoCases)}::jsonb) as x(raw text)`,
    );
    expect(result.rows).toEqual(
      canonicalRepoCases.map(({ raw, expected }) => ({
        raw,
        canonical: expected,
      })),
    );
  });

  test("a null value has no canonical repo", async () => {
    const result = await db.execute<{ canonical: string | null }>(
      sql`select ${canonicalRepoSql(sql`null::text`)} as canonical`,
    );
    expect(result.rows).toEqual([{ canonical: null }]);
  });
});
