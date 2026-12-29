import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextFilesSettingsPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));
// The blob provider form has its own tests; here it only has to open and
// hand back what it saved.
vi.mock("@/app/settings/blob-providers/_parts/blob-provider-dialog", () => ({
  BlobProviderDialog: ({
    open,
    onSaved,
    addHeading,
  }: {
    open: boolean;
    onSaved: (provider: { id: string }) => void;
    addHeading: { title: string };
  }) =>
    open ? (
      <div role="dialog" aria-label={addHeading.title}>
        <button type="button" onClick={() => onSaved({ id: "bucket-2" })}>
          Save provider
        </button>
      </div>
    ) : null,
}));

Element.prototype.scrollIntoView = vi.fn();

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let patches: Record<string, unknown>[];
let canEdit = true;

const bucket = {
  id: "bucket-1",
  name: "Uploads bucket",
  type: "s3",
  config: { type: "s3", bucket: "uploads", keyPrefix: "", endpoint: null },
};

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => server.resetHandlers());
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API });
  organization = makeOrganization({
    allowChatFileUploads: true,
    fileStorageBlobProviderId: null,
  });
  patches = [];
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/files");
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data: permissions.organizationSettings?.includes("update")
          ? canEdit
          : true,
        isPending: false,
      }) as ReturnType<typeof useHasPermissions>,
  );
  server.use(
    http.get(`${API}/api/organization`, () => HttpResponse.json(organization)),
    http.get(`${API}/api/blob-providers`, () => HttpResponse.json([bucket])),
    http.patch(
      `${API}/api/organization/security-settings`,
      async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        patches.push(patch);
        organization = { ...organization, ...patch };
        return HttpResponse.json(organization);
      },
    ),
  );
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NextFilesSettingsPage />
    </QueryClientProvider>,
  );
}

describe("Settings → Files", () => {
  it("saves uploads and storage together, sending only what changed", async () => {
    const user = userEvent.setup();
    renderPage();
    const uploads = await screen.findByRole("switch", {
      name: "Uploads in chat",
    });
    expect(uploads).toBeChecked();
    expect(
      screen.getByRole("combobox", { name: "File storage" }),
    ).toHaveTextContent("Database");

    await user.click(uploads);
    await user.click(screen.getByRole("combobox", { name: "File storage" }));
    await user.click(
      await screen.findByRole("option", { name: /Uploads bucket/ }),
    );
    expect(screen.getByText("Uploads in chat, File storage")).toBeVisible();

    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches).toEqual([
        { allowChatFileUploads: false, fileStorageBlobProviderId: "bucket-1" },
      ]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
    );
  });

  it("stores files in the database again as null", async () => {
    organization = makeOrganization({ fileStorageBlobProviderId: "bucket-1" });
    const user = userEvent.setup();
    renderPage();
    const storage = await screen.findByRole("combobox", {
      name: "File storage",
    });
    await waitFor(() => expect(storage).toHaveTextContent("Uploads bucket"));
    await user.click(storage);
    await user.click(await screen.findByRole("option", { name: "Database" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches).toEqual([{ fileStorageBlobProviderId: null }]),
    );
  });

  it("adds a blob provider from the picker and picks it", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("combobox", { name: "File storage" }),
    );
    await user.click(
      await screen.findByRole("option", { name: "Add blob provider" }),
    );
    await user.click(screen.getByRole("button", { name: "Save provider" }));
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(patches).toEqual([{ fileStorageBlobProviderId: "bucket-2" }]),
    );
  });

  it("puts the saved values back on Discard", async () => {
    const user = userEvent.setup();
    renderPage();
    const uploads = await screen.findByRole("switch", {
      name: "Uploads in chat",
    });
    await user.click(uploads);
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(uploads).toBeChecked();
    expect(patches).toEqual([]);
  });

  it("is read-only for someone who can't change organization settings", async () => {
    canEdit = false;
    renderPage();
    expect(
      await screen.findByRole("switch", { name: "Uploads in chat" }),
    ).toBeDisabled();
    expect(
      screen.getByRole("combobox", { name: "File storage" }),
    ).toBeDisabled();
    expect(
      screen.getByText("Your role can't change organization settings."),
    ).toBeVisible();
  });
});
