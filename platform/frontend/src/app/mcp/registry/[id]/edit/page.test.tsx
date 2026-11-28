import { PLAYWRIGHT_MCP_CATALOG_ID } from "@archestra/shared";
import { render } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { useParams, useRouter } from "@/lib/navigation";
import McpCatalogItemEditRoute from "./page";

vi.mock("@/lib/navigation");
vi.mock("./page.client", () => ({ McpCatalogItemEditPage: () => null }));

it("redirects direct Playwright edit visits to the managed server details", () => {
  const replace = vi.fn();
  vi.mocked(useRouter).mockReturnValue({
    replace,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useParams).mockReturnValue({ id: PLAYWRIGHT_MCP_CATALOG_ID });

  render(<McpCatalogItemEditRoute />);

  expect(replace).toHaveBeenCalledWith(
    `/mcp/registry/${PLAYWRIGHT_MCP_CATALOG_ID}`,
  );
});
