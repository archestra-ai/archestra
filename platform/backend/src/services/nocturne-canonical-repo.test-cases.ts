import { readFileSync } from "node:fs";

/** The cases nocturne-core's `canonical_repo` is tested on, shared by the TS and SQL normalizers. */
export const canonicalRepoCases: { raw: string; expected: string | null }[] =
  JSON.parse(
    readFileSync(
      new URL(
        "../../../archestra-rs/nocturne-core/src/canonical_repo_cases.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
