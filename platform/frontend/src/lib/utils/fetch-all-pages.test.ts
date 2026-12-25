import { describe, expect, it } from "vitest";
import { API_PAGE_SIZE, fetchAllPages } from "./fetch-all-pages";

function listOf(count: number) {
  const rows = Array.from({ length: count }, (_, i) => i);
  const offsets: number[] = [];
  const fetchPage = async ({
    limit,
    offset,
  }: {
    limit: number;
    offset: number;
  }) => {
    offsets.push(offset);
    return { data: rows.slice(offset, offset + limit), total: rows.length };
  };
  return { fetchPage, offsets };
}

describe("fetchAllPages", () => {
  it("reads every page of a list longer than one page", async () => {
    const { fetchPage, offsets } = listOf(250);

    const rows = await fetchAllPages(fetchPage);

    expect(rows).toHaveLength(250);
    expect(rows.at(-1)).toBe(249);
    expect(offsets).toEqual([0, 100, 200]);
  });

  it("stops at the total when the last page is exactly full", async () => {
    const { fetchPage, offsets } = listOf(2 * API_PAGE_SIZE);

    const rows = await fetchAllPages(fetchPage);

    expect(rows).toHaveLength(200);
    expect(offsets).toEqual([0, 100]);
  });

  it("reads one request for an empty list", async () => {
    const { fetchPage, offsets } = listOf(0);

    expect(await fetchAllPages(fetchPage)).toEqual([]);
    expect(offsets).toEqual([0]);
  });
});
