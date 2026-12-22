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
import { useHasPermissions } from "@/lib/auth/auth.query";
import { usePathname } from "@/lib/navigation";
import { makeOrganization } from "@/mocks/data/organization";
import NextChatAppearancePage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");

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
  organization = makeOrganization({
    chatPlaceholders: ["Summarize this"],
    chatLinks: [{ label: "Docs", url: "https://docs.example.com" }],
  });
  patches = [];
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/appearance/chat");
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
      <NextChatAppearancePage />
    </QueryClientProvider>,
  );
}

const save = () => screen.getByRole("button", { name: "Save" });

describe("Settings → Chat", () => {
  it("saves only the chat fields that changed, naming their sections", async () => {
    const user = userEvent.setup();
    renderPage();
    const prompt = await screen.findByRole("textbox", { name: "Prompt 1" });
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();

    await user.click(screen.getByRole("button", { name: /Add prompt/ }));
    await user.type(
      screen.getByRole("textbox", { name: "Prompt 2" }),
      "Draft a reply",
    );
    await user.click(
      screen.getByRole("switch", {
        name: "Show provider, model and technical details",
      }),
    );
    expect(screen.getByText("Prompts, Chat errors")).toBeVisible();
    expect(prompt).toHaveValue("Summarize this");

    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([
        {
          chatPlaceholders: ["Summarize this", "Draft a reply"],
          slimChatErrorUi: true,
        },
      ]),
    );
  });

  it("refuses an unfinished link on save and keeps it", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("textbox", { name: "Link 1 label" });
    await user.click(screen.getByRole("button", { name: /Add link/ }));
    await user.type(
      screen.getByRole("textbox", { name: "Link 2 label" }),
      "Status",
    );
    await user.click(save());
    expect(
      await screen.findByText("Enter a valid HTTP or HTTPS URL."),
    ).toBeVisible();
    expect(patches).toEqual([]);

    await user.type(
      screen.getByRole("textbox", { name: "Link 2 URL" }),
      "https://status.example.com",
    );
    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([
        {
          chatLinks: [
            { label: "Docs", url: "https://docs.example.com" },
            { label: "Status", url: "https://status.example.com" },
          ],
        },
      ]),
    );
  });

  it("removes a link and saves the rest", async () => {
    const user = userEvent.setup();
    renderPage();
    await screen.findByRole("textbox", { name: "Link 1 label" });
    await user.click(screen.getByRole("button", { name: "Remove link 1" }));
    await user.click(save());
    await waitFor(() => expect(patches).toEqual([{ chatLinks: null }]));
  });

  it("discards back to the saved values", async () => {
    const user = userEvent.setup();
    renderPage();
    const prompt = await screen.findByRole("textbox", { name: "Prompt 1" });
    await user.clear(prompt);
    await user.type(prompt, "Something else");
    await user.click(screen.getByRole("button", { name: "Discard" }));
    expect(prompt).toHaveValue("Summarize this");
    expect(patches).toEqual([]);
  });

  it("lets a role without update read, but not change, the settings", async () => {
    canEdit = false;
    renderPage();
    const prompt = await screen.findByRole("textbox", { name: "Prompt 1" });
    expect(
      screen.getByText("Your role can't change organization settings."),
    ).toBeVisible();
    expect(prompt).toBeDisabled();
    expect(screen.queryByRole("button", { name: /Add prompt/ })).toBeNull();
  });
});
