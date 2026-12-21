import { render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { useAvailableAgentCatalogTemplates } from "@/components/agent-pages/agent-catalog";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useRouter, useSearchParams } from "@/lib/navigation";
import NextNewAgentPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name", () => ({ useAppName: () => "Archestra" }));
vi.mock("@/components/agent-pages/agent-catalog", () => ({
  useAvailableAgentCatalogTemplates: vi.fn(),
}));
vi.mock("@/components/agent-form", () => ({
  AgentForm: ({ initialRuntimeId }: { initialRuntimeId?: string }) => (
    <input aria-label="Name" data-runtime={initialRuntimeId} />
  ),
}));

type Catalog = ReturnType<typeof useAvailableAgentCatalogTemplates>;

function listRuntimes(state: { loading: boolean }) {
  vi.mocked(useAvailableAgentCatalogTemplates).mockReturnValue({
    templates: state.loading
      ? []
      : [{ id: "claude-code", name: "Claude Code", initialValues: {} }],
    isLoading: state.loading,
    isError: false,
  } as unknown as Catalog);
}

beforeEach(() => {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams("from=claude-code") as never,
  );
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as never);
  vi.mocked(useFeature).mockReturnValue(true as never);
});

it("keeps the form that is open while the runtimes load again", () => {
  listRuntimes({ loading: true });
  const { rerender } = render(<NextNewAgentPage />);
  expect(screen.queryByLabelText("Name")).not.toBeInTheDocument();

  listRuntimes({ loading: false });
  rerender(<NextNewAgentPage />);
  const form = screen.getByLabelText("Name");
  expect(form).toHaveAttribute("data-runtime", "claude-code");

  listRuntimes({ loading: true });
  rerender(<NextNewAgentPage />);
  expect(screen.getByLabelText("Name")).toBe(form);
});
