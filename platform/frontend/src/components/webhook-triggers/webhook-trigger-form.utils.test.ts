// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { describe, expect, it } from "vitest";
import {
  changedValues,
  fieldsToText,
  filtersToText,
  parseFields,
  parseFilters,
  parseGraceMinutes,
  parseSeconds,
} from "./webhook-trigger-form.utils";

describe("webhook trigger form text", () => {
  it("round-trips fields and filters", () => {
    const fields = { issueId: "/data/issue/id", project: "/data/project" };
    const filters = { "/action": ["created", "unresolved"] };
    expect(parseFields(fieldsToText(fields))).toEqual({
      ok: true,
      value: fields,
    });
    expect(parseFilters(filtersToText(filters))).toEqual({
      ok: true,
      value: filters,
    });
  });

  it("keeps an equals sign inside a filter value", () => {
    expect(parseFilters("/query = a=b")).toEqual({
      ok: true,
      value: { "/query": ["a=b"] },
    });
  });

  it("names the line it cannot read", () => {
    expect(parseFields("issueId data/issue/id")).toMatchObject({
      ok: false,
      error: expect.stringContaining("issueId data/issue/id"),
    });
    expect(parseFilters("/action =")).toMatchObject({ ok: false });
  });

  it("reads empty seconds as none", () => {
    expect(parseSeconds(" ")).toEqual({ ok: true, value: null });
    expect(parseSeconds("900")).toEqual({ ok: true, value: 900 });
    expect(parseSeconds("1.5")).toMatchObject({ ok: false });
  });

  it("refuses a field named twice", () => {
    expect(parseFields("a = /x\na = /y")).toMatchObject({
      ok: false,
      error: expect.stringContaining("“a”"),
    });
  });

  it("reads grace minutes as seconds, empty as zero", () => {
    expect(parseGraceMinutes("")).toEqual({ ok: true, value: 0 });
    expect(parseGraceMinutes("0")).toEqual({ ok: true, value: 0 });
    expect(parseGraceMinutes("10")).toEqual({ ok: true, value: 600 });
    expect(parseGraceMinutes("-1")).toMatchObject({
      ok: false,
      error: "Use a whole number of minutes.",
    });
  });
});

describe("changedValues", () => {
  it("keeps only what differs, ignoring object key order", () => {
    const current = {
      name: "CI",
      instructions: "Triage.\n",
      fields: { run: "/run", repo: "/repo" },
      cooldownSeconds: null,
    };
    expect(
      changedValues(
        {
          name: "CI",
          instructions: "Triage.\n",
          fields: { repo: "/repo", run: "/run" },
          cooldownSeconds: 600,
        },
        current,
      ),
    ).toEqual({ cooldownSeconds: 600 });
  });
});
