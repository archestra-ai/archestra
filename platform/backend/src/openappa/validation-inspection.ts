import {
  type PolicyTestFile,
  PolicyTestInspectionSchema,
} from "@/types/openappa-policy-tests";

/** What each validation calls and names, read from its text without running it. */
export async function inspectValidations(files: PolicyTestFile[]) {
  const native = await import("@archestra/openappa-rs");
  return PolicyTestInspectionSchema.parse(
    JSON.parse(
      await native.inspectOpenappaPolicyTests(JSON.stringify({ files })),
    ),
  );
}

/**
 * Why a member who may edit only the servers of `prefixes` may not save or
 * remove these validations: each may call those servers' tools and nothing
 * else.
 */
export async function serverValidationsRefusal(
  files: PolicyTestFile[],
  prefixes: ReadonlySet<string>,
): Promise<string | null> {
  if (files.length === 0) return null;
  const inspected = await inspectValidations(files);
  for (const file of inspected.files) {
    if (file.error !== null)
      return `${file.path} cannot be read: ${file.error}`;
    const other = file.tools.find((tool) => {
      const server = /^mcp\/([^/]+)\//.exec(tool)?.[1];
      return tool !== DO_SOMETHING && !(server && prefixes.has(server));
    });
    if (other)
      return `${file.path} calls ${other}, which is not a tool of ${[...prefixes].join(" or ")}`;
  }
  return null;
}

/** The replay-only call: it says what a tool somewhere else would require. */
const DO_SOMETHING = "appa/do_something";
