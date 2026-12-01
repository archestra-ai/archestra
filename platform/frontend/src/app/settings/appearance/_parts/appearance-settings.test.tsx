import {
  APP_NAME_RULE_MESSAGE,
  archestraApiClient,
  type archestraApiTypes,
} from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { toast } from "sonner";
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
import config from "@/lib/config/config";
import { usePathname, useRouter } from "@/lib/navigation";
import { organizationKeys } from "@/lib/organization.query";
import { makeSession } from "@/mocks/data/auth";
import { makeOrganization } from "@/mocks/data/organization";
import { AppearanceSettings } from "./appearance-settings";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/components/editor");
vi.mock("sonner");
const { setHeader, push } = vi.hoisted(() => ({
  setHeader: vi.fn(),
  push: vi.fn(),
}));
vi.mock("../../layout", () => ({ useSetSettingsPageHeader: () => setHeader }));

const API = "http://localhost:9000";
const server = setupServer();
let organization = makeOrganization();
let notification: archestraApiTypes.GetSiteNotificationSettingsResponses["200"];
let patches: Record<string, unknown>[];
let noticeWrites: { method: string; body?: unknown }[];

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => {
  server.resetHandlers();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal(
    "Image",
    class {
      decode = vi.fn().mockResolvedValue(undefined);
    },
  );
  // jsdom lays nothing out, so it has no scrolling to do.
  Element.prototype.scrollIntoView = vi.fn();
  archestraApiClient.setConfig({ baseUrl: API });
  organization = makeOrganization({
    chatPlaceholders: ["Ask a question"],
    chatLinks: [{ label: "Help", url: "https://docs.example.com" }],
    onboardingWizard: {
      label: "Start here",
      pages: [{ content: "# Welcome", image: null }],
    },
  });
  notification = {
    id: "notice-1",
    content: "**Welcome** to the workspace.",
    expiresAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    isActive: true,
    dismissible: true,
  };
  patches = [];
  noticeWrites = [];
  vi.mocked(usePathname).mockReturnValue("/settings/appearance/branding");
  vi.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<
    typeof useRouter
  >);
  vi.mocked(useSession).mockReturnValue({
    data: makeSession(),
  } as unknown as ReturnType<typeof useSession>);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  server.use(
    http.get(`${API}/api/organization`, () => HttpResponse.json(organization)),
    http.get(`${API}/api/site-notification/settings`, () =>
      HttpResponse.json(notification),
    ),
    http.patch(
      `${API}/api/organization/appearance-settings`,
      async ({ request }) => {
        const patch = (await request.json()) as Record<string, unknown>;
        patches.push(patch);
        organization = { ...organization, ...patch };
        return HttpResponse.json(organization);
      },
    ),
    http.put(`${API}/api/site-notification/:id`, async ({ request }) => {
      const body = await request.json();
      noticeWrites.push({ method: "PUT", body });
      if (!notification) return new HttpResponse(null, { status: 404 });
      notification = { ...notification, ...(body as object) };
      return HttpResponse.json(notification);
    }),
    http.post(`${API}/api/site-notification`, async ({ request }) => {
      const body = (await request.json()) as {
        content: string;
        expiresAt?: string;
        dismissible?: boolean;
      };
      noticeWrites.push({ method: "POST", body });
      notification = {
        id: "created-notice",
        content: body.content,
        expiresAt: body.expiresAt ?? null,
        isActive: true,
        dismissible: body.dismissible ?? true,
        createdAt: "2026-01-01T00:00:00.000Z",
      };
      return HttpResponse.json(notification);
    }),
    http.delete(`${API}/api/site-notification/:id`, () => {
      noticeWrites.push({ method: "DELETE" });
      notification = null;
      return new HttpResponse(null, { status: 204 });
    }),
  );
});

function renderSettings() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const tree = () => (
    <QueryClientProvider client={client}>
      <AppearanceSettings />
    </QueryClientProvider>
  );
  const view = render(tree());
  return {
    client,
    unmount: view.unmount,
    navigate(section: string) {
      vi.mocked(usePathname).mockReturnValue(`/settings/appearance/${section}`);
      view.rerender(tree());
    },
  };
}

