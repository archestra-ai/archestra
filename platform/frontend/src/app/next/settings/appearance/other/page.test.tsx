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
import NextAppearancePage from "./page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/components/editor");
vi.mock("sonner");

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.releasePointerCapture = vi.fn();

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let notification: Record<string, unknown> | null;
let patches: Record<string, unknown>[];
let writes: { method: string; body?: unknown }[];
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
  organization = makeOrganization();
  notification = null;
  patches = [];
  writes = [];
  canEdit = true;
  vi.mocked(usePathname).mockReturnValue("/next/settings/appearance/other");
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
    http.get(`${API}/api/site-notification/settings`, () =>
      HttpResponse.json(notification),
    ),
    http.post(`${API}/api/site-notification`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      writes.push({ method: "create", body });
      notification = { id: "n-1", isActive: true, ...body };
      return HttpResponse.json(notification);
    }),
    http.put(`${API}/api/site-notification/:id`, async ({ request }) => {
      const body = (await request.json()) as Record<string, unknown>;
      writes.push({ method: "update", body });
      notification = { ...notification, ...body };
      return HttpResponse.json(notification);
    }),
    http.delete(`${API}/api/site-notification/:id`, () => {
      writes.push({ method: "delete" });
      notification = null;
      return HttpResponse.json({ success: true });
    }),
  );
});

function renderPage() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <NextAppearancePage />
    </QueryClientProvider>,
  );
}

const save = () => screen.getByRole("button", { name: "Save" });

describe("Settings → Appearance", () => {
  it("adds an onboarding guide, refusing it without a page", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: /Add onboarding guide/ }),
    );
    await user.click(save());
    expect(
      await screen.findByText("Add at least one page with content."),
    ).toBeVisible();
    expect(patches).toEqual([]);

    await user.click(screen.getByRole("button", { name: /Add page/ }));
    await user.click(screen.getByRole("button", { name: "Keep page" }));
    expect(
      screen.getByText("Write something or attach an image."),
    ).toBeVisible();
    fireEvent.change(screen.getByRole("textbox", { name: "Page content" }), {
      target: { value: "# Welcome" },
    });
    await user.click(screen.getByRole("button", { name: "Keep page" }));
    expect(patches).toEqual([]);

    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([
        {
          onboardingWizard: {
            label: "Getting started",
            pages: [{ content: "# Welcome", image: null }],
          },
        },
      ]),
    );
    expect(writes).toEqual([]);
  });

  it("removes the onboarding guide", async () => {
    organization = makeOrganization({
      onboardingWizard: {
        label: "Start here",
        pages: [{ content: "# Welcome", image: null }],
      },
    });
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: "Remove onboarding guide" }),
    );
    await user.click(save());
    await waitFor(() => expect(patches).toEqual([{ onboardingWizard: null }]));
  });

  it("creates an announcement only once the page is saved", async () => {
    const user = userEvent.setup();
    renderPage();
    await user.click(
      await screen.findByRole("button", { name: /Add announcement/ }),
    );
    await user.click(save());
    expect(writes).toEqual([]);

    await user.type(
      screen.getByRole("textbox", { name: "Message" }),
      "Maintenance at noon",
    );
    await user.click(screen.getByRole("radio", { name: /Critical/ }));
    expect(
      screen.getByRole("switch", { name: "People can dismiss it" }),
    ).toBeDisabled();
    await user.type(
      screen.getByRole("textbox", { name: /Link text/ }),
      "Status",
    );
    await user.type(
      screen.getByRole("textbox", { name: /Link URL/ }),
      "https://status.example.com",
    );
    expect(writes).toEqual([]);
    await user.click(save());
    await waitFor(() =>
      expect(writes).toEqual([
        {
          method: "create",
          body: {
            content: "Maintenance at noon",
            dismissible: false,
            tone: "critical",
            linkText: "Status",
            linkUrl: "https://status.example.com",
          },
        },
      ]),
    );
    expect(patches).toEqual([]);
  });

  it("updates and removes a saved announcement", async () => {
    notification = {
      id: "n-1",
      content: "Old news",
      dismissible: true,
      tone: "info",
      isActive: true,
      expiresAt: null,
      linkText: null,
      linkUrl: null,
    };
    const user = userEvent.setup();
    renderPage();
    expect(await screen.findByText("Old news")).toBeVisible();
    await user.click(screen.getByRole("button", { name: /Edit/ }));
    const message = screen.getByRole("textbox", { name: "Message" });
    await user.clear(message);
    await user.type(message, "New news");
    await user.click(save());
    await waitFor(() =>
      expect(writes).toEqual([
        {
          method: "update",
          body: {
            content: "New news",
            dismissible: true,
            tone: "info",
            linkText: null,
            linkUrl: null,
            expiresAt: null,
            isActive: true,
          },
        },
      ]),
    );

    await user.click(
      await screen.findByRole("button", { name: "Remove site announcement" }),
    );
    await user.click(save());
    await waitFor(() => expect(writes.at(-1)).toEqual({ method: "delete" }));
  });

  it("lets a role without update read the guide, but not change it", async () => {
    canEdit = false;
    organization = makeOrganization({
      onboardingWizard: {
        label: "Start here",
        pages: [{ content: "# Welcome", image: null }],
      },
    });
    const user = userEvent.setup();
    renderPage();
    expect(
      await screen.findByText("Your role can't change organization settings."),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: /Add page/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: /1\. Welcome/ }));
    expect(
      screen.getByRole("textbox", { name: "Page content" }),
    ).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Keep page" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  });
});
