import { BUILT_IN_AGENT_IDS, getAgentCatalogImages } from "@archestra/shared";
import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  useDeleteProfile,
  useExportAgent,
  useProfile,
} from "@/lib/agent.query";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useEnvironments } from "@/lib/environment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { AgentDetailPage } from "./agent-detail-page";

vi.mock("@/lib/navigation");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/environment.query");
vi.mock("@/lib/organization.query");
vi.mock("@/lib/agent.query", () => ({
  useProfile: vi.fn(),
  useDeleteProfile: vi.fn(),
  useExportAgent: vi.fn(),
}));

// Everything the page mounts is covered by its own tests; the page only has to
// mount the right one for the tab it is on. The form stub reports which
// section it was asked for, and hands back a dirty-marker so the navigation
// guard can be driven.
vi.mock("@/components/agent-form", () => ({
  AgentForm: (props: {
    sections: string[];
    readOnly?: boolean;
    onDirtyChange?: (dirty: boolean) => void;
    footer: (state: {
      isCreate: boolean;
      isSaving: boolean;
      isDirty: boolean;
      canSubmit: boolean;
      readOnly: boolean;
    }) => React.ReactNode;
  }) => (
    <div>
      <span>{`form section: ${props.sections.join(",")}`}</span>
      {props.readOnly && <span>form is read-only</span>}
      <button type="button" onClick={() => props.onDirtyChange?.(true)}>
        make dirty
      </button>
      {props.footer({
        isCreate: false,
        isSaving: false,
        isDirty: true,
        canSubmit: true,
        readOnly: !!props.readOnly,
      })}
    </div>
  ),
}));
vi.mock("./agent-connect-content", () => ({
  AgentConnectContent: () => <div>connect content</div>,
}));
// One recorded run, so the Runs section is offered wherever runs are enabled.
// What the setup check answers for the reader; undefined while it has not.
let preflight: unknown;
vi.mock("@/lib/agent-runtime.query", () => ({
  useAgentRuns: () => ({ data: [{ id: "run-1" }], isError: false }),
  useAgentRuntimePreflight: () => ({ data: preflight }),
}));
// The account says whether a company option is open beside a sign-in.
vi.mock("@/lib/agent-runtime-account.query", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useAgentRuntimeAccount: () => ({ data: undefined }),
}));
vi.mock("./agent-runs", () => ({
  AgentRuns: () => <div>run history</div>,
}));
// The organization's runtimes, as the header's runtime badge reads them.
const teamRuntime = {
  id: "c0ffee00-0000-4000-8000-000000000001",
  name: "Review workspace",
  icon: null,
  image: "registry.example.com/platform/review:v3",
};
vi.mock("@/lib/agent-runtime-templates.query", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useRuntimeTemplateCatalogShared: () => ({
    data: [teamRuntime],
    isPending: false,
    isError: false,
  }),
}));
const catalogImages = getAgentCatalogImages({
  registry: "mirror.example.com/archestra",
  tag: "1.5.0",
});
/** An agent's saved runtime: the organization's custom runtime. */
const savedRuntime = { image: teamRuntime.image, command: ["review-agent"] };
/** Agent Runtime on, with the deployment's maintained images. */
const runtimeFeatureOn = () =>
  vi
    .mocked(useFeature)
    .mockImplementation(((flag: string) =>
      flag === "agentRuntimeCatalogImages"
        ? catalogImages
        : true) as unknown as typeof useFeature);
