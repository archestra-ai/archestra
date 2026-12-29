import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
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
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextBrandingPage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");
vi.mock("@/components/site-announcement-slot", () => ({
  SiteAnnouncementSlot: () => null,
}));

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let patches: Record<string, unknown>[];
let canEdit = true;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => server.resetHandlers());
beforeEach(() => {
  vi.clearAllMocks();
  archestraApiClient.setConfig({ baseUrl: API });
  organization = makeOrganization({ appName: null, theme: "caffeine" });
  patches = [];
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/appearance/branding");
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
    http.patch(
      `${API}/api/organization/appearance-settings`,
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
      <NextBrandingPage />
    </QueryClientProvider>,
  );
}

const save = () => screen.getByRole("button", { name: "Save" });

describe("Settings → Branding", () => {
  it("saves only what changed, naming the changed sections", async () => {
    const user = userEvent.setup();
    renderPage();
    const name = await screen.findByRole("textbox", { name: /App name/ });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await user.type(name, "Acme");
    await user.click(screen.getByRole("radio", { name: /Mono/ }));
    expect(screen.getByText("Name, Color theme")).toBeVisible();

    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([{ appName: "Acme", theme: "mono" }]),
    );
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
    );
    expect(screen.getByRole("radio", { name: /Mono/ })).toBeChecked();
  });

  it("discards back to the saved values", async () => {
    const user = userEvent.setup();
    renderPage();
    const footer = await screen.findByRole("textbox", { name: /Footer text/ });
    await user.type(footer, "Internal use only");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(footer).toHaveValue("");
    expect(patches).toEqual([]);
  });

  it("refuses a file of the wrong type or size, and stages a good one", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("textbox", { name: /App name/ });
    const logo = screen.getByLabelText("Logo", { exact: true });
    fireEvent.change(logo, {
      target: { files: [new File(["x"], "logo.jpg", { type: "image/jpeg" })] },
    });
    expect(screen.getByText("Not a PNG or SVG file.")).toBeVisible();

    const favicon = screen.getByLabelText("Favicon", { exact: true });
    fireEvent.change(favicon, {
      target: {
        files: [
          new File([new Uint8Array(1_250_000)], "favicon.png", {
            type: "image/png",
          }),
        ],
      },
    });
    expect(screen.getByText("1.2 MB is too large. Max 100 KB.")).toBeVisible();

    fireEvent.change(logo, {
      target: {
        files: [new File(["image"], "logo.png", { type: "image/png" })],
      },
    });
    await screen.findByRole("button", { name: "Replace logo" });
    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([{ logo: "data:image/png;base64,aW1hZ2U=" }]),
    );
  });

  it("resets a custom logo to the default", async () => {
    organization = makeOrganization({ logo: "data:image/png;base64,eA==" });
    const user = userEvent.setup();
    renderPage();
    await user.click(await screen.findByRole("button", { name: "Reset logo" }));
    await user.click(save());
    await waitFor(() => expect(patches).toEqual([{ logo: null }]));
  });

  it("shows all palettes on request", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("textbox", { name: /App name/ });
    expect(screen.getAllByRole("radio")).toHaveLength(8);
    await user.click(screen.getByRole("button", { name: /Show all/ }));
    expect(screen.getAllByRole("radio").length).toBeGreaterThan(8);
  });

  it("lets a role without update read, but not change, the branding", async () => {
    canEdit = false;
    renderPage();
    const name = await screen.findByRole("textbox", { name: /App name/ });
    expect(
      screen.getByText("Your role can't change organization settings."),
    ).toBeVisible();
    expect(name).toBeDisabled();
    expect(screen.getByRole("radio", { name: /Mono/ })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Upload logo" })).toBeDisabled();
  });
});