const save = () => screen.getByRole("button", { name: "Save" });

const PNG_TYPE = { type: "image/png" };
const PNG_DATA_URI =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAADUlEQVQImWNwTe/8DwAEXwI1fV85JQAAAABJRU5ErkJggg==";
const PNG_BYTES = Uint8Array.from(atob(PNG_DATA_URI.split(",")[1]), (c) =>
  c.charCodeAt(0),
);

describe("Appearance settings", () => {
  it("keeps drafts across pages and saves only changed settings", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "Workspace",
    );
    await user.click(screen.getByRole("button", { name: "Claude" }));
    expect(patches).toEqual([]);
    view.navigate("chat");
    await user.clear(
      screen.getByRole("textbox", { name: "Chat placeholder 1" }),
    );
    await user.type(
      screen.getByRole("textbox", { name: "Chat placeholder 1" }),
      "New prompt",
    );
    await user.click(
      screen.getByRole("switch", { name: "Show detailed errors" }),
    );
    await user.click(save());
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
    expect(patches).toEqual([
      {
        appName: "Workspace",
        theme: "claude",
        chatPlaceholders: ["New prompt"],
        slimChatErrorUi: true,
      },
    ]);
    expect(noticeWrites).toEqual([]);
    view.navigate("branding");
    expect(screen.getByRole("textbox", { name: "App name" })).toHaveValue(
      "Workspace",
    );
    expect(setHeader).toHaveBeenLastCalledWith({
      title: "Branding",
      description: "Name, logos, and colors for your organization.",
    });
  });

  it("previews the picked palette until it is saved, canceled, or left", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    const html = document.documentElement;
    await user.click(await screen.findByRole("button", { name: "Claude" }));
    expect(html).toHaveClass("theme-claude");
    expect(html).not.toHaveClass("theme-modern-minimal");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(html).toHaveClass("theme-modern-minimal");
    expect(html).not.toHaveClass("theme-claude");
    await user.click(screen.getByRole("button", { name: "Claude" }));
    view.unmount();
    expect(html).toHaveClass("theme-modern-minimal");
    expect(html).not.toHaveClass("theme-claude");
    expect(patches).toEqual([]);
  });

  it("preserves a dirty field across refetches and discards to the latest server values", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "Draft name",
    );
    organization = {
      ...organization,
      appName: "Remote name",
      footerText: "Remote footer",
    };
    await act(() =>
      view.client.invalidateQueries({ queryKey: organizationKeys.details() }),
    );
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Footer text" })).toHaveValue(
        "Remote footer",
      ),
    );
    expect(screen.getByRole("textbox", { name: "App name" })).toHaveValue(
      "Draft name",
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("textbox", { name: "App name" })).toHaveValue(
      "Remote name",
    );
    expect(patches).toEqual([]);
  });

  it("preserves drafts when a background refresh fails", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "Keep this draft",
    );
    server.use(
      http.get(
        `${API}/api/organization`,
        () =>
          HttpResponse.json(
            { error: { message: "Unavailable" } },
            { status: 503 },
          ),
        { once: true },
      ),
    );
    await act(() =>
      view.client.invalidateQueries({ queryKey: organizationKeys.details() }),
    );
    expect(
      await screen.findByText("Could not refresh appearance settings"),
    ).toBeVisible();
    expect(screen.getByRole("textbox", { name: "App name" })).toHaveValue(
      "Keep this draft",
    );
    expect(save()).toBeEnabled();
    expect(patches).toEqual([]);
  });

  it("validates incomplete links on save, preserves the invalid draft and moves to the first problem", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/chat");
    renderSettings();
    await user.clear(
      await screen.findByRole("textbox", { name: "Link 1 URL" }),
    );
    await user.click(save());
    expect(
      await screen.findByText("Enter a valid HTTP or HTTPS URL."),
    ).toBeVisible();
    const url = screen.getByRole("textbox", { name: "Link 1 URL" });
    expect(url).toHaveValue("");
    // The blocked Save says so: the field with the problem takes the focus.
    await waitFor(() => expect(url).toHaveFocus());
    expect(patches).toEqual([]);
  });

  it("refuses a notification expiry that is already past, at the field", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    await user.click(
      await screen.findByRole("button", { name: "Edit site notification" }),
    );
    const dialog = screen.getByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Expires" }));
    // Today at the first minute of the day: behind, whenever the test runs.
    await user.click(
      screen.getByRole("button", {
        name: new RegExp(`^Today, .*${new Date().getFullYear()}`),
      }),
    );
    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "00:00" },
    });
    await user.click(screen.getByRole("button", { name: "Done" }));
    await user.click(
      within(dialog).getByRole("button", { name: "Keep changes" }),
    );

    expect(
      within(dialog).getByText("Choose a time in the future."),
    ).toBeVisible();

    await user.click(within(dialog).getByRole("button", { name: "Expires" }));
    await user.click(screen.getByRole("button", { name: "7 days" }));
    expect(
      within(dialog).queryByText("Choose a time in the future."),
    ).not.toBeInTheDocument();
    await user.click(
      within(dialog).getByRole("button", { name: "Keep changes" }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("opens the page with the problem when Save is blocked from another page", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/chat");
    const view = renderSettings();
    await user.clear(
      await screen.findByRole("textbox", { name: "Link 1 URL" }),
    );
    view.navigate("branding");
    await user.click(save());
    expect(push).toHaveBeenCalledWith("/settings/appearance/chat");
    view.navigate("chat");
    await waitFor(() =>
      expect(screen.getByRole("textbox", { name: "Link 1 URL" })).toHaveFocus(),
    );
    expect(patches).toEqual([]);
  });

  it("states the app name rule at the field and does not save an invalid name", async () => {
    const user = userEvent.setup();
    renderSettings();
    const name = await screen.findByRole("textbox", { name: "App name" });
    await user.type(name, "#Acme <b>");
    expect(await screen.findByText(APP_NAME_RULE_MESSAGE)).toBeVisible();
    expect(name).toBeInvalid();
    expect(name).toHaveAccessibleDescription(/browser title and link previews/);
    expect(name).toHaveAccessibleDescription(
      expect.stringContaining(APP_NAME_RULE_MESSAGE),
    );
    await user.click(save());
    await waitFor(() => expect(name).toHaveFocus());
    expect(patches).toEqual([]);
    // A valid name clears the message; an emptied field resets the name.
    await user.clear(name);
    await user.type(name, "Acme & Co.");
    await waitFor(() => expect(name).toBeValid());
    expect(screen.queryByText(APP_NAME_RULE_MESSAGE)).not.toBeInTheDocument();
    await user.click(save());
    await waitFor(() => expect(patches).toEqual([{ appName: "Acme & Co." }]));
  });

  it("stops an invalid app name at Save from another page and returns to the field", async () => {
    const user = userEvent.setup();
    const view = renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "*Acme*",
    );
    view.navigate("chat");
    await user.click(save());
    expect(push).toHaveBeenCalledWith("/settings/appearance/branding");
    expect(patches).toEqual([]);
    view.navigate("branding");
    const name = screen.getByRole("textbox", { name: "App name" });
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toBeInvalid();
    expect(screen.getByText(APP_NAME_RULE_MESSAGE)).toBeVisible();
  });

  it("shows the reason the server gave when it refuses a save", async () => {
    const user = userEvent.setup();
    server.use(
      http.patch(`${API}/api/organization/appearance-settings`, () =>
        HttpResponse.json(
          {
            error: {
              message:
                'An MCP server already gives its tools the "acme" prefix this app name would give the built-in tools.',
              type: "api_conflict_error",
            },
          },
          { status: 409 },
        ),
      ),
    );
    renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "Acme",
    );
    await user.click(save());
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Failed to update appearance settings",
        {
          description:
            'An MCP server already gives its tools the "acme" prefix this app name would give the built-in tools.',
        },
      ),
    );
    // The draft is kept for another try.
    expect(screen.getByRole("textbox", { name: "App name" })).toHaveValue(
      "Acme",
    );
    expect(save()).toBeEnabled();
  });

  it("promises renamed built-in MCP tools only where the deployment renames them", async () => {
    const fullWhiteLabeling = vi.spyOn(
      config.enterpriseFeatures,
      "fullWhiteLabeling",
      "get",
    );
    fullWhiteLabeling.mockReturnValue(false);
    const view = renderSettings();
    const name = await screen.findByRole("textbox", { name: "App name" });
    expect(name).not.toHaveAccessibleDescription(/MCP server and tool names/);
    view.unmount();
    fullWhiteLabeling.mockReturnValue(true);
    renderSettings();
    expect(
      await screen.findByRole("textbox", { name: "App name" }),
    ).toHaveAccessibleDescription(/MCP server and tool names/);
    fullWhiteLabeling.mockRestore();
  });

  it("keeps notification edits local until Save, including expiration and removal", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    await user.click(
      await screen.findByRole("button", { name: "Edit site notification" }),
    );
    let dialog = screen.getByRole("dialog");
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Notification content" }),
      { target: { value: "# Discard this" } },
    );
    // Cancel on an edited draft asks first, like Esc and the X.
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(await screen.findByRole("button", { name: "Discard" }));
    await user.click(
      screen.getByRole("button", { name: "Edit site notification" }),
    );
    dialog = screen.getByRole("dialog");
    expect(
      within(dialog).getByRole("textbox", { name: "Notification content" }),
    ).toHaveValue("**Welcome** to the workspace.");
    fireEvent.change(
      within(dialog).getByRole("textbox", { name: "Notification content" }),
      { target: { value: "# Maintenance" } },
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Preview Markdown" }),
    );
    expect(
      within(dialog).getByRole("heading", { name: "Maintenance" }),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Expires" }));
    await user.click(screen.getByRole("button", { name: "7 days" }));
    await user.click(
      within(dialog).getByRole("button", { name: "Keep changes" }),
    );
    expect(noticeWrites).toEqual([]);
    await user.click(save());
    await waitFor(() =>
      expect(noticeWrites).toEqual([
        {
          method: "PUT",
          body: {
            content: "# Maintenance",
            expiresAt: expect.any(String),
            dismissible: true,
            isActive: true,
          },
        },
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
    await user.click(
      screen.getByRole("button", { name: "Remove site notification" }),
    );
    expect(noticeWrites).toHaveLength(1);
    await user.click(save());
    await waitFor(() =>
      expect(noticeWrites.at(-1)).toEqual({ method: "DELETE" }),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
    expect(screen.getByText("No notification yet")).toBeVisible();
  });

  it("saves a notification that users cannot dismiss", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    await user.click(
      await screen.findByRole("button", { name: "Edit site notification" }),
    );
    const dialog = screen.getByRole("dialog");
    const toggle = within(dialog).getByRole("switch", {
      name: "Allow users to dismiss",
    });
    expect(toggle).toBeChecked();
    await user.click(toggle);
    await user.click(
      within(dialog).getByRole("button", { name: "Keep changes" }),
    );
    expect(screen.getByText(/Users can't dismiss it/)).toBeVisible();
    await user.click(save());
    await waitFor(() =>
      expect(noticeWrites).toEqual([
        {
          method: "PUT",
          body: {
            content: "**Welcome** to the workspace.",
            expiresAt: null,
            dismissible: false,
            isActive: true,
          },
        },
      ]),
    );
  });

  it("creates a notification only after the page is saved", async () => {
    notification = null;
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    const user = userEvent.setup();
    renderSettings();
    await user.click(
      await screen.findByRole("button", { name: "Add notification" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Notification content" }),
      { target: { value: "New announcement" } },
    );
    await user.click(screen.getByRole("button", { name: "Keep changes" }));
    expect(noticeWrites).toEqual([]);
    await user.click(save());
    await waitFor(() =>
      expect(noticeWrites).toEqual([
        {
          method: "POST",
          body: { content: "New announcement", dismissible: true },
        },
      ]),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("rejects invalid assets and saves a valid asset through the shared save bar", async () => {
    const user = userEvent.setup();
    renderSettings();
    await screen.findByRole("textbox", { name: "App name" });
    const input = screen.getByLabelText("Logo · Light", { exact: true });
    fireEvent.change(input, {
      target: {
        files: [new File(["bad"], "image.jpg", { type: "image/jpeg" })],
      },
    });
    expect(await screen.findByText("Upload a PNG or SVG file.")).toBeVisible();
    // Named .png, but not an image: refused at the tile, not at Save.
    fireEvent.change(input, {
      target: {
        files: [new File(["just text"], "fake.png", { type: "image/png" })],
      },
    });
    expect(
      await screen.findByText("This file is not a valid PNG image."),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Save" }),
    ).not.toBeInTheDocument();
    fireEvent.change(input, {
      target: { files: [new File([PNG_BYTES], "image.png", PNG_TYPE)] },
    });
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Replace Logo · Light" }),
      ).toBeVisible(),
    );
    expect(
      screen.queryByText("This file is not a valid PNG image."),
    ).not.toBeInTheDocument();
    expect(patches).toEqual([]);
    await user.click(save());
    await waitFor(() => expect(patches).toEqual([{ logo: PNG_DATA_URI }]));
  });

  it("forgets a refused upload when leaving the logos page", async () => {
    const view = renderSettings();
    const input = await screen.findByLabelText("Logo · Light", { exact: true });
    fireEvent.change(input, {
      target: {
        files: [new File(["file"], "file.jpg", { type: "image/jpeg" })],
      },
    });
    expect(await screen.findByText("Upload a PNG or SVG file.")).toBeVisible();
    view.navigate("chat");
    view.navigate("branding");
    expect(
      await screen.findByLabelText("Logo · Light", { exact: true }),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("Upload a PNG or SVG file."),
    ).not.toBeInTheDocument();
  });

  it("clears the upload problems under the logo tiles on Cancel", async () => {
    const user = userEvent.setup();
    renderSettings();
    await user.type(
      await screen.findByRole("textbox", { name: "App name" }),
      "Draft",
    );
    fireEvent.change(screen.getByLabelText("Logo · Light", { exact: true }), {
      target: {
        files: [new File(["bad"], "image.jpg", { type: "image/jpeg" })],
      },
    });
    fireEvent.change(screen.getByLabelText("Favicon", { exact: true }), {
      target: {
        files: [new File(["<svg/>"], "icon.svg", { type: "image/svg+xml" })],
      },
    });
    expect(await screen.findByText("Upload a PNG or SVG file.")).toBeVisible();
    expect(await screen.findByText("Upload a PNG file.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByText("Upload a PNG or SVG file."),
    ).not.toBeInTheDocument();
    expect(screen.queryByText("Upload a PNG file.")).not.toBeInTheDocument();
  });

  it("previews in an empty dark tile what dark mode shows: the custom light asset", async () => {
    renderSettings();
    await screen.findByRole("textbox", { name: "App name" });
    const darkTile = screen.getByRole("button", { name: "Upload Logo · Dark" });
    const darkPreview = () => darkTile.querySelector("img");
    expect(darkPreview()).toHaveAttribute("src", "/logo.svg");
    expect(
      screen.queryByText("Dark mode uses the light logo."),
    ).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Logo · Light", { exact: true }), {
      target: { files: [new File([PNG_BYTES], "image.png", PNG_TYPE)] },
    });
    await waitFor(() =>
      expect(darkPreview()).toHaveAttribute("src", PNG_DATA_URI),
    );
    expect(screen.getByText("Dark mode uses the light logo.")).toBeVisible();
    // The dark tile is still empty: it offers Upload, and has nothing to reset.
    expect(
      screen.queryByRole("button", { name: "Reset Logo · Dark" }),
    ).not.toBeInTheDocument();
  });

  it("refuses a favicon larger than a favicon needs to be, and says what to do", async () => {
    renderSettings();
    await screen.findByRole("textbox", { name: "App name" });
    const input = screen.getByLabelText("Favicon", { exact: true });

    fireEvent.change(input, {
      target: {
        files: [
          new File([new Uint8Array(1_250_000)], "favicon.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(
      await screen.findByText("1.2 MB is too large. Max 100 KB."),
    ).toBeVisible();
    expect(
      screen.queryByRole("button", { name: "Replace Favicon" }),
    ).not.toBeInTheDocument();

    // A file within the limit clears the message and is staged.
    fireEvent.change(input, {
      target: {
        files: [new File([PNG_BYTES], "favicon.png", PNG_TYPE)],
      },
    });

    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "Replace Favicon" }),
      ).toBeVisible(),
    );
    expect(screen.queryByText(/is too large/)).not.toBeInTheDocument();
  });

  it("retains a notification draft after a failed save and can retry", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    server.use(
      http.put(
        `${API}/api/site-notification/:id`,
        () =>
          HttpResponse.json(
            { error: { message: "Unavailable" } },
            { status: 503 },
          ),
        { once: true },
      ),
    );
    renderSettings();
    await user.click(
      await screen.findByRole("button", { name: "Edit site notification" }),
    );
    fireEvent.change(
      screen.getByRole("textbox", { name: "Notification content" }),
      { target: { value: "Retry this announcement" } },
    );
    await user.click(screen.getByRole("button", { name: "Keep changes" }));
    await user.click(save());
    await waitFor(() => expect(save()).toBeEnabled());
    expect(screen.getByText("Retry this announcement")).toBeVisible();
    await user.click(save());
    await waitFor(() => expect(noticeWrites).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Save" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("says in place of the hint why an onboarding page's image was refused", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    await user.click(await screen.findByRole("button", { name: "Add page" }));
    const input = screen.getByLabelText("Onboarding page image");

    fireEvent.change(input, {
      target: {
        files: [
          new File([new Uint8Array(3 * 1024 * 1024)], "page.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(screen.getByRole("alert")).toHaveTextContent(
      "3.0 MB is too large. Max 2 MB.",
    );
    expect(
      screen.queryByText("Optional · PNG or GIF · 2 MB max"),
    ).not.toBeInTheDocument();

    fireEvent.change(input, {
      target: {
        files: [new File(["page"], "page.png", { type: "image/png" })],
      },
    });

    expect(
      await screen.findByRole("button", { name: "Replace image" }),
    ).toBeVisible();
    expect(screen.getByText("Optional · PNG or GIF · 2 MB max")).toBeVisible();
  });

  it("summarizes a notification and a page as their Markdown reads, not as stripped characters", async () => {
    notification = {
      id: "notice-1",
      content:
        "**Notice**: 5 > 3, see [docs](https://example.com) <script>alert(1)</script>\n\nSecond paragraph",
      expiresAt: "2026-12-05T17:05:00",
      createdAt: "2026-01-01T00:00:00.000Z",
      isActive: true,
      dismissible: true,
    };
    organization = makeOrganization({
      onboardingWizard: {
        label: "Start here",
        pages: [{ content: "# Welcome to **Acme**\n\nMore", image: null }],
      },
    });
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    const row = await screen.findByRole("button", {
      name: "Edit site notification",
    });
    expect(row).toHaveTextContent(
      "Notice: 5 > 3, see docs <script>alert(1)</script>",
    );
    expect(row).not.toHaveTextContent("Second paragraph");
    // The same expiry reads the same way in the row and in the picker.
    expect(row).toHaveTextContent("Expires Dec 5, 2026 · 05:05 PM");
    expect(
      screen.getByRole("button", { name: "Edit onboarding page 1" }),
    ).toHaveTextContent(/^01Welcome to Acme$/);
    await userEvent.setup().click(row);
    expect(
      within(screen.getByRole("dialog")).getByRole("button", {
        name: "Expires",
      }),
    ).toHaveTextContent("Dec 5, 2026 · 05:05 PM");
  });

  it.each([
    ["```txt\nStart here\n```", "Start here"],
    ["---\n\nRead this next", "Read this next"],
    ["**First line\nsecond line**", "First line"],
    ["| A | B |\n| - | - |\n| one | two |", "A B"],
    ["![](https://example.com/img.png)", "Site notification"],
  ])(
    "finds readable text for a notification starting with %s",
    async (content, expected) => {
      notification = {
        id: "notice-1",
        content,
        expiresAt: null,
        createdAt: "2026-01-01T00:00:00Z",
        isActive: true,
        dismissible: true,
      };
      vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
      renderSettings();
      const row = await screen.findByRole("button", {
        name: "Edit site notification",
      });
      expect(row).toHaveTextContent(`${expected}No expiration`);
    },
  );

  it("stages onboarding pages in the dialog and rejects empty pages", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/settings/appearance/other");
    renderSettings();
    await user.click(await screen.findByRole("button", { name: "Add page" }));
    await user.click(screen.getByRole("button", { name: "Keep page" }));
    expect(screen.getByText("Add content or an image.")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(
      screen.queryByRole("button", { name: "Edit onboarding page 2" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Add page" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Page content" }), {
      target: { value: "## Second page" },
    });
    await user.click(screen.getByRole("button", { name: "Keep page" }));
    expect(patches).toEqual([]);
    await user.click(save());
    await waitFor(() =>
      expect(patches).toEqual([
        {
          onboardingWizard: {
            label: "Start here",
            pages: [
              { content: "# Welcome", image: null },
              { content: "## Second page", image: null },
            ],
          },
        },
      ]),
    );
  });

  it("lets read-only roles inspect Markdown without editing or saving", async () => {
    const user = userEvent.setup();
    vi.mocked(useHasPermissions).mockImplementation(
      (permissions) =>
        ({
          data: !permissions.organizationSettings?.includes("update"),
          isPending: false,
        }) as ReturnType<typeof useHasPermissions>,
    );
    const view = renderSettings();
    expect(
      await screen.findByRole("textbox", { name: "App name" }),
    ).toBeDisabled();
    view.navigate("other");
    await user.click(
      screen.getByRole("button", { name: "View onboarding page 1" }),
    );
    expect(
      screen.getByRole("textbox", { name: "Page content" }),
    ).toHaveAttribute("readonly");
    expect(
      screen.queryByRole("button", { name: "Keep page" }),
    ).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Preview Markdown" }));
    expect(screen.getByRole("heading", { name: "Welcome" })).toBeVisible();
    expect(patches).toEqual([]);
    expect(noticeWrites).toEqual([]);
  });

  it("renders SettingsBlock sections across all three sub-pages without an extra max-width cap", async () => {
    const view = renderSettings();
    expect(
      await screen.findByRole("heading", { level: 2, name: "App name" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "OpenGraph description" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Footer text" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Logos" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Color theme" }),
    ).toBeVisible();

    const appNameInput = screen.getByRole("textbox", { name: "App name" });
    for (
      let node: HTMLElement | null = appNameInput;
      node;
      node = node.parentElement
    ) {
      expect(node.className).not.toMatch(/\bmax-w-/);
    }

    view.navigate("chat");
    expect(
      screen.getByRole("heading", { level: 2, name: "Chat placeholders" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Animate placeholders" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Chat links" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Support message" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Show detailed errors" }),
    ).toBeVisible();

    view.navigate("other");
    expect(
      screen.getByRole("heading", { level: 2, name: "Onboarding" }),
    ).toBeVisible();
    expect(
      screen.getByRole("heading", { level: 2, name: "Site notification" }),
    ).toBeVisible();
    view.unmount();
  });
});
