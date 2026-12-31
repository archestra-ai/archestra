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
import {
  useAllChatOpsBindings,
  useUpdateChatOpsBinding,
} from "@/lib/chatops/chatops.query";
import { ChannelVariantProvider } from "./channel-variant.context";
import { ProviderChannels } from "./provider-channels";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/chatops/chatops.query", () => ({
  useAllChatOpsBindings: vi.fn(),
  useUpdateChatOpsBinding: vi.fn(),
}));
vi.mock("./channel-details-dialog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./channel-details-dialog")>()),
  ChannelDetailsDialog: ({ open }: { open: boolean }) =>
    open ? <div role="dialog" aria-label="Channel settings" /> : null,
}));

// jsdom does not implement the scrolling that cmdk uses for its active row.
const originalScrollIntoView = Element.prototype.scrollIntoView;
Element.prototype.scrollIntoView = vi.fn();

const optionRequests: string[] = [];
const optionAgents = [
  { id: "a1", name: "Marketing", agentType: "agent" },
  { id: "a2", name: "Support", agentType: "agent" },
];
const optionServer = setupServer(
  http.get("http://localhost:9000/api/agents/options", ({ request }) => {
    const url = new URL(request.url);
    optionRequests.push(url.pathname + url.search);
    const ids = [
      ...url.searchParams.getAll("ids"),
      ...url.searchParams.getAll("ids[]"),
    ].flatMap((value) => value.split(","));
    return HttpResponse.json({
      data: optionAgents.filter((agent) => ids.includes(agent.id)),
      pagination: { limit: 1000, hasNext: false, nextCursor: null },
    });
  }),
  http.get("http://localhost:9000/api/agents/options/page", ({ request }) => {
    const url = new URL(request.url);
    optionRequests.push(url.pathname + url.search);
    const excluded = [
      ...url.searchParams.getAll("excludeIds"),
      ...url.searchParams.getAll("excludeIds[]"),
    ].flatMap((value) => value.split(","));
    const search = url.searchParams.get("search")?.toLowerCase() ?? "";
    return HttpResponse.json({
      data: optionAgents.filter(
        (agent) =>
          !excluded.includes(agent.id) &&
          agent.name.toLowerCase().includes(search),
      ),
      pagination: { hasNext: false, nextCursor: null },
    });
  }),
);
beforeAll(() => optionServer.listen({ onUnhandledRequest: "error" }));
afterEach(() => {
  optionServer.resetHandlers();
  optionRequests.length = 0;
});
afterAll(() => {
  optionServer.close();
  Element.prototype.scrollIntoView = originalScrollIntoView;
  archestraApiClient.setConfig({ baseUrl: "" });
});
function QueryBoundary({ children }: { children: React.ReactNode }) {
  return (
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      {children}
    </QueryClientProvider>
  );
}

function binding(
  id: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    provider: "ms-teams",
    channelId: `19:${id}`,
    channelName: id,
    workspaceId: "T1",
    workspaceName: "Engineering",
    isDm: false,
    answerAllMessages: false,
    channelInstructions: null,
    dmOwnerEmail: null,
    agentId: "a1",
    ...extra,
  };
}

function setup(
  bindings: Record<string, unknown>[],
  workspacesWithUnmentionedTraffic: string[] = [],
) {
  vi.mocked(useAllChatOpsBindings).mockReturnValue({
    data: {
      bindings,
      pages: [{ workspacesWithUnmentionedTraffic }],
    },
    isPending: false,
  } as unknown as ReturnType<typeof useAllChatOpsBindings>);
  render(
    <ChannelVariantProvider variant="kit">
      <ProviderChannels provider="ms-teams" />
    </ChannelVariantProvider>,
    { wrapper: QueryBoundary },
  );
}

beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  vi.clearAllMocks();
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);

  vi.mocked(useUpdateChatOpsBinding).mockReturnValue({
    mutate: vi.fn(),
    mutateAsync: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useUpdateChatOpsBinding>);
});

describe("ProviderChannels in the kit", () => {
  it("lists the provider's channels with how each one replies", () => {
    setup([
      binding("general", { answerAllMessages: true, channelInstructions: "x" }),
      binding("escalations"),
      binding("deals", { provider: "slack" }),
    ]);

    expect(screen.getByText("general")).toBeVisible();
    expect(screen.getByText("escalations")).toBeVisible();
    expect(screen.queryByText("deals")).toBeNull();
    expect(screen.getByRole("cell", { name: "All messages" })).toBeVisible();
    expect(screen.getByRole("cell", { name: "When @mentioned" })).toBeVisible();
  });

  it("names the mode of a channel that answers differently", () => {
    setup([
      binding("mentions", { participationMode: "mentions_only" }),
      binding("support", { participationMode: "new_conversations" }),
      binding("ops", { participationMode: "commands_only" }),
    ]);

    expect(screen.getByRole("cell", { name: "Mentions only" })).toBeVisible();
    expect(
      screen.getByRole("cell", { name: "New conversations" }),
    ).toBeVisible();
    expect(screen.getByRole("cell", { name: "Commands only" })).toBeVisible();
  });

  it("keeps personal chats out until the filter shows them", async () => {
    const user = userEvent.setup();
    setup([
      binding("general"),
      binding("dm", { isDm: true, dmOwnerEmail: "pat@example.com" }),
    ]);
    expect(screen.queryByText(/pat@example.com/)).toBeNull();

    await user.click(screen.getByRole("button", { name: "Filter" }));
    await user.click(screen.getByRole("menuitem", { name: /Personal chats/ }));
    await user.click(screen.getByRole("menuitemradio", { name: /Shown/ }));
    expect(screen.getByText(/pat@example.com/)).toBeVisible();
  });

  it("searches by channel and team name", async () => {
    const user = userEvent.setup();
    setup([binding("general"), binding("escalations")]);
    await user.type(screen.getByRole("searchbox"), "escal");
    await waitFor(() => expect(screen.queryByText("general")).toBeNull());
    expect(screen.getByText("escalations")).toBeVisible();
  });

  it("warns when a channel replying to everything has seen no unmentioned message", () => {
    setup([binding("general", { answerAllMessages: true })]);
    expect(screen.getByText(/team owner may need/)).toBeVisible();
  });

  it("opens a channel's settings", async () => {
    const user = userEvent.setup();
    setup([binding("general")]);
    await user.click(
      screen.getByRole("button", { name: "Settings for general" }),
    );
    expect(
      screen.getByRole("dialog", { name: "Channel settings" }),
    ).toBeVisible();
  });

  it("says how to add the first channel", () => {
    setup([]);
    expect(screen.getByText(/Add the bot to a team/)).toBeVisible();
  });
});
