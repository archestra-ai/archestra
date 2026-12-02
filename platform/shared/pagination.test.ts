import { describe, expect, test } from "vitest";
import { calculatePaginationMeta } from "./pagination";

describe("pagination", () => {
  describe("calculatePaginationMeta", () => {
    test("should calculate metadata for first page", () => {
      const meta = calculatePaginationMeta(100, { limit: 20, offset: 0 });

      expect(meta).toEqual({
        currentPage: 1,
        limit: 20,
        total: 100,
        totalPages: 5,
        hasNext: true,
        hasPrev: false,
      });
    });

    test("should handle partial last page", () => {
      const meta = calculatePaginationMeta(95, { limit: 20, offset: 80 });

      expect(meta).toEqual({
        currentPage: 5,
        limit: 20,
        total: 95,
        totalPages: 5,
        hasNext: false,
        hasPrev: true,
      });
    });

    test("should handle empty result set", () => {
      const meta = calculatePaginationMeta(0, { limit: 20, offset: 0 });

      expect(meta).toEqual({
        currentPage: 1,
        limit: 20,
        total: 0,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      });
    });

    test("should handle custom limit", () => {
      const meta = calculatePaginationMeta(250, { limit: 50, offset: 100 });

      expect(meta).toEqual({
        currentPage: 3,
        limit: 50,
        total: 250,
        totalPages: 5,
        hasNext: true,
        hasPrev: true,
      });
    });
  });
});
