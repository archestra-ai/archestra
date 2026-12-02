import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mockDeleteConnectorDocument = vi.fn();
const mockHandleApiError = vi.fn();

vi.mock("@archestra/shared/api-sdk", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@archestra/shared/api-sdk")>()),
  deleteConnectorDocument: (...args: unknown[]) =>
    mockDeleteConnectorDocument(...args),
}));

vi.mock("@/lib/utils/api", () => ({
  handleApiError: (...args: unknown[]) => mockHandleApiError(...args),
  throwOnApiError: (error: unknown) => {
    if (error) throw error;
  },
}));

vi.mock("sonner");

import { useDeleteConnectorDocument } from "./kb-document.query";

function createWrapper(queryClient: QueryClient) {
  return ({ children }: { children: React.ReactNode }) => (
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  );
}

describe("kb-document query hooks", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("deletes a connector document and invalidates related queries", async () => {
    mockDeleteConnectorDocument.mockResolvedValue({
      data: { success: true },
      error: null,
    });

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = vi.spyOn(queryClient, "invalidateQueries");

    const { result } = renderHook(() => useDeleteConnectorDocument(), {
      wrapper: createWrapper(queryClient),
    });

    await act(async () => {
      await result.current.mutateAsync({
        id: "connector-1",
        docId: "doc-1",
      });
    });

    expect(mockDeleteConnectorDocument).toHaveBeenCalledWith({
      path: {
        id: "connector-1",
        docId: "doc-1",
      },
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["connector-documents", "connector-1"],
    });
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: ["connectors", "connector-1"],
    });
    expect(toast.success).toHaveBeenCalledWith("Document deleted successfully");
  });
});
