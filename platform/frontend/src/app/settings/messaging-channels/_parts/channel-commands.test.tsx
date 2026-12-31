import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactNode } from "react";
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
import { ChannelCommands } from "./channel-commands";

vi.mock("@/lib/auth/auth.query");

// jsdom does not implement the scrolling that cmdk uses for its active row.
Element.prototype.scrollIntoView = vi.fn();

const API = "http://localhost:9000";
const AGENT = { id: "agent-1", name: "Ops Helper" };

function command(extra: Record<string, unknown>) {
  return {
    id: "command-id",
    organizationId: "org-1",
    agentId: AGENT.id,
    channelBindingId: null,
    name: "review",
    skillId: "skill-pr",
    description: null,
    argumentHint: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    skillName: "pr-review",
    skillDescription: "Review a pull request",
    ...extra,
  };
}

let commands: ReturnType<typeof command>[];
const created: unknown[] = [];
const deleted: string[] = [];

const server = setupServer(
  http.get(`${API}/api/chatops/commands`, () => HttpResponse.json(commands)),
  http.post(`${API}/api/chatops/commands`, async ({ request }) => {
    const body = (await request.json()) as Record<string, unknown>;
    created.push(body);
    return HttpResponse.json(command({ id: "new-command", ...body }));
  }),
  http.delete(`${API}/api/chatops/commands/:id`, ({ params }) => {
    deleted.push(String(params.id));
    return HttpResponse.json({ success: true });
  }),
  http.get(`${API}/api/skills`, () =>
    HttpResponse.json({
      data: [
        {
          id: "skill-incident",
          name: "incident-investigation",
          description: "Investigate a service",
        },
      ],
      pagination: { hasNext: false },
    }),
  ),
);

function renderCommands(
  props: { botHandle?: string; readOnly?: boolean } = {},
) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <ChannelCommands
      agent={AGENT}
      bindingId="binding-1"
      botHandle={props.botHandle}
      readOnly={props.readOnly ?? false}
    />,
    {
      wrapper: ({ children }: { children: ReactNode }) => (
        <QueryClientProvider client={client}>{children}</QueryClientProvider>
      ),
    },
  );
}

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API });
  commands = [];
  created.length = 0;
  deleted.length = 0;
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
});

describe("ChannelCommands", () => {
  it("lists what runs in this channel: its own commands over the agent's of the same name", async () => {
    commands = [
      command({ id: "default-review" }),
      command({
        id: "channel-review",
        channelBindingId: "binding-1",
        skillId: "skill-security",
        skillName: "security-review",
        argumentHint: "<PR URL>",
      }),
      command({ id: "summarize", name: "summarize", skillName: "summary" }),
      command({
        id: "elsewhere",
        name: "deploy",
        channelBindingId: "binding-2",
      }),
    ];

    renderCommands();

    const rows = await screen.findAllByRole("listitem");
    expect(rows).toHaveLength(2);
    expect(within(rows[0]).getByText("review <PR URL>")).toBeInTheDocument();
    expect(within(rows[0]).getByText("This channel")).toBeInTheDocument();
    expect(
      within(rows[0]).getByRole("link", { name: "security-review" }),
    ).toHaveAttribute("href", "/skills/skill-security");
    expect(within(rows[1]).getByText("summarize")).toBeInTheDocument();
    expect(within(rows[1]).getByText("Every channel")).toBeInTheDocument();
  });

  it("names the bot in the example only when it knows the bot's handle", () => {
    const { unmount } = renderCommands({ botHandle: "ops-helper" });
    expect(screen.getByText("@ops-helper help")).toBeInTheDocument();
    unmount();

    renderCommands();
    expect(screen.getByText("help")).toBeInTheDocument();
  });

  it("adds a command for this channel", async () => {
    const user = userEvent.setup();
    renderCommands();

    await user.click(screen.getByRole("button", { name: "Add command" }));
    await user.type(screen.getByLabelText("Command name"), "Investigate");
    await user.type(screen.getByLabelText("Argument hint"), "<service>");
    await user.click(screen.getByLabelText("Skill"));
    await user.click(await screen.findByText("incident-investigation"));
    await user.click(screen.getByRole("button", { name: "Add command" }));

    await waitFor(() =>
      expect(created).toEqual([
        {
          agentId: AGENT.id,
          channelBindingId: "binding-1",
          name: "investigate",
          skillId: "skill-incident",
          argumentHint: "<service>",
        },
      ]),
    );
  });

  it("does not offer to add a name that cannot be a command", async () => {
    const user = userEvent.setup();
    renderCommands();

    await user.click(screen.getByRole("button", { name: "Add command" }));
    await user.type(screen.getByLabelText("Command name"), "two words");

    expect(
      screen.getByText("Use lower-case letters, digits or dashes, 32 at most."),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Add command" })).toBeDisabled();
  });

  it("removes a command", async () => {
    commands = [command({ id: "default-review" })];
    const user = userEvent.setup();
    renderCommands();

    await user.click(
      await screen.findByRole("button", { name: "Remove command review" }),
    );

    await waitFor(() => expect(deleted).toEqual(["default-review"]));
  });

  it("only lists the commands for someone who cannot change them", async () => {
    commands = [command({ id: "default-review" })];
    renderCommands({ readOnly: true });

    expect(await screen.findByText("review")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Add command" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Remove command review" }),
    ).not.toBeInTheDocument();
  });
});
