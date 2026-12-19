// Run once in backend-test-dependencies, from platform/backend. Vitest's
// --changed uses a merge base, which depth-one queue checkouts don't have.
// Read the exact two-tree diff instead, keeping paths out of Actions outputs.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { createVitest } from "vitest/node";

const output = process.env.GITHUB_OUTPUT;
if (!output) throw new Error("Missing Actions output file");
const changed = readFileSync(0, "utf8").split("\0").filter(Boolean);
if (!changed.length) throw new Error("Missing backend diff for affected tests");

const vitest = await createVitest("test", {
  watch: false,
  related: changed.map((file) => resolve(file)),
});
try {
  let specs = await vitest.getRelevantTestSpecifications();
  if (!specs.length) {
    console.info("No related tests found. Running the full backend suite.");
    specs = await vitest.globTestSpecifications();
  }
  const files = specs.map((spec) => relative(process.cwd(), spec.moduleId));
  if (!files.length || files.some((file) => !file.startsWith("src/"))) {
    throw new Error("Invalid backend test selection");
  }
  // Keep small selections on one runner. Larger selections share the same
  // deterministic file list and project-aware sequencer as release shards.
  const shards = files.length <= 100 ? [1] : [1, 2, 3, 4];
  console.info(
    `Selected ${files.length} test files. Shard count is ${shards.length}.`,
  );
  writeFileSync("../backend-test-files", `${files.join("\0")}\0`);
  appendFileSync(output, `shards=${JSON.stringify(shards)}\n`);
} finally {
  await vitest.close();
}
