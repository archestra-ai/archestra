import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import type { BlobProvider } from "@/lib/blob-provider.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { BlobProvidersTable } from "./blob-providers-table";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");

const providers: BlobProvider[] = Array.from({ length: 24 }, (_, index) => ({
  id: `provider-${index}`,
  organizationId: "org",
  name: `Exports ${String(index).padStart(2, "0")}`,
  type: "s3",
  config: {
    type: "s3",
    bucket: "finops-exports",
    region: "eu-west-1",
    keyPrefix: "",
    endpoint: null,
    forcePathStyle: false,
    authMethod: "default_chain",
    roleArn: null,
    externalId: null,
  },
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
  hasCredentials: false,
  usedBy: { costExports: [] },
}));

/** Renders the table in a container `width` pixels wide. */
function renderTable(width?: number) {
  if (width !== undefined) {
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(
      width,
    );
    vi.stubGlobal(
      "ResizeObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
  }
  return render(
    <BlobProvidersTable
      providers={providers}
      isLoading={false}
      onEdit={vi.fn()}
      onDelete={vi.fn()}
      onTest={vi.fn()}
      onBulkDelete={vi.fn()}
      testingIds={new Set()}
      testResults={{}}
    />,
  );
}

const headers = () =>
  screen.getAllByRole("columnheader").map((header) => header.textContent);

beforeEach(() => {
  vi.mocked(usePathname).mockReturnValue("/settings/blob-providers");
  vi.mocked(useRouter).mockReturnValue({
    replace: vi.fn(),
    push: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows every column in the settings column of a 1200px window", () => {
  renderTable(666);

  expect(headers().slice(1)).toEqual([
    "Name",
    "Destination",
    "Signs in as",
    "Actions",
  ]);
});

it.each([
  ["a 1024px window", 490],
  ["a 768px window", 478],
  ["a phone window", 356],
])(
  "keeps every column visible and scrolls horizontally in %s",
  (_window, width) => {
    renderTable(width);

    expect(headers().slice(1)).toEqual([
      "Name",
      "Destination",
      "Signs in as",
      "Actions",
    ]);
    const scrollRegion = screen.getByRole("region", {
      name: "Scrollable table",
    });
    expect(scrollRegion).toHaveAttribute("tabindex", "0");
    expect(scrollRegion.parentElement).toHaveAttribute("data-scroll-right");
    const row = screen.getByRole("row", { name: /Exports 00/ });
    expect(
      within(row).getByRole("button", { name: /Test connection/ }),
    ).toBeInTheDocument();
  },
);

it("offers every provider by its count once a whole page is ticked", async () => {
  const user = userEvent.setup();
  renderTable();

  await user.click(
    screen.getByRole("checkbox", {
      name: "Select all blob providers on this page",
    }),
  );

  // Nothing narrows the list, so the offer names no filter.
  expect(
    screen.getByRole("button", { name: "Select all 24 blob providers." }),
  ).toBeInTheDocument();
  expect(
    screen.getByText("10 blob providers on this page selected."),
  ).toBeInTheDocument();
});
