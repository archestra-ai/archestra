import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import type { DashboardChart } from "@/components/kit/dashboard-chart";
import {
  DashboardPage,
  type DashboardTile,
} from "@/components/kit/dashboard-page";
import { Table, TableBody, Td, Tr } from "@/components/kit/table";

vi.mock("@/lib/navigation", () => ({ usePathname: () => "/next/example" }));

describe("DashboardPage", () => {
  it("shows the title, the controls, the tiles with their change, and the table", () => {
    show({
      tiles: [
        { label: "Spend", value: "$120.00", change: 0.25 },
        { label: "Requests", value: "1.2K", change: -0.5 },
        { label: "People", value: "4", change: null },
        { label: "Tokens", value: "–", pending: true },
      ],
    });
    expect(
      screen.getByRole("heading", { level: 1, name: "Usage" }),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Range" })).toBeVisible();
    expect(screen.getByRole("button", { name: "View" })).toBeVisible();

    const spend = tile("Spend");
    expect(within(spend).getByText("$120.00")).toBeVisible();
    expect(within(spend).getByText("25% up on previous period")).toBeVisible();
    expect(
      within(tile("Requests")).getByText("50% down on previous period"),
    ).toBeVisible();
    expect(within(tile("People")).queryByText(/previous/)).toBeNull();
    expect(within(tile("Tokens")).queryByText("–")).toBeNull();

    expect(screen.getByRole("cell", { name: "Row one" })).toBeVisible();
  });

  it("names every series in a legend, and none for one series", () => {
    show({
      charts: [
        chart({ title: "By model", series: [series("a"), series("b")] }),
        chart({ title: "Over time", series: [series("only")] }),
      ],
    });
    const legend = screen.getByRole("list", { name: "By model legend" });
    expect(within(legend).getByText("Series a")).toBeVisible();
    expect(within(legend).getByText("Series b")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Over time legend" })).toBeNull();
  });

  it("says why a chart is empty", () => {
    show({
      charts: [
        chart({
          series: [{ key: "a", label: "A", values: [0, 0] }],
          empty: "No spend in this range.",
        }),
      ],
    });
    expect(screen.getByText("No spend in this range.")).toBeVisible();
  });

  it("puts exports and links in the ⋯ menu", async () => {
    const onSelect = vi.fn();
    show({ menu: [{ label: "Download CSV", onSelect }] });
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(
      await screen.findByRole("menuitem", { name: "Download CSV" }),
    );
    expect(onSelect).toHaveBeenCalledOnce();
  });

  it.each([
    ["one tile", { tiles: tiles(1) }, /2 to 4 tiles/],
    ["five tiles", { tiles: tiles(5) }, /2 to 4 tiles/],
    [
      "five charts",
      { charts: [1, 2, 3, 4, 5].map((n) => chart({ title: `C${n}` })) },
      /up to 4 charts/,
    ],
    [
      "a half chart alone",
      { charts: [chart({ half: true }), chart({ title: "Full" })] },
      /in pairs/,
    ],
    [
      "nine series",
      {
        charts: [
          chart({
            series: Array.from({ length: 9 }, (_, n) => series(String(n))),
          }),
        ],
      },
      /at most 8/,
    ],
    [
      "lines over names",
      { charts: [chart({ axis: { type: "category", labels: ["x"] } })] },
      /over time only/,
    ],
  ])("refuses %s", (_, props, message) => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(() => show(props)).toThrow(message);
  });
});

// ===

function show(
  props: {
    tiles?: DashboardTile[];
    charts?: DashboardChart[];
    menu?: { label: string; onSelect: () => void }[];
  } = {},
) {
  return render(
    <DashboardPage
      title="Usage"
      timeRange={<button type="button">Range</button>}
      filter={<button type="button">View</button>}
      menu={props.menu}
      tiles={props.tiles ?? tiles(2)}
      charts={props.charts}
      table={
        <Table>
          <TableBody>
            <Tr>
              <Td>Row one</Td>
            </Tr>
          </TableBody>
        </Table>
      }
    />,
  );
}

function tile(label: string) {
  const term = screen.getByText(label);
  const box = term.closest<HTMLElement>('[data-slot="dashboard-tile"]');
  if (!box) throw new Error(`No tile ${label}`);
  return box;
}

function tiles(count: number): DashboardTile[] {
  return Array.from({ length: count }, (_, n) => ({
    label: `Tile ${n}`,
    value: String(n),
  }));
}

function series(name: string) {
  return { key: name, label: `Series ${name}`, values: [1, 2] };
}

function chart(overrides: Partial<DashboardChart> = {}): DashboardChart {
  return {
    title: "Chart",
    kind: "line",
    axis: { type: "time", labels: ["Oct 1", "Oct 2"] },
    series: [series("a")],
    format: String,
    ...overrides,
  };
}
