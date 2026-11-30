"use client";

import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useDataTableQueryParams } from "./use-data-table-query-params";

const mockPush = vi.fn();
const mockReplace = vi.fn();

vi.mock("@/lib/navigation");

function setSearchParams(params: URLSearchParams) {
  vi.mocked(useSearchParams).mockReturnValue(
    params as unknown as ReturnType<typeof useSearchParams>,
  );
}

describe("useDataTableQueryParams", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usePathname).mockReturnValue("/agents");
    vi.mocked(useRouter).mockReturnValue({
      push: mockPush,
      replace: mockReplace,
    } as unknown as ReturnType<typeof useRouter>);
    setSearchParams(new URLSearchParams());
  });

  it("returns default pagination values when query params are absent", () => {
    const { result } = renderHook(() => useDataTableQueryParams());

    expect(result.current.pageIndex).toBe(0);
    expect(result.current.pageSize).toBe(10);
    expect(result.current.offset).toBe(0);
  });

  it("parses page and pageSize from search params", () => {
    setSearchParams(new URLSearchParams("page=3&pageSize=25&search=models"));

    const { result } = renderHook(() => useDataTableQueryParams());

    expect(result.current.pageIndex).toBe(2);
    expect(result.current.pageSize).toBe(25);
    expect(result.current.offset).toBe(50);
    expect(result.current.searchParams.get("search")).toBe("models");
  });

  // A URL is typed and edited by hand. `?page=abc` used to become
  // `offset=NaN` (a 400 from the API) and "Page NaN of 3".
  it.each([
    ["page=abc", 0, 10],
    ["page=0", 0, 10],
    ["page=-1", 0, 10],
    ["page=1.5", 0, 10],
    ["page=2abc", 0, 10],
    ["page=3&pageSize=abc", 2, 10],
    ["page=3&pageSize=0", 2, 10],
    ["page=3&pageSize=-5", 2, 10],
    ["pageSize=100000", 0, 100],
    ["pageSize=7", 0, 7],
  ])("reads %s as a valid page and page size", (query, pageIndex, pageSize) => {
    setSearchParams(new URLSearchParams(query));

    const { result } = renderHook(() => useDataTableQueryParams());

    expect(result.current.pageIndex).toBe(pageIndex);
    expect(result.current.pageSize).toBe(pageSize);
    expect(result.current.offset).toBe(pageIndex * pageSize);
  });

  // Deleting the last row of the last page (or opening `?page=999`) makes
  // DataTable pull the page back. Pushed, that left the dead page in the
  // history: Back returned to it and was sent forward again, forever.
  it("pushes a page somebody chose and replaces a page the table corrected", () => {
    setSearchParams(new URLSearchParams("page=999&pageSize=10&search=trap"));
    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => {
      result.current.setPagination(
        { pageIndex: 1, pageSize: 10 },
        { reason: "correction" },
      );
    });
    expect(mockReplace).toHaveBeenCalledWith(
      "/agents?page=2&pageSize=10&search=trap",
      { scroll: false },
    );
    expect(mockPush).not.toHaveBeenCalled();

    act(() => {
      result.current.setPagination({ pageIndex: 0, pageSize: 10 });
    });
    expect(mockPush).toHaveBeenCalledWith(
      "/agents?page=1&pageSize=10&search=trap",
      { scroll: false },
    );
  });

  // Users kept its page size in `limit` before; saved links still work.
  it("reads an older page-size parameter and writes the current one", () => {
    setSearchParams(new URLSearchParams("limit=20"));
    const { result, rerender } = renderHook(() =>
      useDataTableQueryParams({ legacyPageSizeParam: "limit" }),
    );
    expect(result.current.pageSize).toBe(20);

    act(() => {
      result.current.setPagination({ pageIndex: 1, pageSize: 20 });
    });
    expect(mockPush).toHaveBeenCalledWith("/agents?page=2&pageSize=20", {
      scroll: false,
    });

    setSearchParams(new URLSearchParams("limit=20&pageSize=50"));
    rerender();
    expect(result.current.pageSize).toBe(50);
  });

  it("falls back to the table's own default page size", () => {
    setSearchParams(new URLSearchParams("pageSize=nope"));

    const { result } = renderHook(() =>
      useDataTableQueryParams({ defaultPageSize: 50 }),
    );

    expect(result.current.pageSize).toBe(50);
  });

  it("updates query params and removes empty values", () => {
    setSearchParams(new URLSearchParams("page=2&pageSize=10&search=agents"));

    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => {
      result.current.updateQueryParams({
        search: "tools",
        page: "1",
        pageSize: "",
      });
    });

    expect(mockPush).toHaveBeenCalledWith("/agents?page=1&search=tools", {
      scroll: false,
    });
  });

  it("pushes the bare pathname when all query params are removed", () => {
    setSearchParams(new URLSearchParams("page=1&pageSize=10"));

    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => {
      result.current.updateQueryParams({
        page: null,
        pageSize: undefined,
      });
    });

    expect(mockPush).toHaveBeenCalledWith("/agents", { scroll: false });
  });

  it("sets pagination using 1-indexed page values in the URL", () => {
    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => {
      result.current.setPagination({ pageIndex: 2, pageSize: 50 });
    });

    expect(mockPush).toHaveBeenCalledWith("/agents?page=3&pageSize=50", {
      scroll: false,
    });
  });

  it("returns a filtered listing to its first page", () => {
    setSearchParams(new URLSearchParams("page=3&pageSize=25&search=old"));
    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => result.current.setFilters({ status: "active", search: null }));

    // The page goes, the page size and the other filters stay.
    expect(mockPush).toHaveBeenCalledWith("/agents?pageSize=25&status=active", {
      scroll: false,
    });
  });

  it("keeps the page for URL state that leaves the rows alone", () => {
    setSearchParams(new URLSearchParams("page=3"));
    const { result } = renderHook(() => useDataTableQueryParams());

    act(() => result.current.updateQueryParams({ open: "row-7" }));

    expect(mockPush).toHaveBeenCalledWith("/agents?page=3&open=row-7", {
      scroll: false,
    });
  });

  it("reads a hand-edited page or page size that is not a number as the default", () => {
    setSearchParams(new URLSearchParams("page=abc&pageSize=xyz"));
    const { result } = renderHook(() => useDataTableQueryParams());

    expect(result.current.pageIndex).toBe(0);
    expect(result.current.pageSize).toBe(10);
  });

  it("updates pageIndex and pageSize synchronously while router navigation settles, and respects browser Back", () => {
    setSearchParams(new URLSearchParams("page=1&pageSize=10"));
    const { result, rerender } = renderHook(() => useDataTableQueryParams());

    act(() => {
      result.current.setPagination({ pageIndex: 0, pageSize: 20 });
    });

    // Before `useSearchParams` updates from the router roundtrip,
    // controlled controls (like Rows per page) already read the new size.
    expect(result.current.pageIndex).toBe(0);
    expect(result.current.pageSize).toBe(20);
    expect(result.current.offset).toBe(0);

    // Router commits `?page=1&pageSize=20`.
    setSearchParams(new URLSearchParams("page=1&pageSize=20"));
    rerender();
    expect(result.current.pageSize).toBe(20);

    // Browser Back returns to `?page=1&pageSize=10`; optimistic state is gone.
    setSearchParams(new URLSearchParams("page=1&pageSize=10"));
    rerender();
    expect(result.current.pageSize).toBe(10);
  });
});
