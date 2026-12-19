import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  DreamerApplySchema,
  DreamerInsightDetailSchema,
  DreamerInsightSummarySchema,
  DreamerLabelWithTargetSchema,
  DreamerLocalModelSchema,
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
 * The local server's own answers parse with the schemas the Nocturne pages
 * read them with. Its route test (`archestra-rs/local-server/tests/routes.rs`)
 * writes one per route from a run of its fake model, with
 * `ARCHESTRA_UPDATE_FIXTURES=1`, and fails when an answer's shape moves away
 * from its file.
 */
const FIXTURES_DIR = path.resolve(
  import.meta.dirname,
  "../archestra-rs/local-server/tests/fixtures/responses",
);

const DeletedSchema = z.object({ success: z.literal(true) });

/** Each answer's schema, by file name; every file in the folder is listed. */
const SCHEMAS: Record<string, z.ZodType> = {
  runs: DreamerRunSchema.array(),
  run: DreamerRunSchema,
  "start-run": DreamerRunSchema,
  people: DreamerPeopleSchema,
  proposals: DreamerProposalSchema.array(),
  "proposal-personal": DreamerProposalDetailSchema,
  "proposal-team": DreamerProposalDetailSchema,
  apply: DreamerApplySchema,
  undo: DreamerApplySchema,
  insights: DreamerInsightSummarySchema.array(),
  insight: DreamerInsightDetailSchema,
  records: createPaginatedResponseSchema(DreamerRecordSummarySchema),
  record: DreamerRecordSchema,
  "delete-record": DeletedSchema,
  "run-trajectories": DreamerTrajectorySummarySchema.array(),
  trajectory: DreamerTrajectorySchema,
  settings: DreamerLocalSettingsSchema,
  models: DreamerLocalModelSchema.array(),
  label: DreamerLabelWithTargetSchema,
  "delete-label": DeletedSchema,
};

describe("the local server's own answers", () => {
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
