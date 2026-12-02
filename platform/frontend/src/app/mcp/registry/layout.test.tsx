import { render } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import McpCatalogLayout from "./layout";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name");

describe("McpCatalogLayout", () => {
  const replace = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(usePathname).mockReturnValue("/mcp/registry");
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
  });

  it("redirects retired attention-tab links to the attention filter", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("tab=attention") as ReturnType<
        typeof useSearchParams
      >,
    );

    render(
      <McpCatalogLayout>
        <div>Registry content</div>
      </McpCatalogLayout>,
    );

    expect(replace).toHaveBeenCalledWith(
      "/mcp/registry?status=needs-my-action",
      { scroll: false },
    );
  });
});
