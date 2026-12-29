import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { useState } from "react";
import { siGithub } from "simple-icons";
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
import { useSettingsAreaAccess } from "@/app/_parts/use-settings-area-access";
import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import {
  type AgentRuntimeConfig,
  AgentRuntimeFields,
  AgentRuntimeProtocolField,
  defaultAgentRuntime,
  isClaudeCodeRuntimeConfig,
  supportsClaudeCodeSubscription,
} from "./agent-runtime-fields";

Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();
Element.prototype.scrollIntoView = vi.fn();
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as typeof ResizeObserver;

vi.mock("@/app/_parts/use-settings-area-access");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("sonner");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/organization.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/organization.query")>()),
  // An administrator resized tier M; the form shows the organization's size.
  useAgentRuntimeTiers: () => ({
    data: {
      tiers: [
        {
          name: "S",
          cpuRequest: 0.5,
          cpuLimit: null,
          warmSpares: 1,
          pooled: true,
          memoryRequestMiB: 1024,
          memoryLimitMiB: 2048,
          workspaceGiB: null,
        },
        {
          name: "M",
          cpuRequest: 0.75,
          cpuLimit: null,
          warmSpares: 1,
          pooled: true,
          memoryRequestMiB: 1536,
          memoryLimitMiB: 3072,
          workspaceGiB: null,
        },
        {
          name: "L",
          cpuRequest: 8,
          cpuLimit: null,
          warmSpares: 0,
          pooled: false,
          memoryRequestMiB: 16384,
          memoryLimitMiB: 32768,
          // L sizes its own volume: the pickers name it.
          workspaceGiB: 60,
        },
      ],
      defaultTier: "M",
      defaultWorkspaceGiB: 20,
    },
  }),
}));
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterEach(() => server.resetHandlers());
afterAll(() => server.close());

