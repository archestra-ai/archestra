"use client";

import {
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
} from "lucide-react";
import type * as React from "react";

import { Button } from "@/components/kit/button";
import { Select } from "@/components/kit/select";

const DEFAULT_PAGE_SIZES = [10, 20, 50, 100];

/**
 * The foot row of a paged list card: the total ("24 keys"), rows per page,
 * "Page 1 of 3" and first, previous, next and last. On a narrow card "Rows
 * per page" leaves first and the page and arrows stay (the card must be a
 * `TableCard`, which is the container it measures).
 *
 * Renders nothing while every row fits on the smallest page size, so a short
 * list has no pager, and a person who picked a large page size can still
 * get back.
 */
function Pagination({
  total,
  pageIndex,
  pageSize,
  onChange,
  noun,
  pageSizes = DEFAULT_PAGE_SIZES,
}: {
  total: number;
  /** The page shown, from 0. */
  pageIndex: number;
  pageSize: number;
  onChange: (next: { pageIndex: number; pageSize: number }) => void;
  /** Plural, for the total: "connections". */
  noun: string;
  pageSizes?: number[];
}) {
  if (total <= Math.min(...pageSizes)) return null;
  const pageCount = Math.max(1, Math.ceil(total / pageSize));
  const first = pageIndex === 0;
  const last = pageIndex >= pageCount - 1;
  const go = (index: number) => onChange({ pageIndex: index, pageSize });
  return (
    <nav
      aria-label="Pages"
      data-kit
      data-slot="pagination"
      className="flex flex-wrap items-center gap-x-6 gap-y-2 px-4 py-3"
    >
      <span className="flex-1 text-sm whitespace-nowrap text-muted-foreground">
        {total} {noun}
      </span>
      <div className="hidden items-center gap-2 @xl:flex">
        <p className="text-sm whitespace-nowrap text-muted-foreground">
          Rows per page
        </p>
        <Select
          aria-label="Rows per page"
          className="w-[88px]"
          value={String(pageSize)}
          onValueChange={(value) =>
            onChange({ pageIndex: 0, pageSize: Number(value) })
          }
          options={pageSizes.map((size) => ({
            value: String(size),
            label: String(size),
          }))}
        />
      </div>
      <div className="text-sm font-medium whitespace-nowrap">
        Page {pageIndex + 1} of {pageCount}
      </div>
      <div className="flex items-center gap-2">
        <PageButton
          label="Go to first page"
          disabled={first}
          onClick={() => go(0)}
        >
          <ChevronsLeft />
        </PageButton>
        <PageButton
          label="Go to previous page"
          disabled={first}
          onClick={() => go(pageIndex - 1)}
        >
          <ChevronLeft />
        </PageButton>
        <PageButton
          label="Go to next page"
          disabled={last}
          onClick={() => go(pageIndex + 1)}
        >
          <ChevronRight />
        </PageButton>
        <PageButton
          label="Go to last page"
          disabled={last}
          onClick={() => go(pageCount - 1)}
        >
          <ChevronsRight />
        </PageButton>
      </div>
    </nav>
  );
}

function PageButton({
  label,
  disabled,
  onClick,
  children,
}: {
  label: string;
  disabled: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <Button
      icon
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={onClick}
    >
      {children}
    </Button>
  );
}

export { DEFAULT_PAGE_SIZES, Pagination };
