import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useParams,
  usePathname,
  useRouter,
  useSearchParams,
} from "@/lib/navigation";
import { useOrganization } from "@/lib/organization.query";
import NextConnectorPage from "./page";

const mockConnector = vi.fn();
const mockRuns = vi.fn();
const mockSync = vi.fn();
const mockForceResync = vi.fn();
const mockCancel = vi.fn();

vi.mock("@/lib/knowledge/connector.query", () => ({
  useConnector: () => mockConnector(),
  useConnectorRuns: (params: unknown) => mockRuns(params),
  useConnectorPermissionCoverage: () => ({
    data: { permissionSyncRunning: false, failClosedDocuments: 7 },
  }),
  useSyncConnector: () => ({ mutate: mockSync, isPending: false }),
  useForceResyncConnector: () => ({
    mutate: mockForceResync,
    isPending: false,
  }),
  useTestConnectorConnection: () => ({ mutate: vi.fn(), isPending: false }),
  useTriggerPermissionSync: () => ({ mutate: vi.fn(), isPending: false }),
  useCancelConnectorRun: () => ({ mutateAsync: mockCancel, isPending: false }),
}));
vi.mock("@/lib/navigation");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/hooks/use-app-name");
// The old page's tables and notices are embedded as they are; their own
// tests cover them. Here they only mark where they render.
vi.mock("@/app/knowledge/connectors/_parts/connector-documents-table", () => ({
  ConnectorDocumentsTable: () => <div>documents table</div>,
}));
vi.mock("@/app/knowledge/connectors/_parts/connector-members-table", () => ({
  ConnectorMembersTable: () => <div>members table</div>,
}));
vi.mock(
  "@/app/knowledge/connectors/_parts/connector-user-groups-table",
  () => ({ ConnectorUserGroupsTable: () => <div>groups table</div> }),
);
vi.mock(
  "@/app/knowledge/connectors/_parts/connector-unassigned-users-alert",
  () => ({ ConnectorUnassignedUsersAlert: () => <div>unassigned alert</div> }),
);
vi.mock("@/app/knowledge/connectors/_parts/gdrive-connection-card", () => ({
  GoogleDriveConnectionCard: () => null,
}));
vi.mock(
  "@/app/knowledge/connectors/_parts/connector-embedding-model-notice",
  () => ({ ConnectorEmbeddingModelNotice: () => null }),
);
vi.mock(
  "@/app/knowledge/connectors/_parts/connector-document-ocr-notice",
  () => ({ ConnectorDocumentOcrNotice: () => null }),
);
vi.mock(
  "@/app/knowledge/connectors/_parts/connector-run-details-dialog",
  () => ({
    ConnectorRunDetailsDialog: ({ runId }: { runId: string | null }) =>
      runId ? <div>logs of {runId}</div> : null,
  }),
);
vi.mock("@/app/knowledge/knowledge-bases/_parts/edit-connector-dialog", () => ({
  EditConnectorDialog: ({ open }: { open: boolean }) =>
    open ? <div>edit dialog</div> : null,
}));

Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

const connector = {
  id: "c-1",
  name: "Engineering wiki",
  description: "Everything engineering writes down",
  connectorType: "confluence",
  labels: [],
  enabled: true,
  lastSyncStatus: "success",
  lastSyncAt: "2026-12-19T10:00:00.000Z",
  schedule: "0 */6 * * *",
  totalDocsIngested: 4210,
  syncPermissionsFromSource: false,
  permissionSyncIntervalSeconds: 3600,
  lastPermissionSyncAt: null,
  createdBy: { id: "u-1", name: "Ada Lovelace", email: "ada@example.com" },
};

const run = {
  id: "run-1",
  runType: "content",
  status: "running",
  startedAt: "2026-12-19T10:00:00.000Z",
  completedAt: null,
  documentsProcessed: 10,
  documentsIngested: 4,
  totalItems: 100,
  itemErrors: 0,
  error: null,
};

let params: URLSearchParams;
const push = vi.fn();

