import { sql } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import db from "@/database";
import { foldedText } from "./text-search";

describe("foldedText", () => {
  test.each([
    ["", ""],
    ["ALICE Smith", "alice smith"],
    ["USER@example.com", "user@example.com"],
    ["O'Brien_100%", "o'brien_100%"],
    ["Zoë", "zoe"],
    ["Rene\u0301", "rene"],
    ["Søren Ærøskøbing", "soren aeroskobing"],
    ["Œuvre Straße", "oeuvre strasse"],
    ["Łódź", "lodz"],
    ["Αθήνα", "αθήνα"],
    ["東京", "東京"],
    ["User 😀", "user 😀"],
    [null, null],
  ])(
    "folds %j without changing the comparison rules",
    async (input, expected) => {
      const result = await db.execute<{ value: string | null }>(
        sql`select ${foldedText(sql`${input}::text`)} as value`,
      );

      expect(result.rows[0].value).toBe(expected);
    },
  );
});
