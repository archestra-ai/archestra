import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { usePathname, useSearchParams } from "@/lib/navigation";

vi.mock("@/lib/navigation");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/secrets.query", () => ({
  useSecretsType: () => ({ data: { type: "DB" } }),
}));
// The section list as an admin sees it without Vault: no Secrets entry.
vi.mock("./settings-tabs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./settings-tabs")>()),
  useSettingsTabs: () => [
    { label: "MCP", href: "/settings/mcp" },
    { label: "Agents", href: "/settings/agents" },
  ],
}));

import SettingsLayout from "./layout";

beforeEach(() => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as ReturnType<typeof useSearchParams>,
  );
});

function renderAt(pathname: string) {
  vi.mocked(usePathname).mockReturnValue(pathname);
  return render(
    <SettingsLayout>
      <div>page</div>
    </SettingsLayout>,
  );
}

it("names a route the section list leaves out from the route, not as a bare Settings", () => {
  renderAt("/settings/secrets");

  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Secrets",
  );
  expect(
    screen.getByText("The secrets manager this deployment stores secrets in."),
  ).toBeInTheDocument();
});

it("keeps a section's own page under its own header, and an unknown route under Settings", () => {
  const { unmount } = renderAt("/settings/agents/runtimes");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Runtimes",
  );
  unmount();

  renderAt("/settings/no-such-page");
  expect(screen.getByRole("heading", { level: 1 })).toHaveTextContent(
    "Settings",
  );
});
