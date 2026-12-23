// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise

import { describe, expect, test } from "vitest";
import { LOOKUP_HINT, nameLookup } from "./google-drive-lookup";

const look = (query: string, args: object = {}) =>
  nameLookup({ query, excludeContentSnippets: true, ...args });

describe("nameLookup", () => {
  test("reads a name, its words and a file type", () => {
    expect(look("title = 'Partner update'")).toEqual({
      query: "name = 'Partner update' and trashed = false",
      name: "partner update",
    });
    expect(
      look(
        "title contains 'Partner' and title contains 'update' and mimeType = 'text/plain'",
        { pageSize: 5, orderBy: "modifiedTime desc" },
      ),
    ).toEqual({
      query:
        "name contains 'Partner' and name contains 'update' and mimeType = 'text/plain' and trashed = false",
      name: "partner update",
    });
    expect(look(String.raw`title = 'Dana\'s plan'`)).toEqual({
      query: String.raw`name = 'Dana\'s plan' and trashed = false`,
      name: "dana's plan",
    });
  });

  test.each([
    "",
    "Partner update",
    "fullText contains 'Partner'",
    "title = 'Partner' or fullText contains 'salary'",
    "title = 'Partner' and fullText contains 'salary'",
    "title = 'Partner' and",
    "title = 'Partner' title = 'update'",
    "title = 'Partner' and title = 'update' and",
    "title = ''",
    "title != 'Partner'",
    "not title = 'Partner'",
    "(title = 'Partner')",
    "mimeType = 'text/plain'",
    "parentId = 'folder'",
    "owner = 'dana@corp.example'",
    "title = 'Dana's plan'",
    String.raw`title = 'Partner\'`,
    String.raw`title = 'Partner\\' or name contains 'a'`,
    `title = '${"a".repeat(1000)}'`,
  ])("leaves any other search to the ordinary rules: %s", (query) => {
    expect(look(query)).toBeUndefined();
  });

  test.each([
    { excludeContentSnippets: false },
    { excludeContentSnippets: undefined },
    { includeRichMetadata: true },
    { includeExternalityState: true },
    { pageToken: "next" },
    { somethingNew: 1 },
  ])("needs a call that asks for nothing else: %o", (args) => {
    expect(look("title = 'Partner update'", args)).toBeUndefined();
  });

  test("the hint teaches queries that count as lookups", () => {
    const queries = [...LOOKUP_HINT.matchAll(/`(title [^`]+)`/g)];
    expect(queries).toHaveLength(2);
    for (const [, query] of queries) expect(look(query)).toBeDefined();
  });
});
