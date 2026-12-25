import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import {
  NocturneApplySchema,
  NocturneInsightDetailSchema,
  NocturneInsightSummarySchema,
  NocturneLabelWithTargetSchema,
  NocturneLocalDiscoveriesSchema,
  NocturneLocalModelSchema,
  NocturneLocalSettingsSchema,
  NocturnePeopleSchema,
  NocturneProposalDetailSchema,
  NocturneProposalSchema,
  NocturneRecordSchema,
  NocturneRecordSummarySchema,
  NocturneRunSchema,
  NocturneTrajectorySchema,
  NocturneTrajectorySummarySchema,
} from "./nocturne";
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
  runs: NocturneRunSchema.array(),
  run: NocturneRunSchema,
  "start-run": NocturneRunSchema,
  people: NocturnePeopleSchema,
  proposals: NocturneProposalSchema.array(),
  "proposal-personal": NocturneProposalDetailSchema,
  "proposal-team": NocturneProposalDetailSchema,
  apply: NocturneApplySchema,
  undo: NocturneApplySchema,
  insights: NocturneInsightSummarySchema.array(),
  insight: NocturneInsightDetailSchema,
  records: createPaginatedResponseSchema(NocturneRecordSummarySchema),
  record: NocturneRecordSchema,
  "delete-record": DeletedSchema,
  "run-trajectories": NocturneTrajectorySummarySchema.array(),
  "run-discoveries": NocturneLocalDiscoveriesSchema,
  trajectory: NocturneTrajectorySchema,
  settings: NocturneLocalSettingsSchema,
  models: NocturneLocalModelSchema.array(),
  label: NocturneLabelWithTargetSchema,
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