vi.mock("@/components/scheduled-tasks/agent-schedules-section", () => ({
  AgentSchedulesSection: ({
    agentId,
    agentName,
  }: {
    agentId: string;
    agentName: string;
  }) => (
    <section aria-label="Scheduled runs" data-agent-id={agentId}>
      Schedules for {agentName}
    </section>
  ),
}));
vi.mock("@/components/webhook-triggers/agent-webhook-triggers-section", () => ({
  AgentWebhookTriggersSection: ({ agentId }: { agentId: string }) => (
    <section aria-label="Webhook triggers" data-agent-id={agentId} />
  ),
}));
vi.mock("./agent-work-sources", () => ({
  AgentWorkSources: ({
    hasRuntime,
    onShowA2a,
    account,
  }: {
    hasRuntime: boolean;
    onShowA2a?: () => void;
    account?: ReactNode;
  }) => (
    <div data-testid="work-sources">
      <span>{hasRuntime ? "give it work" : "where people use it"}</span>
      {account}
      {onShowA2a && (
        <button type="button" onClick={onShowA2a}>
          Show A2A details
        </button>
      )}
    </div>
  ),
}));
vi.mock("@/components/agent-saved-setup-banner", () => ({
  AgentSavedSetupBanner: () => null,
}));
vi.mock("./agent-channel-tools-notice", () => ({
  AgentChannelToolsNotice: () => null,
}));
vi.mock("@/components/agent-runtime-account-row", () => ({
  AgentRuntimeAccountRow: () => <div data-testid="account-row" />,
}));
vi.mock("@/components/clone-agent-dialog", () => ({
  CloneAgentDialog: () => null,
}));
vi.mock("@/components/agent-version-history-dialog", () => ({
  AgentVersionHistoryDialog: () => null,
}));

let access = {
  resource: "agent",
  canModify: true,
  canEdit: true,
  canCreate: true,
  canDelete: true,
  isBuiltIn: false,
  currentUserId: "me",
  isPending: false,
};
vi.mock("./use-agent-access", () => ({ useAgentAccess: () => access }));
let savedGrants: Array<{
  subject: { type: string; id: string };
  name: string;
  actions: string[];
}> = [];
vi.mock("@/lib/resource-permissions.query", () => ({
  useResourcePermissions: () => ({ data: { grants: savedGrants } }),
}));
// The editor has its own tests; here it only needs to be on the right tab.
vi.mock(
  "@/components/kit/access/resource-permissions",
  async (importOriginal) => ({
    ...(await importOriginal<object>()),
    ResourcePermissions: () => <div data-testid="resource-permissions" />,
  }),
);

const baseAgent = {
  id: "a1",
  name: "Support Agent",
  agentType: "agent",
  builtIn: false,
  scope: "personal",
  icon: null,
  description: null,
  deletedAt: null,
  teams: [],
  authorId: "me",
  environmentId: null,
};

function mockAgent(agent: unknown) {
  vi.mocked(useProfile).mockReturnValue({
    data: agent,
    isPending: false,
  } as unknown as ReturnType<typeof useProfile>);
}

function mockSection(section?: string, basePath = "/agents/a1") {
  const search = section ? `section=${section}` : "";
  window.history.replaceState(
    {},
    "",
    `${basePath}${search ? `?${search}` : ""}`,
  );
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(search) as unknown as ReturnType<
      typeof useSearchParams
    >,
  );
}

