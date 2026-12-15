import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { createMock, updateMock } = vi.hoisted(() => ({
  createMock: vi.fn(),
  updateMock: vi.fn(),
}));

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  createInternalMcpCatalogItem: createMock,
  updateInternalMcpCatalogItem: updateMock,
}));
vi.mock("sonner");

import {
  useCreateInternalMcpCatalogItem,
  useUpdateInternalMcpCatalogItem,
} from "./internal-mcp-catalog.query";

function wrapper({ children }: { children: ReactNode }) {
  const queryClient = new QueryClient({
    defaultOptions: { mutations: { retry: false } },
  });
  return (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

const PULL = {
  number: 41,
  url: "https://github.com/example/policies/pull/41",
};

async function clone(guardrailsRules: unknown) {
  createMock.mockResolvedValue({
    data: { id: "clone-id", name: "payments_launch", guardrailsRules },
  });
  const { result } = renderHook(() => useCreateInternalMcpCatalogItem(), {
    wrapper,
  });
  await act(() =>
    result.current.mutateAsync({ name: "payments_launch" } as never),
  );
}

async function rename(guardrailsRules: unknown) {
  updateMock.mockResolvedValue({
    data: { id: "server-id", name: "payments_ops", guardrailsRules },
  });
  const { result } = renderHook(() => useUpdateInternalMcpCatalogItem(), {
    wrapper,
  });
  await act(() =>
    result.current.mutateAsync({
      id: "server-id",
      data: { name: "payments_ops" },
    } as never),
  );
}

async function move(
  guardrailsRules: unknown,
  guardrailsOnMove?: "replace" | "keep",
) {
  updateMock.mockResolvedValue({
    data: { id: "server-id", name: "payments_api", guardrailsRules },
  });
  const { result } = renderHook(() => useUpdateInternalMcpCatalogItem(), {
    wrapper,
  });
  await act(() =>
    result.current.mutateAsync({
      id: "server-id",
      data: {
        name: "payments_api",
        environmentId: null,
        ...(guardrailsOnMove ? { guardrailsOnMove } : {}),
      },
      environmentBefore: "env-launch",
    } as never),
  );
}

describe("what became of a server's Guardrails rules on a clone or a rename", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("a clone that carried them says so, with the pull request one click away when one merged", async () => {
    await clone({ state: "applied" });
    expect(toast.success).toHaveBeenCalledWith(
      "Guardrails rules copied to the clone",
      { duration: 15_000 },
    );

    vi.mocked(toast.success).mockClear();
    await clone({ state: "applied", pullRequest: PULL });
    expect(toast.success).toHaveBeenCalledWith(
      "Guardrails rules copied to the clone",
      expect.objectContaining({
        description: "Pull request #41 merged and applied.",
        action: expect.objectContaining({ label: "View pull request" }),
      }),
    );
  });

  it("a rename whose pull request still merges says what it waits for", async () => {
    await rename({
      state: "pending",
      pullRequest: { ...PULL, number: 42 },
      reason:
        "It merges by itself once its checks pass, and Git sync applies it right after.",
    });
    expect(toast.info).toHaveBeenCalledWith(
      "Moving Guardrails rules to the new name",
      expect.objectContaining({
        description:
          "Pull request #42. It merges by itself once its checks pass, and Git sync applies it right after.",
        action: expect.objectContaining({ label: "View pull request" }),
      }),
    );
  });

  it("a move says its rules moved with the server, or that it follows the rules already there, and never speaks of a new name", async () => {
    await move({ state: "applied" });
    expect(toast.success).toHaveBeenLastCalledWith(
      "Guardrails rules moved with the server",
      { duration: 15_000 },
    );

    await move({ state: "applied" }, "keep");
    expect(toast.success).toHaveBeenLastCalledWith(
      "The server follows the rules its new environment already had",
      { duration: 15_000 },
    );

    await move({ state: "failed", reason: "They stay where they were." });
    expect(toast.error).toHaveBeenLastCalledWith(
      "Could not move Guardrails rules to the new environment",
      { description: "They stay where they were.", duration: 15_000 },
    );
  });

  it("one that could not carry them says why, and a rename that had none says nothing", async () => {
    await clone({ state: "failed", reason: "GitHub refused the pull request" });
    expect(toast.error).toHaveBeenCalledWith(
      "Could not copy Guardrails rules to the clone",
      { description: "GitHub refused the pull request", duration: 15_000 },
    );

    vi.clearAllMocks();
    await rename(undefined);
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.info).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });
});
