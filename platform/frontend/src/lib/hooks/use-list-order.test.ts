import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  forgetListOrders,
  type ListWindowHook,
  useListNeighbours,
  useRememberListOrder,
} from "./use-list-order";

const href = (id: string) => `/next/pools/${id}`;

afterEach(() => forgetListOrders());

describe("list order", () => {
  it("steps through a list that remembered every id", () => {
    renderHook(() =>
      useRememberListOrder({
        list: "pools",
        filters: { search: "" },
        offset: 0,
        ids: ["a", "b", "c"],
        total: 3,
        ready: true,
      }),
    );
    const { result } = renderHook(() =>
      useListNeighbours({ list: "pools", id: "b", href }),
    );
    expect(result.current).toEqual({
      position: 2,
      total: 3,
      previousHref: "/next/pools/a",
      nextHref: "/next/pools/c",
    });
  });

  it("is null for a record the list didn't show, or another list", () => {
    renderHook(() =>
      useRememberListOrder({
        list: "pools",
        filters: {},
        offset: 0,
        ids: ["a"],
        total: 1,
        ready: true,
      }),
    );
    expect(
      renderHook(() => useListNeighbours({ list: "pools", id: "z", href }))
        .result.current,
    ).toBeNull();
    expect(
      renderHook(() => useListNeighbours({ list: "agents", id: "a", href }))
        .result.current,
    ).toBeNull();
  });

  it("fetches the window around a record at the edge of a page", () => {
    renderHook(() =>
      useRememberListOrder({
        list: "keys",
        filters: { search: "prod" },
        offset: 20,
        ids: ["k20", "k21"],
        total: 40,
        ready: true,
      }),
    );
    const useWindow = vi.fn<ListWindowHook<{ search: string }>>(
      ({ offset, enabled }) => ({
        ids: enabled
          ? [`k${offset}`, `k${offset + 1}`, `k${offset + 2}`]
          : undefined,
        total: 40,
      }),
    );
    const { result } = renderHook(() =>
      useListNeighbours({ list: "keys", id: "k21", href, useWindow }),
    );
    expect(useWindow).toHaveBeenCalledWith({
      filters: { search: "prod" },
      offset: 20,
      limit: 3,
      enabled: true,
    });
    expect(result.current?.nextHref).toBe("/next/pools/k22");
    expect(result.current?.position).toBe(22);
  });
});