function runsOf(
  rows: unknown[],
  queued = { content: false, permission: false },
) {
  return {
    data: { data: rows, pagination: { total: rows.length }, queued },
    isSuccess: true,
    isFetching: false,
    isLoadingError: false,
    refetch: vi.fn(),
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  params = new URLSearchParams();
  vi.mocked(useSearchParams).mockImplementation(
    () => params as unknown as ReturnType<typeof useSearchParams>,
  );
  // Dialog deep links (`?run=`, `?edit`) replace the entry rather than push.
  vi.mocked(useRouter).mockReturnValue({
    push,
    replace: push,
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(usePathname).mockReturnValue("/next/knowledge/connectors/c-1");
  vi.mocked(useParams).mockReturnValue({ id: "c-1" });
  vi.mocked(useOrganization).mockReturnValue({
    data: {},
    isSuccess: true,
  } as unknown as ReturnType<typeof useOrganization>);
  mockConnector.mockReturnValue({ data: connector, isPending: false });
  mockRuns.mockReturnValue(runsOf([run]));
});

describe("Knowledge > connector", () => {
  it("names the connector with its facts and goes back to Connectors", () => {
    render(<NextConnectorPage />);
    expect(
      screen.getByRole("heading", { name: "Engineering wiki" }),
    ).toBeTruthy();
    expect(screen.getByText("Everything engineering writes down")).toBeTruthy();
    expect(screen.getByText("4,210 documents")).toBeTruthy();
    expect(screen.getByText("Created by Ada Lovelace")).toBeTruthy();
    expect(
      screen.getByRole("link", { name: /Knowledge/ }).getAttribute("href"),
    ).toBe("/next/knowledge/connectors");
  });

  it("goes back to the knowledge bases when it was opened from one", () => {
    params = new URLSearchParams("from=knowledge-bases");
    render(<NextConnectorPage />);
    expect(
      screen.getByRole("link", { name: /Knowledge/ }).getAttribute("href"),
    ).toBe("/next/knowledge/knowledge-bases");
  });

  it("syncs on demand, and says so while a sync runs", async () => {
    render(<NextConnectorPage />);
    await userEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(mockSync).toHaveBeenCalledWith("c-1");

    mockConnector.mockReturnValue({
      data: { ...connector, lastSyncStatus: "running" },
      isPending: false,
    });
    render(<NextConnectorPage />);
    const syncing = screen.getByRole("button", { name: "Syncing…" });
    expect((syncing as HTMLButtonElement).disabled).toBe(true);
  });

  it("confirms a forced re-sync", async () => {
    render(<NextConnectorPage />);
    await userEvent.click(screen.getByRole("button", { name: "More actions" }));
    await userEvent.click(
      screen.getByRole("menuitem", { name: /Force re-sync/ }),
    );
    expect(mockForceResync).not.toHaveBeenCalled();
    await userEvent.click(
      screen.getByRole("button", { name: "Force re-sync" }),
    );
    expect(mockForceResync).toHaveBeenCalledWith("c-1");
  });

  it("lists runs, opens a run's logs and cancels a running sync", async () => {
    mockCancel.mockResolvedValue({ success: true });
    render(<NextConnectorPage />);
    const table = screen.getByRole("table");
    expect(within(table).getByText("Running")).toBeTruthy();
    await userEvent.click(
      within(table).getByRole("button", { name: /View logs of/ }),
    );
    expect(push).toHaveBeenCalledWith(
      expect.stringContaining("run=run-1"),
      expect.anything(),
    );
    expect(screen.getByText("logs of run-1")).toBeTruthy();

    await userEvent.click(
      within(table).getByRole("button", { name: /More actions for/ }),
    );
    await userEvent.click(
      screen.getByRole("menuitem", { name: "Cancel sync" }),
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel sync" }));
    expect(mockCancel).toHaveBeenCalledWith({
      connectorId: "c-1",
      runId: "run-1",
    });
  });

  it("shows a sync waiting for a worker on the first page", () => {
    mockRuns.mockReturnValue(runsOf([], { content: true, permission: false }));
    render(<NextConnectorPage />);
    expect(screen.getByText("Queued")).toBeTruthy();
    expect(screen.getByText("waiting for a worker")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Queued…" })).toBeTruthy();
  });

  it("adds users and workspaces tabs when it syncs permissions", () => {
    mockConnector.mockReturnValue({
      data: {
        ...connector,
        connectorType: "notion",
        syncPermissionsFromSource: true,
      },
      isPending: false,
    });
    params = new URLSearchParams("tab=permissions");
    render(<NextConnectorPage />);
    expect(screen.getByRole("link", { name: "Workspaces" })).toBeTruthy();
    // The old "permissions" link lands on Users.
    expect(
      screen.getByRole("link", { name: "Users" }).getAttribute("aria-current"),
    ).toBe("page");
    expect(screen.getByText("members table")).toBeTruthy();
    expect(screen.getByText("unassigned alert")).toBeTruthy();
    expect(screen.getByText("7 documents with no readers yet")).toBeTruthy();
  });

  it("shows the documents tab without permission tabs", () => {
    params = new URLSearchParams("tab=documents");
    render(<NextConnectorPage />);
    expect(screen.getByText("documents table")).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Users" })).toBeNull();
  });

  it("has no page for the uploads-backed connector", () => {
    mockConnector.mockReturnValue({
      data: { ...connector, connectorType: "file_upload" },
      isPending: false,
    });
    render(<NextConnectorPage />);
    expect(screen.getByText("Connector not found")).toBeTruthy();
  });
});