describe("AgentDetailPage", () => {
  const replace = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    preflight = undefined;
    access = { ...access, resource: "agent", canEdit: true, isBuiltIn: false };
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useEnvironments).mockReturnValue({
      data: { environments: [{ id: "env-1", name: "Production" }] },
    } as unknown as ReturnType<typeof useEnvironments>);
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      id: "default",
      name: "Default",
    } as unknown as ReturnType<typeof useDefaultEnvironment>);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as unknown as ReturnType<typeof useHasPermissions>);
    vi.mocked(useFeature).mockReturnValue(false);
    vi.mocked(useRouter).mockReturnValue({
      push: vi.fn(),
      replace,
    } as unknown as ReturnType<typeof useRouter>);
    vi.mocked(usePathname).mockReturnValue("/agents/a1");
    // The in-app navigation guard compares a link's destination against the
    // real document location, so jsdom has to be on the page being rendered
    // or the current tab's own link reads as somewhere else.
    window.history.replaceState({}, "", "/agents/a1");
    mockSection();
    vi.mocked(useDeleteProfile).mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useDeleteProfile>);
    vi.mocked(useExportAgent).mockReturnValue({
      mutate: vi.fn(),
      isPending: false,
    } as unknown as ReturnType<typeof useExportAgent>);
    savedGrants = [];
    mockAgent(baseAgent);
  });

  it("reads the header's audience from the saved grants, not the legacy visibility field", () => {
    // The legacy field says organization; the grants say only the owner.
    mockAgent({ ...baseAgent, scope: "org" });
    const { unmount } = render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.getByTestId("audience-chip")).toHaveAccessibleName(
      "Audience: Personal",
    );
    unmount();
    savedGrants = [
      {
        subject: { type: "team", id: "t1" },
        name: "Support",
        actions: ["read", "use"],
      },
    ];
    mockAgent({ ...baseAgent, scope: "personal", agentType: "mcp_gateway" });
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);
    expect(screen.getByText(baseAgent.name)).toBeVisible();
    expect(screen.getByTestId("audience-chip")).toHaveTextContent("Team-wide");
  });

  it("shows the not-found state for a trashed id, which the API no longer returns", () => {
    mockAgent(null);
    render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.getByText("Agent not found")).toBeInTheDocument();
  });

  it("offers a retry when the record could not be loaded at all", async () => {
    const user = userEvent.setup();
    const refetch = vi.fn();
    vi.mocked(useProfile).mockReturnValue({
      data: undefined,
      isPending: false,
      isError: true,
      refetch,
    } as unknown as ReturnType<typeof useProfile>);

    render(<AgentDetailPage kind="agent" id="a1" />);
    // A failed request is not the same answer as "this agent does not exist".
    expect(screen.queryByText("Agent not found")).toBeNull();
    await user.click(screen.getByRole("button", { name: /retry/i }));
    expect(refetch).toHaveBeenCalled();
  });

  it("asks about the record's own resource, not the route family it is shown under", () => {
    // A legacy profile under the gateway pages is authorized as an `agent`,
    // so every permission the page checks for it has to name that resource.
    access = { ...access, resource: "agent" };
    mockAgent({ ...baseAgent, agentType: "profile" });
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(useHasPermissions).toHaveBeenCalledWith({ agent: ["read"] });
    expect(useHasPermissions).not.toHaveBeenCalledWith({
      mcpGateway: ["read"],
    });
  });

  it("has no trash-only state left: no restore, no permanent delete, no trash banner", () => {
    // Defensive: even handed a row carrying `deletedAt`, the page renders its
    // ordinary header — trashed records are not routable, so there is no
    // second mode for them.
    mockAgent({ ...baseAgent, deletedAt: "2026-08-01T00:00:00.000Z" });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByRole("button", { name: /restore/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /permanently/i })).toBeNull();
    expect(screen.queryByText(/is in the trash/i)).toBeNull();
  });

  it("opens an agent on its overview, with its instructions read-only and Edit leading to its edit page", () => {
    mockAgent({ ...baseAgent, systemPrompt: "Answer support tickets." });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.getByText("Answer support tickets.")).toBeVisible();
    const instructions = screen.getByRole("region", { name: "Instructions" });
    const schedules = screen.getByRole("region", { name: "Scheduled runs" });
    expect(schedules).toHaveAttribute("data-agent-id", "a1");
    expect(schedules).toHaveTextContent("Schedules for Support Agent");
    expect(
      instructions.compareDocumentPosition(schedules) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(screen.queryByText(/form section/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
    // Who can use it is a setting, so it lives on the edit page.
    expect(screen.queryByTestId("resource-permissions")).toBeNull();
    for (const link of screen.getAllByRole("link", { name: "Edit" })) {
      expect(link).toHaveAttribute("href", "/agents/a1/edit");
    }
  });

  it("offers a reader who cannot change the agent its settings to view instead", () => {
    access = { ...access, canEdit: false, canModify: false };
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByRole("link", { name: "Edit" })).toBeNull();
    expect(
      screen.getAllByRole("link", { name: "View settings" })[0],
    ).toHaveAttribute("href", "/agents/a1/edit");
  });

  it("opens an agent's A2A details in a dialog from the overview, not a tab", async () => {
    const user = userEvent.setup();
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByRole("link", { name: "A2A" })).toBeNull();
    expect(screen.queryByText("connect content")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show A2A details" }));
    expect(screen.getByRole("dialog")).toHaveTextContent("connect content");
  });

  it("sends an agent's old settings links to the matching step of its edit page", () => {
    for (const [section, href] of [
      ["tools", "/agents/a1/edit?step=tools"],
      ["messaging", "/agents/a1/edit?step=messaging"],
      ["advanced", "/agents/a1/edit?step=advanced"],
      ["runtime", "/agents/a1/edit"],
      ["permissions", "/agents/a1/edit"],
    ]) {
      replace.mockClear();
      mockSection(section);
      const { unmount } = render(<AgentDetailPage kind="agent" id="a1" />);
      expect(replace).toHaveBeenCalledWith(href);
      unmount();
    }
  });

  it("puts every section of a gateway on a tab of the same page", () => {
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(
      ["Connect", "Settings"].map(
        (name) =>
          screen.getAllByRole("link", { name })[0]?.getAttribute("href") ??
          null,
      ),
    ).toEqual(["/mcp/gateways/a1", "/mcp/gateways/a1?section=settings"]);
  });

  it("mounts the gateway's settings groups on its Settings tab", () => {
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection("settings", "/mcp/gateways/a1");
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(
      screen.getByText("form section: configuration,tools,advanced"),
    ).toBeVisible();
    expect(screen.queryByText("connect content")).toBeNull();
  });

  it("shows a gateway's connection instructions in their own section, with no form", () => {
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection(undefined, "/mcp/gateways/a1");
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(screen.getByText("connect content")).toBeVisible();
    expect(screen.queryByText(/form section/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("corrects a ?section= this record has none of", () => {
    // Runs is an agent-with-runtime tab; asking for it on a
    // record without one renders Configuration, and the URL is put right so a
    // reload does not keep asking.
    mockAgent({ ...baseAgent, systemPrompt: "Answer support tickets." });
    mockSection("runs");
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.getByText("Answer support tickets.")).toBeVisible();
    expect(replace).toHaveBeenCalledWith("/agents/a1", { scroll: false });
  });

  it("guards a tab change while a gateway's settings hold unsaved edits", async () => {
    const user = userEvent.setup();
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection("settings", "/mcp/gateways/a1");
    vi.mocked(usePathname).mockReturnValue("/mcp/gateways/a1");
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    await user.click(screen.getByRole("button", { name: "make dirty" }));
    await user.click(screen.getAllByRole("link", { name: "Connect" })[0]);

    expect(screen.getByText(/discard unsaved changes\?/i)).toBeInTheDocument();
    // Nothing has navigated yet: the answer decides.
    expect(replace).not.toHaveBeenCalled();
  });

  it("guards every in-app link while the configuration is dirty, not only its tabs", async () => {
    // The form is the page, so a link the page does not own — the sidebar,
    // anything else on screen — must not discard edits silently either.
    const user = userEvent.setup();
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection("settings", "/mcp/gateways/a1");
    vi.mocked(usePathname).mockReturnValue("/mcp/gateways/a1");
    render(
      <>
        {/* eslint-disable-next-line jsx-a11y/anchor-is-valid */}
        <a href="/skills">Somewhere else</a>
        <AgentDetailPage kind="mcp_gateway" id="a1" />
      </>,
    );

    await user.click(screen.getByRole("button", { name: "make dirty" }));
    await user.click(screen.getByRole("link", { name: "Somewhere else" }));

    expect(screen.getByText(/discard unsaved changes\?/i)).toBeInTheDocument();
  });

  it("does not ask about leaving the section already on screen", async () => {
    const user = userEvent.setup();
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection("settings", "/mcp/gateways/a1");
    vi.mocked(usePathname).mockReturnValue("/mcp/gateways/a1");
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    await user.click(screen.getByRole("button", { name: "make dirty" }));
    await user.click(screen.getAllByRole("link", { name: "Settings" })[0]);

    expect(screen.queryByText(/discard unsaved changes\?/i)).toBeNull();
  });

  it("refuses the configuration in place for a reader who cannot change it", () => {
    // The form used to be a second route the header's Edit button refused to
    // open. It is the page now, so the refusal is stated over the read-only
    // form instead.
    access = { ...access, canEdit: false, canModify: false };
    mockAgent({ ...baseAgent, agentType: "mcp_gateway" });
    mockSection("settings", "/mcp/gateways/a1");
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(screen.getByText("form is read-only")).toBeVisible();
    expect(
      screen.getByText(/you can view this mcp gateway's configuration/i),
    ).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });

  it("keeps the MCP Gateway's environment in the header", () => {
    mockAgent({
      ...baseAgent,
      agentType: "mcp_gateway",
      environmentId: "env-1",
    });
    render(<AgentDetailPage kind="mcp_gateway" id="a1" />);

    expect(screen.getByText("Production")).toBeVisible();
  });

  it("renders no tab bar for a built-in record, which has one section", () => {
    access = { ...access, isBuiltIn: true };
    mockAgent({ ...baseAgent, builtIn: true, systemPrompt: "Find files." });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.getByText("Find files.")).toBeVisible();
    expect(screen.getByText("Built-in")).toBeVisible();
    expect(
      screen.queryByRole("link", { name: "Tools, Skills & Knowledge" }),
    ).toBeNull();
    expect(screen.queryByText("connect content")).toBeNull();
  });

  it("keeps SRE permissions and schedules off the built-in detail page", () => {
    access = { ...access, isBuiltIn: true };
    mockAgent({
      ...baseAgent,
      builtIn: true,
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.SRE },
    });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByTestId("resource-permissions")).toBeNull();
    expect(screen.queryByRole("region", { name: "Scheduled runs" })).toBeNull();
  });

  it("keeps APPA Keeper permissions and schedules off the built-in detail page", () => {
    access = { ...access, isBuiltIn: true };
    mockAgent({
      ...baseAgent,
      builtIn: true,
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByTestId("resource-permissions")).toBeNull();
    expect(screen.queryByRole("region", { name: "Scheduled runs" })).toBeNull();
  });

  it("reveals audience and owner on keyboard focus without crowding the header", async () => {
    mockAgent({
      ...baseAgent,
      createdBy: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
    });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(
      screen.getByRole("button", {
        name: "Audience: Personal, Owner: Ada Lovelace",
      }),
    ).toBeVisible();
    // Only the owner's avatar sits in the header; the words wait for focus.
    expect(screen.getByTestId("audience-chip")).not.toHaveTextContent(
      /Personal|Ada Lovelace/,
    );
    screen.getByTestId("audience-chip").focus();
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Personal");
    expect(screen.getByRole("tooltip")).toHaveTextContent("Ada Lovelace");
  });

  it("keeps stating the owner on every section, being a fact of the record", () => {
    // It used to sit inside the General section's body and vanish the moment
    // you opened Tools, Skills & Knowledge, which made who-made-this look like a
    // property of the section rather than of the record.
    mockSection("tools");
    mockAgent({
      ...baseAgent,
      createdBy: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
    });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.getByTestId("audience-chip")).toHaveAccessibleName(
      "Audience: Personal, Owner: Ada Lovelace",
    );
  });

  it("omits the owner for a built-in record, which belongs to nobody", () => {
    // Absent rather than present-but-empty, which would read as missing data.
    access = { ...access, isBuiltIn: true };
    mockAgent({
      ...baseAgent,
      builtIn: true,
      createdBy: { id: "u1", name: "Ada Lovelace", email: "ada@example.com" },
    });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(
      screen.getByRole("button", { name: "Audience: Personal" }),
    ).toBeVisible();
    expect(screen.queryByText("Ada Lovelace")).toBeNull();
  });

  it("omits the owner when the record has none recorded", () => {
    // The header used to keep the label and put an em dash where the name
    // goes, which reads as a name that failed to load rather than as a record
    // nobody is recorded as having made — one created before the platform
    // tracked it, created by the platform itself, or whose author's account
    // has since been deleted.
    mockAgent({ ...baseAgent, createdBy: null });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(
      screen.getByRole("button", { name: "Audience: Personal" }),
    ).toBeVisible();
    expect(screen.getByTestId("audience-chip")).toHaveAccessibleName(
      "Audience: Personal",
    );
    expect(screen.queryByText("—")).toBeNull();
  });

  it("names delegated task history Runs and gives it a section", () => {
    runtimeFeatureOn();
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(
      screen
        .getAllByRole("link", { name: "Runs" })
        .every(
          (link) => link.getAttribute("href") === "/agents/a1?section=runs",
        ),
    ).toBe(true);
  });

  it.each([true, false])(
    "keeps a Runs deep link while runtime configuration loads (enabled: %s)",
    (enabled) => {
      vi.mocked(useFeature).mockReturnValue(undefined);
      mockAgent({ ...baseAgent, runtime: savedRuntime });
      mockSection("runs");
      const { rerender } = render(<AgentDetailPage kind="agent" id="a1" />);
      expect(replace).not.toHaveBeenCalled();

      if (enabled) runtimeFeatureOn();
      else vi.mocked(useFeature).mockReturnValue(false);
      rerender(<AgentDetailPage kind="agent" id="a1" />);
      if (enabled) {
        expect(screen.getByText("run history")).toBeVisible();
        expect(replace).not.toHaveBeenCalled();
      } else {
        expect(replace).toHaveBeenCalledWith("/agents/a1", { scroll: false });
      }
    },
  );

  it("offers Start run as a link, and as a disabled button with what to do while the reader's runs cannot start", async () => {
    runtimeFeatureOn();
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    const { unmount } = render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.getByRole("link", { name: "Start run" })).toBeVisible();
    unmount();

    preflight = {
      ready: false,
      configured: [],
      misconfigured: [],
      incompatible: null,
      accountError: null,
      accountErrorFromChoice: false,
      missing: [{ key: "CLAUDE_CODE_ACCOUNT", label: "Claude" }],
    };
    render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.queryByRole("link", { name: "Start run" })).toBeNull();
    const button = screen.getByRole("button", { name: "Start run" });
    expect(button).toBeDisabled();
    await userEvent.hover(button.parentElement as HTMLElement);
    expect(
      (await screen.findAllByText("Sign in with Claude to run this agent."))
        .length,
    ).toBeGreaterThan(0);
  });

  it("shows the account card under Give it work on a runtime agent, and not without a runtime or with runs off", () => {
    runtimeFeatureOn();
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    const { unmount } = render(<AgentDetailPage kind="agent" id="a1" />);
    expect(
      within(screen.getByTestId("work-sources")).getByTestId("account-row"),
    ).toBeInTheDocument();
    unmount();

    mockAgent({ ...baseAgent, runtime: null });
    const withoutRuntime = render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.queryByTestId("account-row")).toBeNull();
    withoutRuntime.unmount();

    vi.mocked(useFeature).mockReturnValue(false);
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    render(<AgentDetailPage kind="agent" id="a1" />);
    expect(screen.queryByTestId("account-row")).toBeNull();
  });

  it("names the agent's runtime beside its name for someone who administers runtimes, and keeps the icon for everyone else", () => {
    runtimeFeatureOn();
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    const header = () =>
      screen.getByText(baseAgent.name).parentElement as HTMLElement;
    const administrator = render(<AgentDetailPage kind="agent" id="a1" />);
    // The header's quiet mark, named by the runtime and linking to that
    // runtime's settings. It stays an icon: the name is in its label.
    const badge = within(header()).getByRole("link", {
      name: "Runtime: Review workspace, open its settings",
    });
    expect(badge).not.toHaveTextContent("Review workspace");
    expect(badge).toHaveAttribute(
      "href",
      `/settings/agents/runtimes?edit=${teamRuntime.id}`,
    );
    // It takes the icon's place: the runtime is not shown twice.
    expect(
      within(header()).queryByRole("button", { name: "Dedicated runtime" }),
    ).toBeNull();
    administrator.unmount();

    // Someone who cannot open the runtime settings keeps the icon.
    vi.mocked(useHasPermissions).mockImplementation(((
      permissions: Record<string, string[]>,
    ) => ({
      data: !("organizationSettings" in permissions),
      isPending: false,
    })) as unknown as typeof useHasPermissions);
    render(<AgentDetailPage kind="agent" id="a1" />);
    expect(
      within(header()).getByRole("button", { name: "Dedicated runtime" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^Runtime: / })).toBeNull();
    expect(screen.queryByText("Review workspace")).toBeNull();
  });

  it("keeps run UI invisible when its feature flag is disabled", () => {
    mockAgent({ ...baseAgent, runtime: savedRuntime });
    render(<AgentDetailPage kind="agent" id="a1" />);

    expect(screen.queryByRole("link", { name: "Runs" })).toBeNull();
    expect(screen.queryByRole("link", { name: "Agent Runtime" })).toBeNull();
    expect(screen.queryByText("run history")).toBeNull();
  });
});
