import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { z } from "zod";
import {
  DreamerApplySchema,
  DreamerInsightDetailSchema,
  DreamerInsightSummarySchema,
  DreamerLabelWithTargetSchema,
  DreamerLocalSettingsSchema,
  DreamerPeopleSchema,
  DreamerProposalDetailSchema,
  DreamerProposalSchema,
  DreamerRecordSchema,
  DreamerRecordSummarySchema,
  DreamerRunSchema,
  DreamerTrajectorySchema,
  DreamerTrajectorySummarySchema,
} from "./dreamer";
import { createPaginatedResponseSchema } from "./pagination";

/**
 * The contract between the local server (`archestra-rs/local-server`) and
 * the Nocturne pages: each of its responses, as a JSON file, parses with the
 * schema the pages read it with.
 *
 * Hand-made until the local server writes its own; then this points at
 * `archestra-rs/local-server/tests/fixtures/responses`.
 */
const FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  "fixtures/dreamer-local/responses",
);

/** Each fixture's schema, by file name; every file in the folder is listed. */
const SCHEMAS: Record<string, z.ZodType> = {
  runs: DreamerRunSchema.array(),
  "start-run": DreamerRunSchema,
  people: DreamerPeopleSchema,
  proposals: DreamerProposalSchema.array(),
  "proposal-personal": DreamerProposalDetailSchema,
  "proposal-team": DreamerProposalDetailSchema,
  apply: DreamerApplySchema,
  insights: DreamerInsightSummarySchema.array(),
  insight: DreamerInsightDetailSchema,
  records: createPaginatedResponseSchema(DreamerRecordSummarySchema),
  record: DreamerRecordSchema,
  "run-trajectories": DreamerTrajectorySummarySchema.array(),
  trajectory: DreamerTrajectorySchema,
  settings: DreamerLocalSettingsSchema,
  label: DreamerLabelWithTargetSchema,
};

describe("the local server's responses", () => {
  it("are each checked against a schema", () => {
    const files = readdirSync(FIXTURES_DIR)
      .filter((file) => file.endsWith(".json"))
      .map((file) => file.slice(0, -".json".length));
    expect(files.sort()).toEqual(Object.keys(SCHEMAS).sort());
  });

  it.each(Object.entries(SCHEMAS))("%s parses", (name, schema) => {
    const result = schema.safeParse(readFixture(name));
    expect(result.error?.issues ?? []).toEqual([]);
  });
});

// === internal ===

/** The schemas take dates as `Date`; the JSON has their ISO strings. */
const ISO_DATE_TIME =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/;

function readFixture(name: string): unknown {
  return JSON.parse(
    readFileSync(path.join(FIXTURES_DIR, `${name}.json`), "utf8"),
    (_key, value) =>
      typeof value === "string" && ISO_DATE_TIME.test(value)
        ? new Date(value)
        : value,
  );
}
