import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const directory = join(__dirname, "../database/migrations");
const file = readdirSync(directory).find((name) =>
  /^\d+_resource_name_claims\.sql$/.test(name),
);
if (!file) throw new Error("Missing resource name claims migration");
export const resourceNameClaimsMigration = readFileSync(
  join(directory, file),
  "utf8",
);