describe("AgentRuntimeFields", () => {
  beforeEach(() => {
    vi.mocked(useSettingsAreaAccess).mockReturnValue(true);
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    // Every saved credential is usable, so each can be attached.
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [{ resource: "credential", action: "use", scope: "*" }],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1", name: "Ada", email: "ada@example.com" } },
    } as unknown as ReturnType<typeof useSession>);
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    server.use(
      http.get("http://localhost:9000/api/credentials", () =>
        HttpResponse.json([
          {
            key: "github",
            name: "Repository access",
            kind: "github_app_user",
            description: "Access GitHub repositories",
            icon: null,
            builtIn: true,
            allowPersonal: true,
            allowOrganization: false,
            personalConfigured: false,
            organizationConfigured: false,
          },
          {
            key: "gitlab-pat",
            name: "GitLab PAT",
            kind: "secret",
            description: "Access GitLab repositories",
            icon: null,
            builtIn: false,
            allowPersonal: false,
            allowOrganization: true,
            personalConfigured: false,
            organizationConfigured: false,
          },
        ]),
      ),
    );
  });

  it("starts without an image and preserves explicit run controls", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) => {
      if (flag === "agentRuntime") return true;
      if (flag === "agentRuntimeBackend") {
        return {
          name: "kubernetes",
          available: true,
          defaultTtlHours: 36,
          defaultIdleTimeoutMinutes: 45,
          allowPrivileged: false,
        };
      }
      return undefined;
    });
    const user = userEvent.setup();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("switch", { name: "Dedicated Agent runtime" }),
    );

    expect(screen.getByLabelText("Container image")).toHaveValue("");
    expect(screen.getByLabelText("Inference API")).toBeVisible();
    expect(screen.getByLabelText("Steering")).toBeVisible();
    expect(screen.getByLabelText("Maximum duration")).toHaveAttribute(
      "placeholder",
      "36 (default)",
    );
    expect(screen.getByLabelText("Idle timeout")).toHaveAttribute(
      "placeholder",
      "45 (default)",
    );
    expect(screen.getByLabelText("Metered LLM budget")).toHaveAttribute(
      "placeholder",
      "No limit (default)",
    );
    // The tiers are in view, with no per-agent CPU or memory fields. The
    // scaleup tier offers only tiers at or above the default tier, and a run
    // may then ask for any of them.
    expect(screen.getByLabelText("Default tier")).toBeVisible();
    expect(screen.queryByLabelText("Memory limit")).not.toBeInTheDocument();
    await user.click(screen.getByLabelText("Scaleup tier"));
    expect(
      screen.queryByRole("option", { name: /^S:/ }),
    ).not.toBeInTheDocument();
    // The default tier is offered as "Disable autoscaling", which disables scaling up.
    // Every tier names its workspace: its own size, else the deployment's.
    expect(
      screen.getByRole("option", {
        name: "Disable autoscaling",
      }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("option", {
        name: "L: 8 CPU, 16 GiB, 60 GiB workspace",
      }),
    );
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}").maxTier,
    ).toBe("L");
    await user.click(screen.getByLabelText("Scaleup tier"));
    await user.click(
      screen.getByRole("option", { name: "Disable autoscaling" }),
    );
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}").maxTier,
    ).toBe("M");
    expect(screen.getByLabelText("Ports to forward")).toHaveValue("");
    await user.type(screen.getByLabelText("Ports to forward"), "3000, 9000");
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}").ports,
    ).toEqual([3000, 9000]);
    fireEvent.change(screen.getByLabelText("Ports to forward"), {
      target: { value: "3000, 3000, 9000" },
    });
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}").ports,
    ).toEqual([3000, 9000]);
    fireEvent.change(screen.getByLabelText("Ports to forward"), {
      target: {
        value: Array.from({ length: 21 }, (_, index) => index + 1).join(", "),
      },
    });
    expect(screen.getByLabelText("Ports to forward")).toHaveAttribute(
      "aria-invalid",
      "true",
    );
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}").ports,
    ).toEqual([3000, 9000]);
    expect(
      screen.getByText(/Follow-ups are delivered between turns/i),
    ).toBeVisible();
    expect(
      screen.getByText(/Stops the run after it finishes a task/i),
    ).toBeVisible();

    await user.type(
      screen.getByLabelText("Container image"),
      "registry.example.com/coding-agent:1.2.3",
    );
    await user.type(screen.getByLabelText("Command"), "claude");
    fireEvent.change(screen.getByLabelText("Arguments (one per line)"), {
      target: { value: "--permission-mode\nbypassPermissions" },
    });
    await user.type(screen.getByLabelText("Maximum duration"), "12");
    await user.click(screen.getByRole("button", { name: "Add setting" }));
    const variableDialog = screen.getByRole("dialog");
    await user.type(within(variableDialog).getByLabelText("Key"), "WORK_MODE");
    await user.type(within(variableDialog).getByLabelText("Value"), "runtime");
    await user.click(
      within(variableDialog).getByRole("button", { name: "Add variable" }),
    );

    const saved = JSON.parse(
      screen.getByTestId("config").textContent ?? "null",
    );
    expect(saved).toMatchObject({
      image: "registry.example.com/coding-agent:1.2.3",
      command: ["claude", "--permission-mode", "bypassPermissions"],
      ttlHours: 12,
      environment: [{ key: "WORK_MODE", value: "runtime" }],
    });
  });

  it("raises the scaleup tier with the default tier, so the saved pair matches the form", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness
          initial={{ ...defaultAgentRuntime(), tier: "M", maxTier: "L" }}
        />
      </QueryClientProvider>,
    );
    const config = () =>
      JSON.parse(screen.getByTestId("config").textContent ?? "{}");

    // Lowering the default tier keeps the larger scaleup tier.
    await user.click(screen.getByLabelText("Default tier"));
    await user.click(screen.getByRole("option", { name: /^S:/ }));
    expect(config()).toMatchObject({ tier: "S", maxTier: "L" });

    // Raising the default tier above the scaleup tier raises scaleup too.
    await user.click(screen.getByLabelText("Scaleup tier"));
    await user.click(screen.getByRole("option", { name: /^M:/ }));
    expect(config()).toMatchObject({ tier: "S", maxTier: "M" });

    await user.click(screen.getByLabelText("Default tier"));
    await user.click(screen.getByRole("option", { name: /^L:/ }));
    expect(config()).toMatchObject({ tier: "L", maxTier: "L" });
  });

  it("keeps Disable autoscaling when lowering a fixed default tier", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness
          initial={{ ...defaultAgentRuntime(), tier: "M", maxTier: "M" }}
        />
      </QueryClientProvider>,
    );
    const config = () =>
      JSON.parse(screen.getByTestId("config").textContent ?? "{}");

    await user.click(screen.getByLabelText("Default tier"));
    await user.click(screen.getByRole("option", { name: /^S:/ }));
    expect(config()).toMatchObject({ tier: "S", maxTier: "S" });
  });

  it("binds built-in and organization-defined credentials to image-specific environment variable names", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    const user = userEvent.setup();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("switch", { name: "Dedicated Agent runtime" }),
    );

    await user.click(screen.getByRole("button", { name: "Add credential" }));
    let dialog = screen.getByRole("dialog", { name: "Add credential" });
    await user.click(within(dialog).getByLabelText("Credential"));
    const githubOption = await screen.findByRole("option", {
      name: /Repository access/,
    });
    expect(githubOption).toHaveTextContent("GitHub connection");
    expect(githubOption.querySelector("svg path")).toHaveAttribute(
      "d",
      siGithub.path,
    );
    await user.click(githubOption);
    expect(within(dialog).getByLabelText("Environment variable")).toHaveValue(
      "GITHUB_TOKEN",
    );
    // Each person signs in for their own token; the author can do it here,
    // in a popup, without leaving the form.
    expect(within(dialog).getByText("Your GitHub account")).toBeVisible();
    expect(
      within(dialog).getByRole("button", { name: "Connect GitHub" }),
    ).toBeVisible();
    await user.click(
      within(dialog).getByRole("button", { name: "Add credential" }),
    );

    expect(screen.getByText("GitHub connection")).toBeVisible();
    expect(
      Array.from(
        (
          screen.getByText("GITHUB_TOKEN").closest("li") as HTMLElement
        ).querySelectorAll("svg path"),
        (path) => path.getAttribute("d"),
      ),
    ).toContain(siGithub.path);
    expect(
      screen.getAllByRole("link", { name: "Credentials" })[0],
    ).toHaveAttribute("href", "/settings/credentials");

    // Editing reopens the same dialog on the attached credential; a changed
    // pick asks before it is thrown away.
    await user.click(screen.getByRole("button", { name: "Edit GITHUB_TOKEN" }));
    dialog = screen.getByRole("dialog", { name: "Edit credential" });
    expect(within(dialog).getByLabelText("Credential")).toHaveTextContent(
      "Repository access",
    );
    await user.click(within(dialog).getByLabelText("Credential"));
    await user.click(screen.getByRole("option", { name: /GitLab PAT/ }));
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await user.click(screen.getByRole("button", { name: "Discard" }));

    await user.click(screen.getByRole("button", { name: "Add" }));
    await user.click(screen.getByRole("menuitem", { name: /^Credential/ }));
    dialog = screen.getByRole("dialog", { name: "Add credential" });
    await user.click(within(dialog).getByLabelText("Credential"));
    const gitlabOption = screen.getByRole("option", { name: /GitLab PAT/ });
    // An organization credential with no value says so before it is picked.
    expect(gitlabOption).toHaveTextContent("no value yet");
    await user.click(gitlabOption);
    // This reader may not edit it, so there is no value to paste here.
    expect(within(dialog).queryByLabelText(/has no value yet/)).toBeNull();
    fireEvent.change(within(dialog).getByLabelText("Environment variable"), {
      target: { value: "DEPLOY_API_KEY" },
    });
    await user.click(
      within(dialog).getByRole("button", { name: "Add credential" }),
    );

    // Its row says it has no value rather than that it is set. This reader may
    // not edit the credential, so there is no Connect to offer.
    expect(screen.getByText("Not connected yet")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Connect" })).toBeNull();
    const saved = JSON.parse(
      screen.getByTestId("config").textContent ?? "null",
    );
    expect(saved.credentials).toEqual([
      expect.objectContaining({
        key: "GITHUB_TOKEN",
        credentialId: "github",
        scope: "per_user",
      }),
      expect.objectContaining({
        key: "DEPLOY_API_KEY",
        credentialId: "gitlab-pat",
        scope: "shared",
      }),
    ]);
    expect(saved.credentials[0].description).toBeUndefined();
  });

  it("points a reader without Settings at their own credentials", async () => {
    vi.mocked(useSettingsAreaAccess).mockReturnValue(false);
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("switch", { name: "Dedicated Agent runtime" }),
    );
    expect(screen.getByRole("link", { name: "Credentials" })).toHaveAttribute(
      "href",
      "/account/credentials",
    );
  });

  // The backend reads an absent value as enabled, so the switch has to show
  // enabled for a config that never set the field, and write an explicit
  // `false` when an administrator turns it off.
  it("lets a saved runtime be turned off once the deployment has none", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? false : undefined,
    );
    const user = userEvent.setup();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness initial={defaultAgentRuntime()} />
      </QueryClientProvider>,
    );
    const toggle = screen.getByRole("switch", {
      name: "Dedicated Agent runtime",
    });
    expect(toggle).toBeEnabled();
    expect(
      screen.getByText(/Agent Runtime is off on this deployment/),
    ).toBeVisible();

    await user.click(toggle);

    expect(screen.getByTestId("config")).toHaveTextContent("null");
    // Nothing to turn it back on with.
    expect(toggle).toBeDisabled();
  });

  it("cannot switch off the runtime a saved agent keeps", () => {
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness initial={defaultAgentRuntime()} keepsRuntime />
      </QueryClientProvider>,
    );
    const toggle = screen.getByRole("switch", {
      name: "Dedicated Agent runtime",
    });
    expect(toggle).toBeChecked();
    expect(toggle).toBeDisabled();
    expect(screen.getByText(/It keeps its runtime/)).toBeVisible();
  });

  it("shows client-supplied credentials as accepted until turned off", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    const user = userEvent.setup();

    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("switch", { name: "Dedicated Agent runtime" }),
    );

    const toggle = screen.getByRole("switch", {
      name: "Accept credentials from a connected client",
    });
    expect(toggle).toBeChecked();
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}"),
    ).not.toHaveProperty("allowAgentSuppliedCredentialValues");

    await user.click(toggle);

    expect(toggle).not.toBeChecked();
    expect(
      JSON.parse(screen.getByTestId("config").textContent ?? "{}"),
    ).toMatchObject({ allowAgentSuppliedCredentialValues: false });
  });

  it("creates a credential, connects its value and adds it, all in one dialog", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    const created = {
      id: "cred-npm",
      key: "npm-token",
      name: "NPM token",
      kind: "secret",
      description: "",
      icon: null,
      allowPersonal: false,
      allowOrganization: true,
    };
    let createdBody: Record<string, unknown> | null = null;
    let connectedValue: string | null = null;
    server.use(
      http.get("http://localhost:9000/api/credentials", () =>
        HttpResponse.json(
          createdBody
            ? [
                {
                  ...created,
                  builtIn: false,
                  personalConfigured: false,
                  organizationConfigured: connectedValue !== null,
                },
              ]
            : [],
        ),
      ),
      http.post(
        "http://localhost:9000/api/credentials",
        async ({ request }) => {
          createdBody = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json(created);
        },
      ),
      http.put(
        "http://localhost:9000/api/credentials/npm-token/organization",
        async ({ request }) => {
          connectedValue = ((await request.json()) as { value: string }).value;
          return HttpResponse.json({ configured: true });
        },
      ),
    );
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness />
      </QueryClientProvider>,
    );
    await user.click(
      screen.getByRole("switch", { name: "Dedicated Agent runtime" }),
    );
    await user.click(screen.getByRole("button", { name: "Add credential" }));
    const dialog = screen.getByRole("dialog", { name: "Add credential" });
    // Making one is where the dialog starts; nothing opens on top of it.
    expect(within(dialog).getByLabelText("Credential")).toHaveTextContent(
      "New credential",
    );
    await user.type(within(dialog).getByLabelText("Name"), "NPM token");
    // The variable follows the name until someone types their own.
    expect(within(dialog).getByLabelText("Environment variable")).toHaveValue(
      "NPM_TOKEN",
    );
    await user.type(within(dialog).getByLabelText("Value"), "npm-test-value");
    await user.click(
      within(dialog).getByRole("button", { name: "Add credential" }),
    );

    await waitFor(() => expect(connectedValue).toBe("npm-test-value"));
    expect(createdBody).toMatchObject({
      name: "NPM token",
      kind: "secret",
      allowOrganization: true,
      allowPersonal: false,
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const saved = JSON.parse(
      screen.getByTestId("config").textContent ?? "null",
    );
    expect(saved.credentials).toEqual([
      expect.objectContaining({
        key: "NPM_TOKEN",
        credentialId: "npm-token",
        scope: "shared",
      }),
    ]);
  });

  it("connects a missing organization value from the variable's row", async () => {
    vi.mocked(useAppName).mockReturnValue("Archestra");
    vi.mocked(useFeature).mockImplementation((flag) =>
      flag === "agentRuntime" ? true : undefined,
    );
    let connectedValue: string | null = null;
    server.use(
      http.put(
        "http://localhost:9000/api/credentials/gitlab-pat/organization",
        async ({ request }) => {
          connectedValue = ((await request.json()) as { value: string }).value;
          return HttpResponse.json({ configured: true });
        },
      ),
    );
    // This reader may edit every credential, so may set its value.
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [
        { resource: "credential", action: "use", scope: "*" },
        { resource: "credential", action: "update", scope: "*" },
      ],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <Harness
          initial={{
            ...defaultAgentRuntime(),
            credentials: [
              {
                key: "GITLAB_TOKEN",
                credentialId: "gitlab-pat",
                scope: "shared",
                label: "GitLab token",
                required: true,
              },
            ],
          }}
        />
      </QueryClientProvider>,
    );

    expect(await screen.findByText("Not connected yet")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Connect" }));
    // The variable's own dialog asks for the value in place.
    const dialog = await screen.findByRole("dialog", {
      name: "Edit credential",
    });
    await user.type(
      within(dialog).getByLabelText("GitLab PAT has no value yet"),
      "glpat-test-value",
    );
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(connectedValue).toBe("glpat-test-value"));
  });

  it("classifies only archestra-claude-code or custom Anthropic/claudeCode runtimes as Claude Code", () => {
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-claude-code"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(true);
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-claude-code-runtime"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(true);
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-opencode"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(false);
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-hermes"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(false);
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-openclaw"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(false);
    expect(
      supportsClaudeCodeSubscription({
        command: ["archestra-claude-code"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(true);
    expect(
      supportsClaudeCodeSubscription({
        command: ["archestra-claude-code-runtime"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(true);
    expect(
      supportsClaudeCodeSubscription({
        command: ["custom-claude-entrypoint"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(true);
    expect(
      supportsClaudeCodeSubscription({
        command: ["custom-entrypoint"],
        inferenceProtocol: "openai_chat",
      }),
    ).toBe(false);
    expect(
      supportsClaudeCodeSubscription({
        command: ["archestra-codex"],
        inferenceProtocol: "anthropic",
      }),
    ).toBe(false);
    // A maintained runtime's standalone wrapper is that runtime, not a custom image.
    expect(
      isClaudeCodeRuntimeConfig({
        command: ["archestra-opencode-runtime"],
        inferenceProtocol: "anthropic",
        claudeCode: { authentication: "subscription" },
      }),
    ).toBe(false);
  });

  it("strips claudeCode when switching the inference protocol away from anthropic", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <AgentRuntimeProtocolField
        value={{
          ...defaultAgentRuntime(),
          image: "example.com/custom:latest",
          command: ["my-entrypoint"],
          inferenceProtocol: "anthropic",
          claudeCode: {
            authentication: "provider",
            model: "claude-sonnet-4-6",
          },
        }}
        onChange={onChange}
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Inference API" }));
    await user.click(
      await screen.findByRole("option", { name: "OpenAI Chat Completions" }),
    );

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        inferenceProtocol: "openai_chat",
      }),
    );
    expect(onChange.mock.calls[0][0].claudeCode).toBeUndefined();
  });
});

function Harness({
  initial = null,
  keepsRuntime = false,
}: {
  initial?: AgentRuntimeConfig | null;
  keepsRuntime?: boolean;
}) {
  const [value, setValue] = useState<AgentRuntimeConfig | null>(initial);
  return (
    <>
      <AgentRuntimeFields
        value={value}
        onChange={setValue}
        keepsRuntime={keepsRuntime}
      />
      <output data-testid="config">{JSON.stringify(value)}</output>
    </>
  );
}
