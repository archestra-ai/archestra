import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import NextKnowledgeFilesPage from "./page";

const mockFiles = vi.fn();
const mockDirectories = vi.fn();
const mockConfigured = vi.fn();
const mockDeleteFile = vi.fn();

vi.mock("@/lib/knowledge/knowledge-base.query", () => ({
  useIsKnowledgeBaseConfigured: () => mockConfigured(),
}));
vi.mock("@/lib/knowledge/knowledge-file.query", () => ({
  ROOT_DIRECTORY: "root",
  useKnowledgeFiles: (params: unknown) => mockFiles(params),
  useKnowledgeDirectories: () => mockDirectories(),
  useAllMatchingKnowledgeFiles: () => ({ data: [], isFetching: false }),
  useBulkDeleteKnowledgeItems: () => ({ mutate: vi.fn(), isPending: false }),
  useDeleteKnowledgeFile: () => ({
    mutateAsync: mockDeleteFile,
    isPending: false,
  }),
  useDeleteKnowledgeDirectory: () => ({
    mutateAsync: vi.fn(),
    isPending: false,
  }),
  useKnowledgePermissionSelection: () => ({ data: [], isLoading: false }),
}));
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/entity-labels.query");
vi.mock("@/components/list-filters/access-filter", () => ({
  useAccessFilterCategories: () => [],
}));
vi.mock("@/components/list-filters/labels-filter", () => ({
  useLabelsFilterCategory: () => ({
    id: "labels",
    label: "Labels",
    summary: "Any",
    active: false,
    onClear: () => {},
    panel: null,
  }),
}));
vi.mock("@/components/resource-scope-filter", () => ({
  useScopeFilterParams: () => ({ hasActiveScopeFilters: false }),
}));
vi.mock("@/components/kit/access/resource-list-actions", () => ({
  ResourceListActions: () => null,
}));
vi.mock("@/components/small-team-tier-banner", () => ({
  SmallTeamTierBanner: () => null,
}));
vi.mock("@/components/bulk-resource-access-dialog", () => ({
  BulkResourceAccessDialog: () => null,
}));
vi.mock("@/components/files/file-preview-dialog", () => ({
  FilePreviewDialog: ({ file }: { file?: { contentUrl: string } }) =>
    file ? <div>preview of {file.contentUrl}</div> : null,
}));
vi.mock("@/app/knowledge/files/_parts/upload-file-dialog", () => ({
  UploadFileDialog: ({ open }: { open: boolean }) =>
    open ? <div>upload dialog</div> : null,
}));
vi.mock("@/app/knowledge/files/_parts/directory-dialog", () => ({
  DirectoryDialog: () => null,
}));
vi.mock("@/app/knowledge/files/_parts/edit-file-dialog", () => ({
  EditFileDialog: () => null,
}));
vi.mock("@/app/knowledge/files/_parts/add-to-knowledge-base-dialog", () => ({
  AddToKnowledgeBaseDialog: () => null,
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const contracts = {
  id: "d-1",
  name: "Contracts",
  fileCount: 0,
  createdAt: "2026-12-01T00:00:00.000Z",
};
const handbook = {
  id: "f-1",
  filename: "handbook.pdf",
  mimeType: "application/pdf",
  labels: [],
  knowledgeBases: [{ id: "kb-1", name: "Handbook" }],
  createdAt: "2026-12-10T00:00:00.000Z",
};

let params: URLSearchParams;
const push = vi.fn();

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<
    typeof useRouter
  >);
  vi.mocked(usePathname).mockReturnValue("/next/knowledge/files");
  vi.mocked(useOrganization).mockReturnValue({
    data: {},
    isSuccess: true,
  } as unknown as ReturnType<typeof useOrganization>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
  } as ReturnType<typeof useHasPermissions>);
  mockConfigured.mockReturnValue(true);
  mockDirectories.mockReturnValue({
    data: [contracts],
    isSuccess: true,
    isFetching: false,
  });
  mockFiles.mockReturnValue({
    data: { data: [handbook], pagination: { total: 1 } },
    isSuccess: true,
    isFetching: false,
    isLoadingError: false,
    refetch: vi.fn(),
  });
});

describe("Knowledge > Files", () => {
  it("lists directories, then the loose files with their knowledge bases", () => {
    render(<NextKnowledgeFilesPage />);
    const rows = screen.getAllByRole("row").slice(1);
    expect(within(rows[0]).getByText("Contracts")).toBeTruthy();
    expect(within(rows[0]).getByText("0 files")).toBeTruthy();
    expect(within(rows[1]).getByText("handbook.pdf")).toBeTruthy();
    expect(within(rows[1]).getByText("Handbook")).toBeTruthy();
    // Only loose files at the top level; a directory's show when it opens.
    expect(mockFiles).toHaveBeenCalledWith(
      expect.objectContaining({ directoryId: "root" }),
    );
  });

  it("opens a directory through the URL and a file in its preview", async () => {
    render(<NextKnowledgeFilesPage />);
    await userEvent.click(screen.getByRole("button", { name: "Contracts" }));
    expect(push).toHaveBeenLastCalledWith(
      "/next/knowledge/files?directoryId=d-1",
      { scroll: false },
    );
    await userEvent.click(screen.getByRole("button", { name: "handbook.pdf" }));
    expect(
      screen.getByText("preview of /api/knowledge-files/f-1/content"),
    ).toBeTruthy();
  });

  it("inside a directory, goes back to all files and offers no new directory", async () => {
    params = new URLSearchParams("directoryId=d-1");
    render(<NextKnowledgeFilesPage />);
    expect(mockFiles).toHaveBeenCalledWith(
      expect.objectContaining({ directoryId: "d-1" }),
    );
    expect(screen.queryByRole("button", { name: "New directory" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "All files" }));
    expect(push).toHaveBeenLastCalledWith("/next/knowledge/files", {
      scroll: false,
    });
  });

  it("refuses document actions for an empty directory, saying why", async () => {
    render(<NextKnowledgeFilesPage />);
    await userEvent.click(
      screen.getByRole("checkbox", { name: "Select Contracts" }),
    );
    const add = screen.getByRole("button", { name: "Add to knowledge base" });
    expect(add.getAttribute("aria-disabled")).toBe("true");
    await userEvent.hover(add);
    expect(
      (
        await screen.findAllByText(
          "The selected directories have no documents in them yet.",
        )
      ).length,
    ).toBeGreaterThan(0);
  });

  it("confirms before deleting a file", async () => {
    mockDeleteFile.mockResolvedValue({ success: true });
    render(<NextKnowledgeFilesPage />);
    await userEvent.click(
      screen.getByRole("button", { name: "More actions for handbook.pdf" }),
    );
    await userEvent.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(mockDeleteFile).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: "Delete" }));
    expect(mockDeleteFile).toHaveBeenCalledWith("f-1");
  });

  it("starts with an upload when there is nothing yet", async () => {
    mockDirectories.mockReturnValue({
      data: [],
      isSuccess: true,
      isFetching: false,
    });
    mockFiles.mockReturnValue({
      data: { data: [], pagination: { total: 0 } },
      isSuccess: true,
      isFetching: false,
      isLoadingError: false,
      refetch: vi.fn(),
    });
    render(<NextKnowledgeFilesPage />);
    expect(screen.getByText("No files yet")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Upload files" }));
    expect(screen.getByText("upload dialog")).toBeTruthy();
  });
});
