import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import {
  BulkActions,
  BulkActionsBar,
  type SelectAllMatching,
} from "./bulk-actions-bar";

describe("BulkActionsBar", () => {
  it("renders no bar until something is selected", () => {
    const { container, rerender } = render(
      <BulkActionsBar count={0} noun="skill">
        <button type="button">Delete</button>
      </BulkActionsBar>,
    );

    expect(screen.queryByRole("button", { name: "Delete" })).toBeNull();

    // The live region is still mounted at zero, so the first selection is
    // announced as a change to an existing region rather than silently
    // inserted with its text already in place.
    const liveRegion = container.querySelector('[aria-live="polite"]');
    expect(liveRegion).not.toBeNull();
    expect(liveRegion?.textContent).toBe("");

    rerender(
      <BulkActionsBar count={2} noun="skill">
        <button type="button">Delete</button>
      </BulkActionsBar>,
    );

    expect(screen.getByRole("button", { name: "Delete" })).toBeTruthy();
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe(
      "2 skills selected",
    );
  });

  it("pluralizes the count, honouring an irregular plural", () => {
    // The wording appears twice by design — once in the live region, once
    // visibly — so assert on the visible count rather than the document.
    const visibleCount = () => screen.getByTestId("count").textContent;

    const { rerender } = render(
      <BulkActionsBar count={1} noun="skill" countTestId="count" />,
    );
    expect(visibleCount()).toBe("1 skill selected");

    rerender(<BulkActionsBar count={3} noun="skill" countTestId="count" />);
    expect(visibleCount()).toBe("3 skills selected");

    rerender(
      <BulkActionsBar
        count={3}
        noun="entry"
        plural="entries"
        countTestId="count"
      />,
    );
    expect(visibleCount()).toBe("3 entries selected");
  });

  it("shows a caller-supplied label when the action count differs from the row count", () => {
    // One directory is ticked, but the action applies to the 7 documents in it.
    render(
      <BulkActionsBar
        count={1}
        noun="document"
        label="7 documents selected"
        countTestId="count"
      />,
    );

    expect(screen.getByTestId("count").textContent).toBe(
      "7 documents selected",
    );
    expect(screen.queryByText("1 document selected")).toBeNull();
  });

  it("offers Clear only when the caller can handle it", () => {
    const onClear = vi.fn();
    const { rerender } = render(<BulkActionsBar count={2} noun="skill" />);
    expect(screen.queryByRole("button", { name: "Clear" })).toBeNull();

    rerender(<BulkActionsBar count={2} noun="skill" onClear={onClear} />);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledTimes(1);
  });

  it("reserves a compact in-flow slot by default for collection actions", () => {
    // Layout (height, spacing, mobile scroll) is measured in a real browser by
    // tests-integration/bulk-actions-bar.spec.ts.
    const { container, rerender } = render(
      <BulkActions count={0} noun="skill" countTestId="count" />,
    );

    expect(
      container.querySelector('[data-slot="bulk-actions-bar"]'),
    ).not.toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')?.textContent).toBe(
      "",
    );

    rerender(<BulkActions count={2} noun="skill" countTestId="count" />);

    expect(screen.getByTestId("count").textContent).toBe("2 skills selected");
  });

  it("lets a caller-owned contextual toolbar render the compact bar without an empty reserved slot", () => {
    const { container, rerender } = render(
      <BulkActions count={0} noun="skill" reserveSpace={false} />,
    );

    expect(
      container.querySelector('[data-slot="bulk-actions-bar"]'),
    ).toBeNull();
    expect(container.querySelector('[aria-live="polite"]')).not.toBeNull();

    rerender(
      <BulkActions
        count={1}
        noun="skill"
        reserveSpace={false}
        countTestId="count"
      />,
    );

    expect(screen.getByTestId("count").textContent).toBe("1 skill selected");
  });

  it("blocks an ID-list action above the default bulk limit", () => {
    render(
      <BulkActions count={501} noun="skill">
        <button type="button">Delete</button>
      </BulkActions>,
    );

    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    expect(
      screen.getByText("Select at most 500 items at a time."),
    ).toBeVisible();
  });

  it("disables actions while the matching set or mutation is busy", () => {
    render(
      <BulkActions count={2} noun="skill" busy>
        <button type="button">Delete</button>
      </BulkActions>,
    );

    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });

  describe("selecting past the current page", () => {
    // A full page of ten ticked rows, out of 203 that match.
    const matching = (
      over: Partial<SelectAllMatching> = {},
    ): SelectAllMatching => ({
      total: 203,
      pageFullySelected: true,
      pageCount: 10,
      active: false,
      onSelectAll: vi.fn(),
      ...over,
    });

    const selectAll = (over: Partial<Parameters<typeof BulkActionsBar>[0]>) =>
      render(
        <BulkActionsBar
          count={10}
          noun="skill"
          countTestId="count"
          selectAllMatching={matching({
            matchDescription: "match this search query",
          })}
          {...over}
        />,
      );

    const offer = () => screen.queryByRole("button", { name: /^Select all/ });

    it("offers the whole matching set once the page is exhausted", () => {
      selectAll({});

      expect(offer()?.textContent).toBe(
        "Select all 203 skills that match this search query.",
      );
      // The count is already in the bar's label; the offer does not repeat it.
      expect(screen.queryByText(/on this page selected/)).toBeNull();
    });

    it("ends the offer at the count when nothing narrows the table", () => {
      selectAll({ selectAllMatching: matching({ matchDescription: null }) });

      expect(offer()?.textContent).toBe("Select all 203 skills.");
    });

    it("states the page's count, not the whole selection, when rows of other pages are ticked too", () => {
      selectAll({ count: 12 });

      expect(screen.getByTestId("count").textContent).toBe(
        "12 skills selected",
      );
      expect(screen.getByText("10 skills on this page selected.")).toBeTruthy();
    });

    it("states the ticked rows of a page that holds a row that cannot be ticked", () => {
      // Ten rows on screen, one of them the admin's own: nine can be ticked,
      // and nine is what the sentence says.
      selectAll({ count: 9, selectAllMatching: matching({ pageCount: 9 }) });

      expect(screen.getByText("9 skills on this page selected.")).toBeTruthy();
      expect(screen.queryByText(/^Every /)).toBeNull();
    });

    it("stays quiet until every row on the page is ticked", () => {
      selectAll({
        selectAllMatching: matching({ pageFullySelected: false, pageCount: 9 }),
      });

      expect(offer()).toBeNull();
    });

    it("withholds the escalation while bulk actions are busy", () => {
      selectAll({ busy: true });

      expect(offer()).toBeNull();
    });

    it("stays quiet when the page already holds everything that matches", () => {
      selectAll({
        count: 203,
        selectAllMatching: matching({ pageCount: 203 }),
      });

      expect(offer()).toBeNull();
    });

    it("withholds the offer when the batch would exceed what the action can carry", () => {
      selectAll({
        selectAllMatching: matching({
          total: 501,
          max: 500,
        }),
      });

      expect(offer()).toBeNull();
    });

    /**
     * The counterpart to the test above: `max` exists for callers that send an
     * id list, and a caller that sends the FILTER instead has no such ceiling.
     * Withholding the offer there would hide the escalation from exactly the
     * corpora it exists for — a connector with 22,921 documents.
     */
    it("offers the whole set however large it is when no cap is declared", () => {
      selectAll({
        noun: "document",
        selectAllMatching: matching({
          total: 22_921,
        }),
      });

      expect(offer()?.textContent).toContain("22921");
    });

    it("reports the whole set once escalated, and stops re-offering it", () => {
      const onSelectAll = vi.fn();
      selectAll({
        selectAllMatching: matching({
          active: true,
          onSelectAll,
          matchDescription: "match this search query",
        }),
      });

      expect(screen.getByTestId("count").textContent).toBe(
        "All 203 skills selected",
      );
      expect(offer()).toBeNull();
    });

    it("escalates through the caller's handler", () => {
      const onSelectAll = vi.fn();
      selectAll({
        selectAllMatching: matching({
          onSelectAll,
        }),
      });

      fireEvent.click(screen.getByRole("button", { name: /^Select all/ }));
      expect(onSelectAll).toHaveBeenCalledTimes(1);
    });
  });
});
