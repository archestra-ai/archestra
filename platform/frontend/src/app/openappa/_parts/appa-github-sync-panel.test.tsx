import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  getDefaultNormalizer,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { delay, HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  AppaGithubSyncPanel,
  OpenAppaSourceForm,
} from "./appa-github-sync-panel";

// Guardrails is on: the environments' pull request notice reads it.
vi.mock("@/lib/config/config.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/config.query")>()),
  useFeature: (feature: string) => feature === "openappaEnabled",
}));
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name", () => ({ useAppName: () => "Acme AI" }));
vi.mock("sonner");
const navigation = vi.hoisted(() => ({
  search: new URLSearchParams(),
  replace: (() => {}) as (href: string, options?: object) => void,
}));
vi.mock("@/lib/navigation", () => {
  const router = {
    replace: (href: string, options?: object) =>
      navigation.replace(href, options),
  };
  return {
    usePathname: () => "/settings/guardrails",
    useRouter: () => router,
    useSearchParams: () => navigation.search,
  };
});
const url = "http://localhost:9000/api/openappa/github-sync";
const server = setupServer();
let state: archestraApiTypes.GetAppaGithubSyncResponses["200"];
/** The organization's named environments; none unless a test adds some. */
let environments: Array<{ id: string; name: string }> = [];
const source = {
  organizationId: "org",
  repo: "example/policies",
  ref: "main",
  path: "appa.toml",
  interval: "1h" as const,
  githubPatId: null,
  gitlabTokenId: null,
  githubAppConfigId: null,
  revision: "revision",
  sourceCommit: "a".repeat(40),
  setupPullRequestNumber: null,
  lastSyncedAt: "2026-09-15T12:00:00Z",
  lastSyncError: null,
  selfService: true,
  selfServiceDirectory: "mcp",
  selfServiceAutoMerge: false,
};
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  Element.prototype.scrollIntoView = vi.fn();
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  navigation.search = new URLSearchParams();
  // Replacing the URL drops its query, as the router would.
  navigation.replace = vi.fn(() => {
    navigation.search = new URLSearchParams();
  });
  state = {
    validationDirectory: "traces",
    enabled: true,
    hasPolicy: true,
    githubWebUrl: "https://github.com",
    provider: "github",
    source,
    selfService: {
      enabled: true,
      setting: true,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
  };
  environments = [];
  server.use(
    http.get(url, () => HttpResponse.json(state)),
    http.get("http://localhost:9000/api/environments", () =>
      HttpResponse.json({
        environments: environments.map((environment) => ({
          ...environment,
          description: null,
          deployKinds: [],
          canDeploy: true,
        })),
        defaultAssignedCatalogCount: 0,
        resourceDefaults: {},
      }),
    ),
  );
});
afterEach(() => {
  server.resetHandlers();
  vi.restoreAllMocks();
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function show(content = <AppaGithubSyncPanel />) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  render(<QueryClientProvider client={client}>{content}</QueryClientProvider>);
  return client;
}

test("syncs on demand and shows the server's failure while retaining the source", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.use(
    http.patch(url, async ({ request }) => {
      await pending;
      expect(await request.json()).toEqual({ action: "sync" });
      state = {
        ...state,
        source: { ...source, lastSyncError: "GitHub returned HTTP 403" },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Sync now" }));
  expect(
    await screen.findByRole("button", { name: "Syncing…" }),
  ).toBeDisabled();
  finish();
  expect(await screen.findByRole("alert")).toHaveTextContent(
    "GitHub returned HTTP 403",
  );
  expect(screen.getByRole("link", { name: /example\/policies/ })).toBeVisible();
  expect(screen.getByText("Every hour")).toBeVisible();
  // The link opens appa.toml at the root: the card does not name it again.
  expect(screen.queryByText("appa.toml")).toBeNull();
  expect(toast.success).not.toHaveBeenCalled();
});

test("one Finish setup notice names what still waits, and its wizard takes the pieces at hand: the files update pull request, the App's permissions, the check", async () => {
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
  );
  state = {
    ...state,
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "pull_open",
      paths: [".github/workflows/validate.yml", "README.md"],
      withheld: [],
      pull: { number: 4, url: "https://github.com/example/policies/pull/4" },
      checkedAt: new Date(Date.now() - 10_000).toISOString(),
    },
  };
  server.use(http.patch(url, () => HttpResponse.json(state)));
  show();
  expect(await screen.findByText("Finish the Git sync setup")).toBeVisible();
  expect(screen.getByText("Merge PR #4.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  let dialog = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  expect(
    within(dialog).getByRole("link", { name: "Repository files update #4" }),
  ).toHaveAttribute("href", "https://github.com/example/policies/pull/4");
  expect(within(dialog).getByText(/Waiting for merge/)).toBeVisible();
  expect(
    within(dialog).getByRole("link", { name: "Review and merge" }),
  ).toHaveAttribute("href", "https://github.com/example/policies/pull/4");
  // The pull request, then the Finish step, where Done syncs at once.
  expect(within(dialog).queryByText("GitHub App")).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  dialog = await screen.findByRole("dialog", { name: "Finish setup" });
  expect(
    await within(dialog).findByText(
      /updates the files beside the policy: waiting for merge/,
    ),
  ).toBeVisible();
  const actions: unknown[] = [];
  server.use(
    http.patch(url, async ({ request }) => {
      actions.push(await request.json());
      return HttpResponse.json(state);
    }),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(actions).toEqual([{ action: "sync" }]));
  expect(screen.queryByRole("dialog")).toBeNull();
  cleanup();

  // The App may not write workflows: the pull request carries the rest, and
  // the wizard starts with the grant, then the pull requests.
  let lacking: string[] = ["workflows"];
  server.use(
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: ["contents", "pull_requests", "checks", "workflows"].map(
          (name) => ({ name, granted: !lacking.includes(name) }),
        ),
      }),
    ),
  );
  state = {
    ...state,
    source: state.source && { ...state.source, githubAppConfigId: "app-1" },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "pull_open",
      paths: [".github/workflows/validate.yml", "README.md"],
      withheld: [".github/workflows/validate.yml"],
      detail:
        "The GitHub App cannot act on example/policies with Workflows (read and write).",
      pull: { number: 4, url: "https://github.com/example/policies/pull/4" },
      checkedAt: "2026-11-13T09:00:00Z",
    },
  };
  show();
  expect(
    // "PR" and its number wrap as one: a non-breaking space joins them.
    await screen.findByText(
      "Grant the App's Workflows permission, merge PR\u00a0#4.",
      { normalizer: getDefaultNormalizer({ collapseWhitespace: false }) },
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  expect(
    await within(dialog).findByRole("button", { name: "Update App" }),
  ).toBeVisible();
  expect(dialog).toHaveTextContent("Add permissions to the Policy App App");
  expect(dialog.querySelector("code")).toBeNull();
  // What to click on GitHub is a path of its labels, not a sentence.
  expect(
    within(dialog).getByText("Repository permissions").parentElement,
  ).toHaveTextContent(
    "Repository permissions → Workflows → Read and write → Save changes",
  );
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeDisabled();
  cleanup();

  // The last check failed while the pull request waits: still the one to
  // merge, with the failure beside it.
  lacking = [];
  state = {
    ...state,
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "unavailable",
      paths: [".github/workflows/validate.yml", "README.md"],
      withheld: [],
      pull: { number: 4, url: "https://github.com/example/policies/pull/4" },
      detail: "GitHub returned HTTP 502 while proposing the repository files.",
      checkedAt: "2026-11-13T09:00:00Z",
    },
  };
  show();
  expect(await screen.findByText("Merge PR #4.")).toBeVisible();
  expect(
    screen.getByText("Repository files could not be checked"),
  ).toBeVisible();
  cleanup();

  // Only the workflow differs and the check is refused: both permissions,
  // no pull request yet.
  lacking = ["workflows", "checks"];
  state = {
    ...state,
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "needs_permission",
      paths: [".github/workflows/validate.yml"],
      withheld: [".github/workflows/validate.yml"],
      detail:
        "The GitHub App cannot act on example/policies with Workflows (read and write).",
      checkedAt: "2026-11-13T09:00:00Z",
    },
    check: {
      name: "Check OpenAPPA Guardrails",
      state: "refused",
      detail: "a GitHub App needs the Checks permission (read and write)",
    },
  };
  show();
  expect(
    await screen.findByText(
      "Grant the App's Checks and Workflows permissions.",
    ),
  ).toBeVisible();
  cleanup();

  // Every permission granted, current files and a posted check show nothing.
  lacking = [];
  state = {
    ...state,
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "current",
      paths: [],
      checkedAt: "2026-11-13T09:00:00Z",
    },
    check: { name: "Check OpenAPPA Guardrails", state: "posted" },
  };
  show();
  expect(await screen.findByText("Connected")).toBeVisible();
  expect(screen.queryByText(/Finish the Git sync setup/)).toBeNull();
});

test("the pull requests step marks a merge in place without a toast, then moves on to Finish, which stays open once the notice goes", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "pull_open",
      paths: [".github/workflows/validate.yml", "README.md"],
      withheld: [],
      pull: { number: 26, url: "https://github.com/example/policies/pull/26" },
      checkedAt: "2026-11-13T09:00:00Z",
    },
    check: { name: "Check OpenAPPA Guardrails", state: "posted" },
  };
  // The step's first sync still finds the pull request open; the one after
  // the merge on GitHub finds the files current.
  let merged = false;
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    http.patch(url, () => {
      if (merged)
        state = {
          ...state,
          templateFiles: {
            templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
            state: "current",
            paths: [],
            checkedAt: "2026-11-13T09:05:00Z",
          },
        };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  const review = await within(dialog).findByRole("link", {
    name: "Review and merge",
  });
  expect(review).toHaveAttribute(
    "href",
    "https://github.com/example/policies/pull/26",
  );
  // The step's own sync settles before the merge.
  await waitFor(() =>
    expect(within(dialog).queryByText("Checking…")).toBeNull(),
  );
  // Merged on GitHub; coming back to the tab checks again.
  merged = true;
  fireEvent.focus(window);
  expect(await within(dialog).findAllByText("Merged")).not.toHaveLength(0);
  expect(
    within(dialog).getByRole("link", { name: "Repository files update #26" }),
  ).toBeVisible();
  // Nothing waits any more, so the notice goes; the wizard stays open and
  // moves on to Finish, which shows what is in place.
  await waitFor(() =>
    expect(screen.queryByText("Finish the Git sync setup")).toBeNull(),
  );
  const finish = await screen.findByRole(
    "dialog",
    { name: "Finish setup" },
    { timeout: 4000 },
  );
  expect(
    await within(finish).findByText("The files beside the policy are current."),
  ).toBeVisible();
  expect(
    await within(finish).findByText(
      /requires the Check OpenAPPA Guardrails check/,
    ),
  ).toBeVisible();
  expect(toast.success).not.toHaveBeenCalled();
  fireEvent.click(within(finish).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(toast.success).not.toHaveBeenCalled();
});

test("the pull requests step says why a sync failed while a pull request waits, such as one closed without a merge", async () => {
  state = {
    ...state,
    source: {
      ...source,
      githubAppConfigId: "app-1",
      setupPullRequestNumber: 7,
    },
    check: { name: "Check OpenAPPA Guardrails", state: "posted" },
  };
  const closed =
    "Pull request #7 was closed without merging. Reopen it and merge it, or stop the sync.";
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    // The sync the step runs finds the pull request closed, not merged.
    http.patch(url, () => {
      state = {
        ...state,
        source: state.source && { ...state.source, lastSyncError: closed },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  expect(await within(dialog).findByText("Could not sync")).toBeVisible();
  expect(within(dialog).getByText(closed)).toBeVisible();
});

test("right after a permission is granted, the pull requests step holds GitHub's refusal as the card does", async () => {
  state = {
    ...state,
    source: {
      ...source,
      githubAppConfigId: "app-1",
      setupPullRequestNumber: 7,
      lastSyncError: "GitHub returned HTTP 403. Check repository access.",
    },
  };
  let granted = false;
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: true },
          { name: "checks", granted },
        ],
      }),
    ),
    // GitHub still refuses the App for a moment after the grant.
    http.patch(url, () => {
      syncs++;
      return HttpResponse.json(state);
    }),
  );
  let syncs = 0;
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  let dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  await within(dialog).findByText(/^Missing: Checks · checked /);
  granted = true;
  fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
  await waitFor(() =>
    expect(
      within(dialog).getByRole("button", { name: "Continue" }),
    ).toBeEnabled(),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  dialog = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  await within(dialog).findByRole("link", { name: /#7/ });
  // The step's own sync has come back, refused like the one before it.
  await waitFor(() => expect(syncs).toBeGreaterThan(0));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 100));
  });
  expect(within(dialog).queryByText("Could not sync")).toBeNull();
  expect(document.body).not.toHaveTextContent(PLAIN_REFUSAL);
  expect(document.body).not.toHaveTextContent("HTTP 403");
});

test("opening Finish setup syncs, and what that sync finds joins the wizard: a pull request opened since adds the pull requests step", async () => {
  // Only the ruleset waits: the wizard opens on its Finish step alone.
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "current",
      paths: [],
      checkedAt: "2026-11-13T09:00:00Z",
    },
    check: { name: "Check OpenAPPA Guardrails", state: "posted" },
  };
  const actions: unknown[] = [];
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "missing",
          settingsUrl: "https://github.com/example/policies/settings/rules",
          ruleset: { name: "Check OpenAPPA Guardrails" },
        },
      }),
    ),
    // The sync on opening finds the files out of date and opens their
    // pull request.
    http.patch(url, async ({ request }) => {
      actions.push(await request.json());
      state = {
        ...state,
        templateFiles: {
          templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
          state: "pull_open",
          paths: ["README.md"],
          withheld: [],
          pull: {
            number: 7,
            url: "https://github.com/example/policies/pull/7",
          },
          checkedAt: "2026-11-13T09:05:00Z",
        },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", { name: "Finish setup" });
  await waitFor(() => expect(actions).toEqual([{ action: "sync" }]));
  // The step for it joins, before Finish, which stays the step shown.
  const stepper = await within(dialog).findByRole("list", {
    name: "Setup progress",
  });
  expect(stepper).toHaveTextContent("Pull requests");
  expect(stepper).toHaveTextContent("Finish");
  expect(screen.getByRole("dialog", { name: "Finish setup" })).toBe(dialog);
  // And the Finish step names it, waiting for its merge.
  expect(
    await within(dialog).findByText(
      /updates the files beside the policy: waiting for merge/,
    ),
  ).toBeVisible();
  fireEvent.click(
    within(stepper).getByRole("button", { name: /Pull requests/ }),
  );
  expect(
    await screen.findByRole("link", { name: "Repository files update #7" }),
  ).toBeVisible();
});

test("a source read with an access token is not sent to grant an App Workflows: the card says what its token lacks", async () => {
  state = {
    ...state,
    source: { ...source, githubPatId: "pat-1" },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "pull_open",
      paths: [".github/workflows/validate.yml", "README.md"],
      withheld: [".github/workflows/validate.yml"],
      detail:
        "The access token lacks the workflow scope, so it cannot write the validation workflow. Give the token that scope.",
      pull: { number: 4, url: "https://github.com/example/policies/pull/4" },
      checkedAt: "2026-11-13T09:00:00Z",
    },
  };
  show();
  expect(await screen.findByText("Merge PR #4.")).toBeVisible();
  expect(screen.queryByText(/Workflows permission/)).toBeNull();
  expect(
    screen.getByText("Repository files could not be updated"),
  ).toBeVisible();
  expect(screen.getByText(/lacks the workflow scope/)).toBeVisible();
});

test("a branch rule left behind with self-service off is named, and the card says the check is still posted", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
      leftoverRule: {
        checkName: "Check OpenAPPA Guardrails",
        url: "https://github.com/example/policies/rules/5",
      },
    },
    autoMerge: { enabled: false, setting: false },
  };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
  );
  show();
  // One short sentence: the ruleset on GitHub, and what the check is.
  const check = await screen.findByRole("link", { name: "guardrails check" });
  expect(check).toHaveAttribute("href", expect.stringMatching(/\/git-sync$/));
  const line = check.closest("p") as HTMLElement;
  expect(line).toHaveTextContent(
    /^Ruleset still requires the guardrails check\.$/,
  );
  expect(within(line).getByRole("link", { name: "Ruleset" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/rules/5",
  );
});

test("a branch rule that needs a change leaves self-service ready to be enabled, and the card offers to finish the setup", async () => {
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "incomplete",
          url: "https://github.com/example/policies/rules/5",
          settingsUrl: "https://github.com/example/policies/settings/rules",
          detail:
            "The rule takes the Guardrails Policy Admission check from any source, so a passing one could be posted with any token. Edit it to take the check from the GitHub App only.",
        },
      }),
    ),
  );
  show();
  // The heading says the state; what to change is the wizard's to say.
  expect(
    await screen.findByRole("heading", {
      name: "MCP Guardrails Self-Service is ready to be Enabled",
    }),
  ).toBeVisible();
  expect(screen.queryByText(/protects the policy on the/)).toBeNull();
  expect(screen.getByRole("button", { name: "Finish setup" })).toBeEnabled();
});

test("Finish setup lists the permissions an existing GitHub App lacks, with where to grant and accept them", async () => {
  state = { ...state, source: { ...source, githubAppConfigId: "app-1" } };
  let granted = false;
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "needs_permission" },
      }),
    ),
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: true },
          { name: "checks", granted },
        ],
      }),
    ),
  );
  show();
  expect(
    await screen.findByRole("heading", {
      name: "MCP Guardrails Self-Service is ready to be Enabled",
    }),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Grant the App's Checks permission, finish the self-service protection.",
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  expect(
    await within(dialog).findByText(
      (_, element) =>
        element?.tagName === "SPAN" &&
        /^Missing: Checks · checked /.test(element.textContent ?? ""),
    ),
  ).toBeVisible();
  expect(
    within(dialog).getByRole("button", { name: /Update App/ }),
  ).toBeEnabled();
  expect(
    within(dialog).getByRole("button", { name: "Approve the request" }),
  ).toBeEnabled();
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeDisabled();
  granted = true;
  fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
  await waitFor(() =>
    expect(
      within(dialog).getByRole("button", { name: "Continue" }),
    ).toBeEnabled(),
  );
  expect(
    within(dialog).getByText(/has the required permissions/),
  ).toBeVisible();
});

test("permissions the App's settings already ask for wait for one approval: the notice says to accept them without naming each", async () => {
  state = { ...state, source: { ...source, githubAppConfigId: "app-1" } };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "needs_permission" },
      }),
    ),
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true, requested: true },
          { name: "pull_requests", granted: false, requested: true },
          { name: "checks", granted: false, requested: true },
        ],
      }),
    ),
  );
  show();
  expect(
    await screen.findByText(
      "Accept the App's permissions, finish the self-service protection.",
    ),
  ).toBeVisible();
});

test("Finish setup opened before GitHub has answered on the App's permissions moves to the GitHub App step once one turns out missing", async () => {
  state = { ...state, source: { ...source, githubAppConfigId: "app-1" } };
  let answered = false;
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "incomplete",
          url: "https://github.com/example/policies/rules/5",
          settingsUrl: "https://github.com/example/policies/settings/rules",
        },
      }),
    ),
    http.get(`${url}/app-permissions`, async () => {
      // GitHub answers on the permissions after the card is up.
      await delay(150);
      answered = true;
      return HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: true },
          { name: "checks", granted: false },
          { name: "workflows", granted: true },
        ],
      });
    }),
    http.patch(url, () => HttpResponse.json(state)),
  );
  show();
  // The ruleset alone is enough for the notice, so it is there first.
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  expect(answered).toBe(false);
  // The wizard was opened on what was known; the App's missing permission
  // is the first thing to do, so it is shown, not left behind in the stepper.
  const dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  expect(
    await within(dialog).findByText(/^Missing: Checks · checked /),
  ).toBeVisible();
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeDisabled();
});

test("Enable walks through the App's permission, the folder, the include pull request and the ruleset the administrator imports; the card then names the pull request still to merge", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1", selfService: false },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
  };
  let include: Record<string, unknown> = { folder: "mcp", state: "missing" };
  const ruleset = {
    name: "Guardrails Policy Admission",
    target: "branch",
    source_type: "Repository",
    source: "example/policies",
    enforcement: "active",
    conditions: { ref_name: { include: ["refs/heads/main"], exclude: [] } },
    bypass_actors: [],
    rules: [
      {
        type: "required_status_checks",
        parameters: {
          strict_required_status_checks_policy: false,
          required_status_checks: [
            { context: "Guardrails Policy Admission", integration_id: 123 },
          ],
        },
      },
    ],
  };
  let branchRules: Record<string, unknown> = {
    state: "missing",
    settingsUrl: "https://github.com/example/policies/settings/rules",
    ruleset,
  };
  const protection = vi.fn(() =>
    HttpResponse.json({
      checkName: "Guardrails Policy Admission",
      include,
      branchRules,
    }),
  );
  const opened = vi.spyOn(window, "open").mockImplementation(() => null);
  const files: Blob[] = [];
  let downloaded: string | null = null;
  URL.createObjectURL = vi.fn((blob: Blob | MediaSource) => {
    files.push(blob as Blob);
    return "blob:ruleset";
  });
  URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    downloaded = this.download;
  });
  const actions: unknown[] = [];
  server.use(
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: true },
          { name: "checks", granted: true },
        ],
      }),
    ),
    http.get(`${url}/protection`, protection),
    http.patch(url, async ({ request }) => {
      const body = (await request.json()) as {
        action: string;
        enabled?: boolean;
      };
      actions.push(body);
      if (body.action === "sync") return HttpResponse.json(state);
      if (body.action === "include_servers") {
        include = {
          folder: "rules/servers",
          state: "pull_open",
          pull: {
            number: 12,
            url: "https://github.com/example/policies/pull/12",
          },
        };
        return HttpResponse.json(state);
      }
      if (body.action === "self_service_auto_merge") {
        const merges = body.enabled === true;
        state = {
          ...state,
          source: state.source && {
            ...state.source,
            selfServiceAutoMerge: merges,
          },
          selfService: {
            ...state.selfService,
          },
          autoMerge: { enabled: merges, setting: merges },
        };
        return HttpResponse.json(state);
      }
      const on = body.enabled === true;
      state = {
        ...state,
        source: {
          ...source,
          githubAppConfigId: "app-1",
          selfService: on,
          selfServiceDirectory: on ? "rules/servers" : "mcp",
          selfServiceAutoMerge: false,
        },
        selfService: {
          enabled: on,
          setting: on,
          directory: on ? "rules/servers" : "mcp",
        },
        autoMerge: { enabled: false, setting: false },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  const enable = await screen.findByRole("button", { name: "Enable" });
  expect(enable).toBeEnabled();
  // Off: no protection to show, and nothing is read for it.
  expect(screen.queryByText(/Self-service branch protection/)).toBeNull();
  expect(protection).not.toHaveBeenCalled();

  fireEvent.click(enable);
  const dialog = await screen.findByRole("dialog", {
    name: "MCP Guardrails Self-Service",
  });
  expect(
    await within(dialog).findByText(/has the required permissions/),
  ).toBeVisible();
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));

  // The folder, mcp unless changed.
  const folder = await within(dialog).findByLabelText("Self-service folder");
  expect(folder).toHaveValue("mcp");
  fireEvent.change(folder, { target: { value: "rules/servers" } });
  // Auto-merge is the repository's setting, chosen in Git sync's Repository
  // step: turning self-service on offers no choice of it.
  expect(
    within(dialog).queryByRole("checkbox", {
      name: "Auto-merge pull requests",
    }),
  ).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));

  // The switch, the pull request, then the ruleset, each reported.
  expect(
    await within(dialog).findByText("MCP Guardrails Self-Service is on"),
  ).toBeVisible();
  // Opened is not merged: the row waits for the merge, with no check mark.
  const includeRow = (
    await within(dialog).findByRole("link", { name: "PR #12" })
  ).closest("li");
  expect(includeRow).toHaveTextContent(
    "PR #12 adds rules/servers/*.toml to appa.toml: waiting for merge.",
  );
  expect(
    within(includeRow as HTMLElement).getByText("Action needed"),
  ).toBeInTheDocument();
  expect(actions).toEqual([
    { action: "self_service", enabled: true, directory: "rules/servers" },
    { action: "include_servers" },
  ]);
  // The ruleset is the administrator's to import: the file, the page, and
  // a way to check once it is in.
  expect(
    (await within(dialog).findByText(/Import the branch ruleset/)).closest(
      "li",
    ),
  ).toHaveTextContent(
    "Import the branch ruleset, so a pull request merges only once the Guardrails Policy Admission check passes.New ruleset → Import a ruleset → the downloaded file → Create",
  );
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Download ruleset" }),
  );
  expect(downloaded).toBe("guardrails-policy-admission.ruleset.json");
  expect(JSON.parse(await (files[0] as Blob).text())).toEqual(ruleset);
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Open rulesets" }),
  );
  expect(opened).toHaveBeenCalledWith(
    "https://github.com/example/policies/settings/rules",
    "archestra-github-app",
  );
  branchRules = {
    state: "active",
    url: "https://github.com/example/policies/rules/5",
  };
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: "Check again",
    }),
  );
  expect(
    await within(dialog).findByText(
      /requires the Guardrails Policy Admission check on the branch/,
    ),
  ).toBeVisible();
  expect(within(dialog).getByRole("link", { name: "Ruleset" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/rules/5",
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );

  // On, with the include's pull request still to merge: the card names it.
  const link = await screen.findByRole("link", { name: "Pull request #12" });
  expect(
    screen.getByRole("heading", {
      name: "MCP Guardrails Self-Service is ready to be Enabled",
    }),
  ).toBeVisible();
  expect(link.closest("p")).toHaveTextContent(
    "Pull request #12 adds rules/servers/*.toml to appa.toml. Merge pull request → Confirm merge, then Sync now.",
  );
  expect(screen.getByText("Merge PR #12.")).toBeVisible();
  // Once on, the row offers no switch of its own: Edit changes or turns it off.
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Disable" })).toBeNull();
  expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
});

test("Enable turns self-service on and leaves auto-merge as the repository has it", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1", selfService: false },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
  };
  const actions: unknown[] = [];
  server.use(
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [{ name: "checks", granted: true }],
      }),
    ),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    http.patch(url, async ({ request }) => {
      const body = (await request.json()) as { action: string };
      actions.push(body);
      if (body.action === "self_service")
        state = {
          ...state,
          selfService: { ...state.selfService, enabled: true, setting: true },
        };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Enable" }));
  const dialog = await screen.findByRole("dialog", {
    name: "MCP Guardrails Self-Service",
  });
  await within(dialog).findByText(/has the required permissions/);
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  await within(dialog).findByLabelText("Self-service folder");
  fireEvent.click(within(dialog).getByRole("button", { name: "Turn on" }));
  expect(
    await within(dialog).findByText("MCP Guardrails Self-Service is on"),
  ).toBeVisible();
  expect(actions).toEqual([
    { action: "self_service", enabled: true, directory: "mcp" },
  ]);
});

test("locks self-service while the environment variable sets it, naming the variable and its values", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1", selfService: false },
    selfService: {
      enabled: true,
      setting: false,
      directory: "mcp",
      environment: {
        variable: "ARCHESTRA_OPENAPPA_SELF_SERVICE",
        value: "enabled",
      },
    },
    autoMerge: { enabled: false, setting: false },
  };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "missing" },
      }),
    ),
  );
  show();
  const locked = await screen.findByRole("combobox", {
    name: "MCP Guardrails Self-Service",
  });
  expect(locked).toHaveTextContent("On");
  expect(locked).toBeDisabled();
  expect(locked).toHaveAccessibleDescription(
    "Unset the environment variable to edit this setting.",
  );
  expect(
    screen.getByText(
      (_, element) =>
        element?.tagName === "CODE" &&
        element.textContent === "ARCHESTRA_OPENAPPA_SELF_SERVICE=enabled",
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("button", {
      name: "MCP Guardrails Self-Service environment values",
    }),
  ).toBeEnabled();
  // In force: the heading follows the repository all the same.
  expect(
    await screen.findByRole("heading", {
      name: "MCP Guardrails Self-Service is ready to be Enabled",
    }),
  ).toBeVisible();
});

test("with setup complete the card says self-service is Enabled, where the servers' files go and which ruleset holds", async () => {
  state = { ...state, source: { ...source, githubAppConfigId: "app-1" } };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
  );
  show();
  expect(
    await screen.findByRole("heading", {
      name: "MCP Guardrails Self-Service is Enabled",
    }),
  ).toBeVisible();
  expect(
    screen.getByText("Lets MCP owners manage their MCPs' Guardrails.", {
      exact: false,
    }),
  ).toBeVisible();
  const folder = screen.getByRole("link", { name: "mcp/" });
  expect(folder).toHaveAttribute(
    "href",
    "https://github.com/example/policies/tree/main/mcp",
  );
  expect(folder.closest("p")).toHaveTextContent(
    "Each MCP server policy file goes to mcp/.",
  );
  expect(screen.getByText(/protects the policy on the/)).toHaveTextContent(
    "Ruleset protects the policy on the branch",
  );
  expect(screen.getByRole("link", { name: "Ruleset" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/rules/5",
  );
  expect(screen.getByRole("link", { name: "branch" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/tree/main",
  );
  expect(screen.queryByRole("button", { name: "Finish setup" })).toBeNull();
});

test("the environments' pull request shows on the card, and Show progress opens its progress", async () => {
  state = {
    ...state,
    environmentFolders: {
      state: "pull_open",
      changes: ["Creates environments/audit for the Audit environment."],
      pull: { number: 41, url: "https://github.com/example/policies/pull/41" },
      autoMerge: true,
      checkedAt: "2026-09-15T12:00:00Z",
    },
  };
  show();
  expect(
    await screen.findByText("Environments' guardrails are updating"),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Pull request #41 on the policy repository merges by itself once its checks pass.",
    ),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Show progress" }));
  const progress = await screen.findByRole("dialog", {
    name: "Environments' folders on the policy repository",
  });
  expect(within(progress).getByRole("link", { name: "#41" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/pull/41",
  );
});

test("the card says whether auto-merge is enabled, in both states, and offers no control for it", async () => {
  state = { ...state, source: { ...source, githubAppConfigId: "app-1" } };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "active" },
      }),
    ),
  );
  const statusLine = (text: string) =>
    screen.findByText(
      (_, element) => element?.tagName === "P" && element.textContent === text,
    );
  show();
  expect(
    await statusLine(
      "Auto-merge is Disabled. Guardrails pull requests have to be merged manually.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("checkbox")).toBeNull();
  cleanup();

  state = {
    ...state,
    source: {
      ...source,
      githubAppConfigId: "app-1",
      selfServiceAutoMerge: true,
    },
    selfService: {
      ...state.selfService,
    },
    autoMerge: { enabled: true, setting: true },
  };
  show();
  expect(
    await statusLine(
      "Auto-merge is Enabled. Admitted Guardrails pull requests merge automatically.",
    ),
  ).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
});

test("auto-merge set by the environment variable names the variable on its status line; it shows with self-service off too, and not without a GitHub App", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
    autoMerge: {
      enabled: true,
      setting: false,
      environment: {
        variable: "ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE",
        value: "enabled",
      },
    },
  };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "active" },
      }),
    ),
  );
  show();
  expect(
    await screen.findByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent ===
          "Auto-merge is Enabled. Admitted Guardrails pull requests merge automatically. Set with ARCHESTRA_OPENAPPA_SELF_SERVICE_AUTO_MERGE.",
    ),
  ).toBeVisible();
  cleanup();

  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1", selfService: false },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
  };
  show();
  expect(
    await screen.findByRole("heading", {
      name: "MCP Guardrails Self-Service is Disabled",
    }),
  ).toBeVisible();
  // Auto-merge is the repository's: it holds with self-service off.
  expect(
    screen.getByText(
      (_, element) =>
        element?.tagName === "P" &&
        element.textContent ===
          "Auto-merge is Disabled. Guardrails pull requests have to be merged manually.",
    ),
  ).toBeVisible();
  expect(screen.queryByText(/policy file goes to/)).toBeNull();
  cleanup();

  // Without a GitHub App nothing merges by itself, so there is no line.
  state = { ...state, source: { ...source, selfService: false } };
  show();
  expect(
    await screen.findByText(
      /Connect the policy repository through a GitHub App/,
    ),
  ).toBeVisible();
  expect(screen.queryByText(/Auto-merge is/)).toBeNull();
});

test("self-service needs a GitHub App: a source without one says so and offers no Enable", async () => {
  state = {
    ...state,
    source: { ...source, selfService: false },
    selfService: {
      enabled: false,
      setting: false,
      directory: "mcp",
    },
    autoMerge: { enabled: false, setting: false },
  };
  show();
  expect(
    await screen.findByText(
      /Connect the policy repository through a GitHub App/,
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", {
      name: "MCP Guardrails Self-Service is Disabled",
    }),
  ).toBeVisible();
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  expect(screen.getByRole("link", { name: /Learn more/ })).toHaveAttribute(
    "href",
    expect.stringContaining("git-sync#mcp-guardrails-self-service"),
  );
  expect(screen.queryByText(/Self-service branch protection/)).toBeNull();
});

test("confirms disconnect, stops automatic updates and preserves the accepted policy", async () => {
  server.use(
    http.patch(url, async ({ request }) => {
      expect(await request.json()).toEqual({ action: "disconnect" });
      state = { ...state, source: { ...source, interval: null } };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Stop syncing" }));
  expect(await screen.findByText("Stop APPA policy sync?")).toBeVisible();
  const buttons = screen.getAllByRole("button", { name: "Stop syncing" });
  fireEvent.click(buttons[buttons.length - 1]);
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Sync now" }),
    ).not.toBeInTheDocument(),
  );
  expect(
    await screen.findByRole("button", { name: "Reconnect GitHub" }),
  ).toBeVisible();
  expect(
    screen.getByText(/Your last synced policy stays active/),
  ).toBeVisible();
});

test("read-only users see status without mutation controls", async () => {
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data:
          permissions.organizationSettings?.every(
            (action) => action === "read",
          ) ?? false,
      }) as ReturnType<typeof useHasPermissions>,
  );
  show();
  expect(await screen.findByText("Connected")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Sync now" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Edit" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("button", { name: "Stop syncing" }),
  ).not.toBeInTheDocument();
});

test("a load failure stays an error until the user retries", async () => {
  server.use(http.get(url, () => new HttpResponse(null, { status: 503 })));
  show();
  expect(await screen.findByText("Could not load APPA sync")).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Connect GitHub" }),
  ).not.toBeInTheDocument();
  server.use(http.get(url, () => HttpResponse.json(state)));
  fireEvent.click(screen.getByRole("button", { name: "Retry" }));
  expect(await screen.findByText("Connected")).toBeVisible();
});

const appId = "11111111-1111-4111-8111-111111111111";
const otherId = "22222222-2222-4222-8222-222222222222";
const githubApp = "http://localhost:9000/api/openappa/github-app";
/** The organization's GitHub Apps, as saved credentials. */
function serveApps(apps: [string, string][]) {
  server.use(
    http.get("http://localhost:9000/api/credentials", () =>
      HttpResponse.json(
        apps.map(([id, name]) => ({
          id,
          name,
          kind: "github_app",
          allowOrganization: true,
          organizationConfigured: true,
        })),
      ),
    ),
    http.get(`${githubApp}/pending`, () => HttpResponse.json(null)),
    http.get(`${githubApp}/accounts`, () =>
      HttpResponse.json(apps.map(([id]) => ({ id, account: "example" }))),
    ),
  );
}
/** What each App can reach; only the chosen App's list is asked for. */
function serveRepositories(byApp: Record<string, string[]>) {
  server.use(
    http.get(`${githubApp}/repositories`, ({ request }) => {
      const id = new URL(request.url).searchParams.get("credentialId") ?? "";
      return HttpResponse.json({
        repositories: (byApp[id] ?? []).map((fullName) => ({
          fullName,
          private: true,
          description: null,
          template: fullName.endsWith("/openappa-policy"),
        })),
        manageUrl:
          "https://github.com/organizations/example/settings/installations/1",
      });
    }),
  );
}

test("links an existing repository whose policy lives elsewhere through Advanced", async () => {
  state = { ...state, hasPolicy: false, source: null };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/other", "example/policies"] });
  server.use(
    http.get(`${githubApp}/repository`, ({ request }) => {
      const query = new URL(request.url).searchParams;
      expect(query.get("credentialId")).toBe(appId);
      return HttpResponse.json({
        status:
          query.get("repo") === "example/policies" &&
          query.get("ref") === "prod" &&
          query.get("path") === "policy/appa.toml"
            ? "policy"
            : "other",
        validations: true,
      });
    }),
    http.post(`${url}/repository`, async ({ request }) => {
      expect(await request.json()).toEqual({
        owner: "example",
        name: "policies",
        githubAppConfigId: appId,
        interval: "5m",
        selfService: false,
        // Auto-merge is the repository's setting: on for a new connection
        // through a GitHub App, with self-service or without.
        selfServiceAutoMerge: true,
        existing: true,
        replace: false,
        ref: "prod",
        path: "policy/appa.toml",
      });
      state = {
        ...state,
        source: {
          ...source,
          ref: "prod",
          path: "policy/appa.toml",
          githubAppConfigId: appId,
          sourceCommit: null,
          lastSyncedAt: null,
        },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
  fireEvent.change(screen.getByLabelText("Organization"), {
    target: { value: "example" },
  });
  fireEvent.click(screen.getByText("Use an existing repository"));
  // With a single App there is nothing to pick: it goes straight on to
  // Self-service, which follows the App now that every App has Checks.
  fireEvent.click(await screen.findByText("Use an App I already have"));
  expect(
    await screen.findByRole("checkbox", {
      name: "MCP Guardrails Self-Service",
    }),
  ).toBeChecked();
  expect(screen.getByLabelText("Self-service folder")).toHaveValue("mcp");
  expect(
    screen.getByText(/MCP owners can manage their guardrails\./),
  ).toBeVisible();
  fireEvent.click(
    screen.getByRole("checkbox", { name: "MCP Guardrails Self-Service" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Continue" }));
  // Changing what the App can reach is a click path from its page on GitHub,
  // and Refresh sits beside the list it reads again.
  const repositories = await screen.findByRole("combobox", {
    name: "Repository",
  });
  const access = screen.getByRole("link", { name: "Repository access" });
  expect(access).toHaveAttribute(
    "href",
    "https://github.com/organizations/example/settings/installations/1",
  );
  // The whole description: the header already says whose repositories these are.
  expect(access.closest("p")).toHaveTextContent(
    /^Don't see yours\? Repository access → Select repositories → Save$/,
  );
  const refresh = within(repositories.parentElement as HTMLElement).getByRole(
    "button",
    { name: "Refresh" },
  );
  fireEvent.click(refresh);
  expect(await screen.findByText("Refreshed")).toBeInTheDocument();
  fireEvent.click(repositories);
  fireEvent.click(screen.getByRole("option", { name: /example\/policies/ }));
  expect(
    await screen.findByText(/No appa.toml/, {}, { timeout: 3000 }),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Connect repository" }),
  ).toBeDisabled();
  // The schedule shows above Advanced, every 15 minutes unless changed.
  Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
  Element.prototype.setPointerCapture = vi.fn();
  Element.prototype.releasePointerCapture = vi.fn();
  const user = userEvent.setup();
  const schedule = screen.getByRole("combobox", { name: "Sync schedule" });
  expect(schedule).toHaveTextContent("Every 15 minutes");
  await user.click(schedule);
  await user.click(
    await screen.findByRole("option", { name: "Every 5 minutes" }),
  );
  expect(schedule).toHaveTextContent("Every 5 minutes");
  fireEvent.click(screen.getByRole("button", { name: /Advanced/ }));
  expect(screen.queryByText(/schedule\)/)).toBeNull();
  fireEvent.change(screen.getByLabelText("Branch"), {
    target: { value: "prod" },
  });
  fireEvent.change(screen.getByLabelText("Policy file"), {
    target: { value: "policy/appa.toml" },
  });
  expect(
    await screen.findByText(/Found policy\/appa.toml/, {}, { timeout: 3000 }),
  ).toBeVisible();
  server.use(http.patch(url, () => HttpResponse.json(state)));
  fireEvent.click(screen.getByRole("button", { name: "Connect repository" }));
  // The Finish step follows the connect, and Done closes it.
  const checklist = await screen.findByRole("dialog", { name: "Finish setup" });
  expect(
    await within(checklist).findByText(
      "Repository connected and the policy pulled",
    ),
  ).toBeVisible();
  fireEvent.click(within(checklist).getByRole("button", { name: "Done" }));
  expect(await screen.findByText("Waiting for the first sync")).toBeVisible();
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

test.each(["enabled", "disabled"] as const)(
  "new App setup follows the %s self-service environment setting",
  async (value) => {
    state = {
      ...state,
      source: null,
      selfService: {
        ...state.selfService,
        enabled: value === "enabled",
        environment: {
          variable: "ARCHESTRA_OPENAPPA_SELF_SERVICE",
          value,
        },
      },
    };
    serveApps([[appId, "Policy App"]]);
    show();
    fireEvent.click(
      await screen.findByRole("button", { name: "Set up Git sync" }),
    );
    fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
    fireEvent.change(screen.getByLabelText("Organization"), {
      target: { value: "example" },
    });
    fireEvent.click(screen.getByText("Use an existing repository"));
    fireEvent.click(await screen.findByText("Use an App I already have"));
    const choice = await screen.findByRole("checkbox", {
      name: "MCP Guardrails Self-Service",
    });
    expect(choice).toBeDisabled();
    if (value === "enabled") {
      expect(choice).toBeChecked();
      expect(screen.getByLabelText("Self-service folder")).toHaveValue("mcp");
    } else {
      expect(choice).not.toBeChecked();
      expect(
        screen.queryByLabelText("Self-service folder"),
      ).not.toBeInTheDocument();
    }
  },
);

test("starts fresh from the template, connects it through a chosen App and finishes once the setup PR merges", async () => {
  const open = vi.spyOn(window, "open").mockReturnValue(null);
  state = { ...state, source: null };
  serveApps([
    [appId, "Policy App"],
    [otherId, "Other App"],
  ]);
  serveRepositories({ [appId]: ["example/openappa-policy"] });
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "template", validations: null }),
    ),
    http.post(`${url}/repository`, async ({ request }) => {
      expect(await request.json()).toEqual({
        owner: "example",
        name: "openappa-policy",
        githubAppConfigId: appId,
        interval: "15m",
        selfService: false,
        selfServiceAutoMerge: true,
        existing: true,
        replace: false,
      });
      state = {
        ...state,
        source: {
          ...source,
          repo: "example/openappa-policy",
          githubAppConfigId: appId,
          sourceCommit: null,
          setupPullRequestNumber: 7,
        },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
  fireEvent.change(screen.getByLabelText("Organization"), {
    target: { value: "example" },
  });
  fireEvent.click(screen.getByText("Start fresh"));
  expect(screen.getByText("Create repository").parentElement).toHaveTextContent(
    "Private → Create repository",
  );
  fireEvent.click(screen.getByRole("button", { name: /Create on GitHub/ }));
  const created = new URL(String(open.mock.calls[0][0]));
  expect(created.origin + created.pathname).toBe("https://github.com/new");
  expect(Object.fromEntries(created.searchParams)).toEqual({
    template_owner: "archestra-ai",
    template_name: "openappa-config",
    owner: "example",
    name: "openappa-policy",
    visibility: "private",
  });
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByText("Use an App I already have"));
  fireEvent.click(await screen.findByRole("radio", { name: /Policy App/ }));
  // Checks is among the permissions every App gets, self-service or not.
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  expect(
    await screen.findByRole("checkbox", {
      name: "MCP Guardrails Self-Service",
    }),
  ).toBeChecked();
  fireEvent.click(
    screen.getByRole("checkbox", { name: "MCP Guardrails Self-Service" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  // The new template copy is picked without a search.
  expect(
    await screen.findByText("OpenAPPA template", {}, { timeout: 3000 }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Connect repository" }));
  // Repository rules require a pull request: the Finish step waits on it.
  const checklist = await screen.findByRole("dialog", { name: "Finish setup" });
  expect(
    await within(checklist).findByText(
      /carries the initial policy: waiting for merge/,
    ),
  ).toBeVisible();
  expect(
    within(checklist).getByRole("link", { name: "PR #7" }),
  ).toHaveAttribute(
    "href",
    "https://github.com/example/openappa-policy/pull/7",
  );
  // Not merged yet: the check stays quiet, since the Finish step says so.
  let checks = 0;
  server.use(
    http.patch(url, () => {
      checks += 1;
      return HttpResponse.json(state);
    }),
  );
  fireEvent.focus(window);
  await waitFor(() => expect(checks).toBe(1));
  await waitFor(() =>
    expect(screen.queryByText("Checking…")).not.toBeInTheDocument(),
  );
  expect(toast.info).not.toHaveBeenCalled();
  expect(
    within(checklist).getByText(
      /carries the initial policy: waiting for merge/,
    ),
  ).toBeVisible();
  server.use(
    http.patch(url, async ({ request }) => {
      expect(await request.json()).toEqual({ action: "sync" });
      state = {
        ...state,
        source: {
          ...source,
          repo: "example/openappa-policy",
          githubAppConfigId: appId,
          sourceCommit: "b".repeat(40),
          setupPullRequestNumber: null,
        },
      };
      return HttpResponse.json(state);
    }),
  );
  // Coming back from merging on GitHub checks at once.
  fireEvent.focus(window);
  expect(
    await within(checklist).findByText(/^The policy syncs from/),
  ).toBeVisible();
  // The row says it: no toast over the wizard.
  expect(toast.success).not.toHaveBeenCalledWith(
    "Initial policy merged. Policy synced from GitHub.",
  );
  fireEvent.click(within(checklist).getByRole("button", { name: "Done" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

test("editing an App-backed source keeps its repository and only warns about missing validations", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: appId },
  };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  let saved: unknown;
  const actions: unknown[] = [];
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: false }),
    ),
    http.put(url, async ({ request }) => {
      saved = await request.json();
      return HttpResponse.json(state);
    }),
    http.patch(url, async ({ request }) => {
      actions.push(await request.json());
      return HttpResponse.json(state);
    }),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
  );
  show();
  vi.mocked(toast.success).mockClear();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(await screen.findByText("Edit Git sync")).toBeVisible();
  // Opening Edit pulls at once, so what is out of date opens its pull
  // requests before the Finish step lists them; one pull, no toast.
  await waitFor(() => expect(actions).toEqual([{ action: "sync" }]));
  expect(toast.success).not.toHaveBeenCalled();
  // Every earlier step opens again, as for a new setup: the organization
  // and the start choice, then the App, where another can be created.
  const stepper = screen.getByRole("list", { name: "Setup progress" });
  fireEvent.click(within(stepper).getByRole("button", { name: /Start/ }));
  expect(screen.getByLabelText("Organization")).toHaveValue("example");
  fireEvent.click(screen.getByText("Use an existing repository"));
  expect(
    await screen.findByRole("radio", { name: /Policy App/ }),
  ).toBeChecked();
  expect(
    screen.getByRole("button", { name: "Create a new GitHub App instead" }),
  ).toBeVisible();
  fireEvent.click(within(stepper).getByRole("button", { name: /Repository/ }));
  expect(
    await screen.findByText("No traces/ folder", {}, { timeout: 3000 }),
  ).toBeVisible();
  // The repository already syncing is kept, not announced as a new find.
  expect(
    within(screen.getByRole("dialog")).queryByText(/becomes your policy/),
  ).not.toBeInTheDocument();
  expect(screen.queryByLabelText("Branch")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  // With self-service on, the dialog stays open on what the save brought.
  const dialog = screen.getByRole("dialog");
  expect(
    await within(dialog).findByText("Git sync saved and the policy pulled"),
  ).toBeVisible();
  expect(
    await within(dialog).findByText(/requires the .* check on the branch/),
  ).toBeVisible();
  const included = (
    await within(dialog).findAllByText(
      (_, element) =>
        element?.tagName === "SPAN" &&
        element.textContent === "appa.toml includes mcp/*.toml.",
    )
  )[0];
  expect(included).toBeVisible();
  expect(
    within(included?.closest("li") as HTMLElement).getByLabelText("Done"),
  ).toBeInTheDocument();
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
  expect(saved).toEqual({
    repo: "example/policies",
    ref: "main",
    path: "appa.toml",
    interval: "1h",
    validationDirectory: "traces",
    githubPatId: null,
    gitlabTokenId: null,
    // Editing keeps the source's own self-service setting.
    githubAppConfigId: appId,
    selfService: true,
    selfServiceDirectory: "mcp",
    selfServiceAutoMerge: false,
  });
});

test("the Self-service step does not mention the branch ruleset; the Finish step shows it once App and repository are set: in place with its link, or what to import", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: appId },
  };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  let branchRules: Record<string, unknown> = {
    state: "active",
    url: "https://github.com/example/policies/rules/5",
  };
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: true }),
    ),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules,
      }),
    ),
  );
  const openStep = async (name: RegExp) => {
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(
      within(
        within(dialog).getByRole("list", { name: "Setup progress" }),
      ).getByRole("button", { name }),
    );
    return dialog;
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  let dialog = await openStep(/Self-service/);
  expect(
    await within(dialog).findByRole("checkbox", {
      name: "MCP Guardrails Self-Service",
    }),
  ).toBeVisible();
  // The step says nothing about the ruleset: the Finish step brings it.
  expect(within(dialog).queryByText(/ruleset/i)).toBeNull();
  // The Finish step opens from any step of an edit, and reads what is in place.
  dialog = await openStep(/Finish/);
  expect(
    (
      await within(dialog).findAllByText(
        (_, element) =>
          element?.tagName === "SPAN" &&
          /^Ruleset requires the Check OpenAPPA Guardrails check on the branch/.test(
            element.textContent ?? "",
          ),
      )
    )[0],
  ).toBeVisible();
  expect(within(dialog).getByRole("link", { name: "Ruleset" })).toHaveAttribute(
    "href",
    "https://github.com/example/policies/rules/5",
  );
  cleanup();

  // Not imported yet: what to import, with the file and the settings.
  branchRules = {
    state: "missing",
    settingsUrl: "https://github.com/example/policies/settings/rules",
    ruleset: { name: "Check OpenAPPA Guardrails" },
  };
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  dialog = await openStep(/Finish/);
  expect(
    await within(dialog).findByRole("button", { name: "Download ruleset" }),
  ).toBeVisible();
  expect(
    within(dialog).getByRole("button", { name: "Open rulesets" }),
  ).toBeVisible();
});

test("editing keeps the saved auto-merge choice on the Repository step, with self-service or without, and changes it", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: appId, selfServiceAutoMerge: true },
    autoMerge: { enabled: true, setting: true },
  };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  let saved: Record<string, unknown> | undefined;
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: true }),
    ),
    http.put(url, async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      return HttpResponse.json(state);
    }),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: { state: "active" },
      }),
    ),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  const dialog = await screen.findByRole("dialog");
  // Editing opens on the Repository step, where the setting lives.
  const autoMerge = await within(dialog).findByRole("checkbox", {
    name: "Auto-merge pull requests",
  });
  expect(autoMerge).toBeChecked();
  // The Self-service step no longer offers it, and turning self-service off
  // leaves it where it is.
  const stepper = within(dialog).getByRole("list", { name: "Setup progress" });
  fireEvent.click(
    within(stepper).getByRole("button", { name: /Self-service/ }),
  );
  fireEvent.click(
    await within(dialog).findByRole("checkbox", {
      name: "MCP Guardrails Self-Service",
    }),
  );
  expect(
    within(dialog).queryByRole("checkbox", {
      name: "Auto-merge pull requests",
    }),
  ).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  const again = await within(dialog).findByRole("checkbox", {
    name: "Auto-merge pull requests",
  });
  expect(again).toBeChecked();
  fireEvent.click(again);
  fireEvent.click(await within(dialog).findByRole("button", { name: "Save" }));
  await waitFor(() => expect(saved).toBeDefined());
  expect(saved).toMatchObject({
    selfService: false,
    selfServiceAutoMerge: false,
  });
  // Off, the environments are not sent: the saved choice stands.
  expect(saved).not.toHaveProperty("selfServiceEnvironments");
});

test("connecting an existing repository with self-service keeps the checklist open on the setup pull request, with the ruleset to import", async () => {
  state = { ...state, hasPolicy: true, source: null };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  const actions: unknown[] = [];
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: true }),
    ),
    http.post(`${url}/repository`, async ({ request }) => {
      expect(await request.json()).toEqual({
        owner: "example",
        name: "policies",
        githubAppConfigId: appId,
        interval: "15m",
        selfService: true,
        selfServiceAutoMerge: true,
        existing: true,
        replace: false,
      });
      // The repository holds its own policy: the current one goes in as a
      // pull request, the servers' include with it.
      state = {
        ...state,
        source: {
          ...source,
          githubAppConfigId: appId,
          sourceCommit: null,
          setupPullRequestNumber: 8,
        },
      };
      return HttpResponse.json(state);
    }),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: {
          folder: "mcp",
          state: "pull_open",
          pull: {
            number: 8,
            url: "https://github.com/example/policies/pull/8",
          },
        },
        branchRules: {
          state: "missing",
          settingsUrl: "https://github.com/example/policies/settings/rules",
          ruleset: { name: "Check OpenAPPA Guardrails" },
        },
      }),
    ),
    http.patch(url, async ({ request }) => {
      actions.push(await request.json());
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
  fireEvent.change(screen.getByLabelText("Organization"), {
    target: { value: "example" },
  });
  fireEvent.click(screen.getByText("Use an existing repository"));
  fireEvent.click(await screen.findByText("Use an App I already have"));
  // Self-service, after the App, with what the check needs spelled out.
  const choice = await screen.findByRole("checkbox", {
    name: "MCP Guardrails Self-Service",
  });
  expect(choice).toBeChecked();
  expect(
    screen.getByText(/created before self-service may lack the Checks/),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(await screen.findByRole("combobox", { name: "Repository" }));
  fireEvent.click(screen.getByRole("option", { name: /example\/policies/ }));
  await waitFor(() =>
    expect(
      screen.getByRole("button", { name: "Connect repository" }),
    ).toBeEnabled(),
  );
  fireEvent.click(screen.getByRole("button", { name: "Connect repository" }));
  // No separate pull request dialog: the checklist names the setup pull
  // request, the ruleset to import, and the include the pull request carries.
  const dialog = await screen.findByRole("dialog");
  const setup = await within(dialog).findByRole("link", {
    name: "Pull request #8",
  });
  expect(setup).toHaveAttribute(
    "href",
    "https://github.com/example/policies/pull/8",
  );
  expect(setup.parentElement).toHaveTextContent(
    "Repository connected. Pull request #8 carries the current policy. Merge pull request → Confirm merge, and the next sync finishes setup.",
  );
  expect(
    await within(dialog).findByRole("button", { name: "Download ruleset" }),
  ).toBeVisible();
  // The setup pull request carries the include: waiting for its merge.
  expect(
    within(dialog)
      .getByText(/carries the initial policy with/)
      .closest("li"),
  ).toHaveTextContent(
    "PR #8 carries the initial policy with mcp/*.toml to appa.toml: waiting for merge.",
  );
  // Nothing else opened: the pull request on its way is the include.
  expect(actions).toEqual([]);
  expect(screen.queryByText("Finish Git sync")).not.toBeInTheDocument();
  // Without the Checks permission the import waits: a rule requiring a
  // check nobody posts would hold every pull request, so no file to import.
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: {
          folder: "mcp",
          state: "pull_open",
          pull: {
            number: 8,
            url: "https://github.com/example/policies/pull/8",
          },
        },
        branchRules: {
          state: "needs_permission",
          detail:
            "The GitHub App needs the Checks permission (read and write).",
          settingsUrl: "https://github.com/example/policies/settings/rules",
          ruleset: { name: "Check OpenAPPA Guardrails" },
        },
      }),
    ),
  );
  fireEvent.click(
    within(dialog).getByRole("button", {
      name: "Check again",
    }),
  );
  expect(
    await within(dialog).findByText(/Grant it with Finish setup/),
  ).toHaveTextContent(
    "The GitHub App needs the Checks permission (read and write). Grant it with Finish setup on the Git sync card, then import the ruleset.",
  );
  expect(
    within(dialog).queryByRole("button", { name: "Download ruleset" }),
  ).toBeNull();
  expect(
    within(dialog).queryByRole("button", { name: "Open rulesets" }),
  ).toBeNull();
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() =>
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument(),
  );
});

test("creates a private GitLab project in a group with the saved token", async () => {
  const tokenId = "33333333-3333-4333-8333-333333333333";
  let created: unknown = null;
  state = { ...state, hasPolicy: false, source: null };
  serveApps([]);
  server.use(
    http.get("http://localhost:9000/api/git-credentials", () =>
      HttpResponse.json([
        {
          id: tokenId,
          name: "Policy token",
          provider: "gitlab",
          kind: "gitlab_token",
          webUrl: "https://gitlab.example.com",
          createdAt: "2026-10-01T00:00:00Z",
        },
      ]),
    ),
    http.get(
      `http://localhost:9000/api/git-credentials/${tokenId}/namespaces`,
      () => HttpResponse.json(["", "platform", "platform/agents"]),
    ),
    http.post(`${url}/repository`, async ({ request }) => {
      created = await request.json();
      state = {
        ...state,
        provider: "gitlab",
        githubWebUrl: "https://gitlab.example.com",
        source: {
          ...source,
          repo: "platform/openappa-policy",
          gitlabTokenId: tokenId,
          sourceCommit: null,
          lastSyncedAt: null,
        },
      };
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitLab/ }));
  expect(
    await screen.findByRole("radio", { name: /Policy token/ }),
  ).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  // The first group the token reaches is picked; the project gets a default name.
  await waitFor(() =>
    expect(screen.getByLabelText("Group")).toHaveTextContent("platform"),
  );
  expect(screen.getByLabelText("Project name")).toHaveValue("openappa-policy");
  fireEvent.click(screen.getByRole("button", { name: "Create project" }));

  await waitFor(() =>
    expect(created).toEqual({
      owner: "platform",
      name: "openappa-policy",
      gitlabTokenId: tokenId,
      interval: "15m",
      selfService: false,
      existing: false,
    }),
  );
  expect(await screen.findByText("Git sync")).toBeVisible();
});

test("moving a GitHub sync to a new GitLab project starts GitLab fresh and replaces the running sync", async () => {
  const tokenId = "33333333-3333-4333-8333-333333333333";
  let created: unknown = null;
  state = { ...state, source: { ...source, githubAppConfigId: appId } };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: true }),
    ),
    http.get("http://localhost:9000/api/git-credentials", () =>
      HttpResponse.json([
        {
          id: tokenId,
          name: "Policy token",
          provider: "gitlab",
          kind: "gitlab_token",
          webUrl: "https://gitlab.example.com",
          createdAt: "2026-10-01T00:00:00Z",
        },
      ]),
    ),
    http.get(
      `http://localhost:9000/api/git-credentials/${tokenId}/namespaces`,
      () => HttpResponse.json(["", "platform"]),
    ),
    http.post(`${url}/repository`, async ({ request }) => {
      created = await request.json();
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  expect(await screen.findByText("Edit Git sync")).toBeVisible();
  // Back to the host step, then over to GitLab.
  while (!screen.queryByRole("button", { name: /^GitLab/ }))
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /^GitLab/ }));
  expect(
    await screen.findByRole("radio", { name: /Policy token/ }),
  ).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  // The GitHub repository means nothing on GitLab: a new project is offered instead.
  await waitFor(() =>
    expect(screen.getByLabelText("Group")).toHaveTextContent("platform"),
  );
  expect(
    within(screen.getByRole("dialog")).queryByText("example/policies"),
  ).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(created).toMatchObject({
      owner: "platform",
      name: "openappa-policy",
      gitlabTokenId: tokenId,
      existing: false,
      replace: true,
    }),
  );
});

test("moving a GitHub sync to an existing GitLab project connects that project", async () => {
  const tokenId = "33333333-3333-4333-8333-333333333333";
  let created: unknown = null;
  state = { ...state, source: { ...source, githubAppConfigId: appId } };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({
    [appId]: ["example/policies"],
    [tokenId]: ["platform/policies"],
  });
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "policy", validations: true }),
    ),
    http.get("http://localhost:9000/api/git-credentials", () =>
      HttpResponse.json([
        {
          id: tokenId,
          name: "Policy token",
          provider: "gitlab",
          kind: "gitlab_token",
          webUrl: "https://gitlab.example.com",
          createdAt: "2026-10-01T00:00:00Z",
        },
      ]),
    ),
    http.get(
      `http://localhost:9000/api/git-credentials/${tokenId}/namespaces`,
      () => HttpResponse.json(["", "platform"]),
    ),
    http.post(`${url}/repository`, async ({ request }) => {
      created = await request.json();
      return HttpResponse.json(state);
    }),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  while (!screen.queryByRole("button", { name: /^GitLab/ }))
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
  fireEvent.click(screen.getByRole("button", { name: /^GitLab/ }));
  expect(
    await screen.findByRole("radio", { name: /Policy token/ }),
  ).toBeChecked();
  fireEvent.click(screen.getByRole("button", { name: "Continue" }));
  fireEvent.click(
    await screen.findByRole("radio", { name: "Existing project" }),
  );
  fireEvent.click(await screen.findByRole("combobox", { name: "Project" }));
  fireEvent.click(screen.getByRole("option", { name: /platform\/policies/ }));
  expect(
    await screen.findByText("Found appa.toml", {}, { timeout: 3000 }),
  ).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(created).toMatchObject({
      owner: "platform",
      name: "policies",
      gitlabTokenId: tokenId,
      existing: true,
      replace: true,
    }),
  );
});

test("a link with ?setup=github-sync opens setup once and drops the parameter", async () => {
  navigation.search = new URLSearchParams("setup=github-sync");
  state = { ...state, source: null };
  serveApps([]);
  show();
  expect(
    await screen.findByRole("heading", { name: "Set up Git sync" }),
  ).toBeVisible();
  expect(navigation.replace).toHaveBeenCalledWith("/settings/guardrails", {
    scroll: false,
  });
});

test.each([
  ["sync already has a repository", () => {}],
  [
    "the user cannot manage sync",
    () => {
      state = { ...state, source: null };
      vi.mocked(useHasPermissions).mockImplementation(
        (permissions) =>
          ({
            data:
              permissions.organizationSettings?.every(
                (action) => action === "read",
              ) ?? false,
          }) as ReturnType<typeof useHasPermissions>,
      );
    },
  ],
])(
  "?setup=github-sync is dropped without opening setup when %s",
  async (_name, arrange) => {
    navigation.search = new URLSearchParams("setup=github-sync");
    arrange();
    show();
    await waitFor(() =>
      expect(navigation.replace).toHaveBeenCalledWith("/settings/guardrails", {
        scroll: false,
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

test("creating a GitHub App says what to click on GitHub's install page as a path", async () => {
  state = { ...state, hasPolicy: false, source: null };
  serveApps([
    [appId, "Policy App"],
    [otherId, "Other App"],
  ]);
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));
  fireEvent.change(screen.getByLabelText("Organization"), {
    target: { value: "example" },
  });
  fireEvent.click(screen.getByText("Use an existing repository"));
  fireEvent.click(await screen.findByText("Create a new GitHub App"));
  const install = (
    await screen.findByText("Install it on the policy repository")
  ).closest("li");
  expect(install).toHaveTextContent(
    "Only select repositories → Select repositories → your policy repository → Install",
  );
});

test("a permission taken away on GitHub shows with the next Sync now, named as GitHub reports it on the card, in the App step and on the Finish step", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: appId },
    // What the last sync ran into says only that a check was refused.
    check: {
      name: "Check OpenAPPA Guardrails",
      state: "refused",
      detail: "The policy check was refused (HTTP 403)",
    },
  };
  serveApps([[appId, "Policy App"]]);
  serveRepositories({ [appId]: ["example/policies"] });
  let pullRequests = true;
  let reads = 0;
  server.use(
    http.get(`${githubApp}/repository`, () =>
      HttpResponse.json({ status: "current", validations: true }),
    ),
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Check OpenAPPA Guardrails",
        include: { folder: "mcp", state: "included" },
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    http.get(`${url}/app-permissions`, async () => {
      reads += 1;
      // GitHub's answer on the permissions comes after the sync's.
      await delay(40);
      return HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: pullRequests },
          { name: "checks", granted: true },
          { name: "workflows", granted: true },
        ],
      });
    }),
    http.patch(url, () => HttpResponse.json(state)),
  );
  show();
  await screen.findByRole("heading", {
    name: "MCP Guardrails Self-Service is Enabled",
  });
  // GitHub grants everything: no permission is asked for on a guess.
  await waitFor(() => expect(reads).toBe(1));
  expect(screen.queryByText("Finish the Git sync setup")).toBeNull();

  // Pull requests is taken away on GitHub; the sync fails for it and reads
  // the permissions again.
  pullRequests = false;
  state = {
    ...state,
    source: state.source && {
      ...state.source,
      lastSyncError:
        "The GitHub App cannot act on example/policies with Pull requests (read).",
    },
    // The files check is refused for the same reason.
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "unavailable",
      paths: [],
      detail:
        "GitHub returned HTTP 403 for README.md. Check repository access.",
      checkedAt: "2026-09-15T12:00:00Z",
    },
  };
  // The Finish setup notice is the one notice: the sync's error is not
  // shown beside it, nor for a moment before it while the permissions are
  // still being read.
  let flashed = false;
  const watcher = new MutationObserver(() => {
    const text = document.body.textContent ?? "";
    if (
      text.includes("Could not sync policy") ||
      text.includes("Repository files could not be checked") ||
      text.includes("HTTP 403")
    )
      flashed = true;
  });
  watcher.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
  expect(
    await screen.findByText("Grant the App's Pull requests permission."),
  ).toBeVisible();
  expect(flashed).toBe(false);
  expect(screen.queryByText("Could not sync policy")).toBeNull();

  // The App step asks for the permission that is missing, and holds Continue.
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  let dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  expect(dialog).toHaveTextContent(
    "The GitHub App needs one more permission: Pull requests opens a pull request for each policy change.",
  );
  expect(
    await within(dialog).findByText(/^Missing: Pull requests · checked /),
  ).toBeVisible();
  expect(dialog).toHaveTextContent(
    "Repository permissions → Pull requests → Read and write → Save changes",
  );
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeDisabled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));

  // The Finish step, opened from Edit, says the same.
  fireEvent.click(screen.getByRole("button", { name: "Edit" }));
  dialog = await screen.findByRole("dialog");
  fireEvent.click(
    within(
      within(dialog).getByRole("list", { name: "Setup progress" }),
    ).getByRole("button", { name: /Finish/ }),
  );
  const row = (
    await within(dialog).findByText(
      /The Policy App App needs the Pull requests permission\./,
    )
  ).closest("li") as HTMLElement;
  expect(row).toHaveTextContent(
    "Repository permissions → Pull requests → Read and write → Save changes",
  );
  expect(dialog).toHaveTextContent(
    "The Check OpenAPPA Guardrails check is not posted: it waits for the App's permissions.",
  );
  expect(dialog).not.toHaveTextContent("needs the Checks permission");
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  // Through the card and both wizards, no notice or row printed GitHub's
  // refusal of the App: the Finish setup notice said what the App lacks.
  watcher.disconnect();
  expect(flashed).toBe(false);

  // Granted again: the notice goes, and the failed sync it stood for does
  // not show in its place.
  vi.useFakeTimers({ shouldAdvanceTime: true });
  try {
    pullRequests = true;
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() =>
      expect(screen.queryByText("Finish the Git sync setup")).toBeNull(),
    );
    expect(screen.queryByText("Could not sync policy")).toBeNull();
    // GitHub still refuses the App for a moment after the grant: a sync
    // that fails then is held back as well.
    state = {
      ...state,
      source: state.source && {
        ...state.source,
        lastSyncedAt: "2026-09-15T12:05:00Z",
        lastSyncError:
          "GitHub returned HTTP 403. Check repository access and the source path.",
      },
    };
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText("Sync failed")).toBeVisible();
    expect(screen.queryByText("Could not sync policy")).toBeNull();
    // Once the grant has settled, a sync that fails is a failure of its
    // own. GitHub refusing an App that holds every permission has nothing
    // on the page to explain it: it shows in plain words, never GitHub's.
    await act(async () => {
      vi.advanceTimersByTime(121_000);
    });
    expect(screen.queryByText("Could not sync policy")).toBeNull();
    state = {
      ...state,
      source: state.source && {
        ...state.source,
        lastSyncedAt: "2026-09-15T12:08:00Z",
        lastSyncError:
          "GitHub returned HTTP 403. Check repository access and the source path.",
      },
    };
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled(),
    );
    const readsBefore = reads;
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    await waitFor(() => expect(reads).toBeGreaterThan(readsBefore));
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled(),
    );
    expect(await screen.findByText(PLAIN_REFUSAL)).toBeVisible();
    expect(screen.getByText("Could not sync policy")).toBeVisible();
    expect(document.body).not.toHaveTextContent("HTTP 403");
    state = {
      ...state,
      source: state.source && {
        ...state.source,
        lastSyncedAt: "2026-09-15T12:10:00Z",
        lastSyncError: "The policy file is not valid TOML.",
      },
    };
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Sync now" })).toBeEnabled(),
    );
    fireEvent.click(screen.getByRole("button", { name: "Sync now" }));
    expect(await screen.findByText("Could not sync policy")).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

const PLAIN_REFUSAL =
  "GitHub refused the App. Check that it is installed on the repository, then sync again.";

test("a failed sync that no permission explains shows beside the Finish setup notice, and a refusal with every permission held shows in plain words", async () => {
  // Workflows is missing, which the Finish setup notice says. The sync
  // failed for something else: an invalid policy file.
  state = {
    ...state,
    source: {
      ...source,
      githubAppConfigId: "app-1",
      lastSyncError: "The policy file is not valid TOML.",
    },
  };
  let workflows = false;
  let readable = true;
  server.use(
    http.get(`${url}/app-permissions`, () =>
      readable
        ? HttpResponse.json({
            name: "Policy App",
            url: "https://github.com/apps/policy-app",
            settingsUrl:
              "https://github.com/settings/apps/policy-app/permissions",
            installationUrl: "https://github.com/settings/installations/7",
            repositoryAccess: true,
            permissions: [
              { name: "contents", granted: true },
              { name: "pull_requests", granted: true },
              { name: "checks", granted: true },
              { name: "workflows", granted: workflows },
            ],
          })
        : HttpResponse.json(
            { error: { message: "GitHub did not answer" } },
            { status: 502 },
          ),
    ),
  );
  show();
  expect(
    await screen.findByText("Grant the App's Workflows permission."),
  ).toBeVisible();
  expect(await screen.findByText("Could not sync policy")).toBeVisible();
  expect(screen.getByText("The policy file is not valid TOML.")).toBeVisible();
  cleanup();

  // Every permission held, and GitHub refuses the App all the same (a
  // limit, an access rule): nothing else on the page says why.
  workflows = true;
  state = {
    ...state,
    source: state.source && {
      ...state.source,
      lastSyncError:
        "GitHub returned HTTP 403. Check repository access and the source path.",
    },
  };
  show();
  expect(await screen.findByText(PLAIN_REFUSAL)).toBeVisible();
  expect(screen.getByText("Could not sync policy")).toBeVisible();
  expect(document.body).not.toHaveTextContent("HTTP 403");
  expect(screen.queryByText("Finish the Git sync setup")).toBeNull();
  cleanup();

  // The permissions cannot be read at all: the refusal still shows.
  readable = false;
  show();
  expect(await screen.findByText(PLAIN_REFUSAL)).toBeVisible();
  cleanup();

  // The policy synced, but GitHub refused the update of the files beside
  // it, with every permission held: that warning shows too, in plain words.
  readable = true;
  state = {
    ...state,
    source: state.source && { ...state.source, lastSyncError: null },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "unavailable",
      paths: [],
      detail:
        "GitHub returned HTTP 403 for README.md. Check repository access.",
      checkedAt: "2026-09-15T12:00:00Z",
    },
  };
  show();
  expect(
    await screen.findByText("Repository files could not be checked"),
  ).toBeVisible();
  expect(screen.getByText(PLAIN_REFUSAL)).toBeVisible();
  expect(screen.queryByText("Could not sync policy")).toBeNull();
  expect(document.body).not.toHaveTextContent("HTTP 403");
});

test("an App without access to the policy repository is asked for that access, not for every permission", async () => {
  state = {
    ...state,
    source: {
      ...source,
      githubAppConfigId: "app-1",
      lastSyncError:
        "The GitHub App has no access to example/policies. Add the repository to the App's installation on GitHub. If example/policies was deleted or renamed, pick another with Edit source.",
    },
  };
  server.use(
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        // GitHub refuses every permission when the repository is not
        // included in the installation.
        repositoryAccess: false,
        permissions: ["contents", "pull_requests", "checks", "workflows"].map(
          (name) => ({ name, granted: false }),
        ),
      }),
    ),
  );
  show();
  expect(
    await screen.findByText("Give the App access to example/policies."),
  ).toBeVisible();
  // The notice says it; no failure card repeats it, and no permission is
  // named.
  expect(screen.queryByText("Could not sync policy")).toBeNull();
  expect(document.body).not.toHaveTextContent(/Contents|Workflows/);
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  expect(dialog).toHaveTextContent(
    "The GitHub App has no access to example/policies",
  );
  expect(dialog).toHaveTextContent(
    "Give the Policy App App access to the policy repository",
  );
  expect(
    within(dialog).getByText("Select repositories").parentElement,
  ).toHaveTextContent("Select repositories → example/policies → Save");
  expect(
    within(dialog).getByRole("button", { name: "Configure" }),
  ).toBeVisible();
  expect(
    within(dialog).queryByRole("button", { name: "Update App" }),
  ).toBeNull();
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeDisabled();
});

test("the App step keeps saying what it opened for once GitHub grants the repository, while a pull request still waits", async () => {
  let access = false;
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
    templateFiles: {
      templateCommit: "2302fc9b4a9921ea73910047fd1e98535c321112",
      state: "pull_open",
      paths: ["README.md"],
      pull: { number: 4, url: "https://github.com/example/policies/pull/4" },
      checkedAt: "2026-11-13T09:00:00Z",
    },
  };
  server.use(
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: access,
        permissions: ["contents", "pull_requests", "checks", "workflows"].map(
          (name) => ({ name, granted: access }),
        ),
      }),
    ),
  );
  show();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Finish the GitHub App setup",
  });
  await within(dialog).findByText("Select repositories");
  access = true;
  fireEvent.click(within(dialog).getByRole("button", { name: "Check again" }));
  expect(
    await within(dialog).findByText(/has the required permissions/),
  ).toBeVisible();
  expect(dialog).toHaveTextContent(
    "The GitHub App has no access to example/policies",
  );
  expect(dialog).not.toHaveTextContent("needs more permissions");
  expect(
    within(dialog).getByRole("button", { name: "Continue" }),
  ).toBeEnabled();
});

test("asks for the GitHub and the organization, each error in place of its hint", async () => {
  state = { ...state, hasPolicy: false, source: null };
  server.use(
    http.get("http://localhost:9000/api/credentials", () =>
      HttpResponse.json([]),
    ),
  );
  show();
  fireEvent.click(
    await screen.findByRole("button", { name: "Set up Git sync" }),
  );
  fireEvent.click(screen.getByRole("button", { name: /^GitHub/ }));

  const url = screen.getByLabelText("GitHub URL");
  const organization = screen.getByLabelText("Organization");
  expect(url).toHaveValue("https://github.com");
  expect(url).toHaveAccessibleDescription(
    "Using GitHub Enterprise Server? Put its address here.",
  );
  expect(organization).toHaveAccessibleDescription(
    "The GitHub organization for the policy repository.",
  );

  fireEvent.change(url, { target: { value: "not a url" } });
  fireEvent.change(organization, { target: { value: "-bad-" } });
  expect(url).toHaveAccessibleDescription(
    "Enter a web address, like https://github.com.",
  );
  expect(organization).toHaveAccessibleDescription(
    "Enter the organization's name on GitHub.",
  );
  expect(
    screen.getByRole("button", { name: /Use an existing repository/ }),
  ).toBeDisabled();
});

test("asks before discarding a GitHub source draft", async () => {
  state = { ...state, hasPolicy: false, source: null };
  server.use(
    http.get("http://localhost:9000/api/credentials", () =>
      HttpResponse.json([]),
    ),
  );
  const close = vi.fn();
  show(<OpenAppaSourceForm source={null} onOpenChange={close} />);
  fireEvent.change(screen.getByLabelText("Repository"), {
    target: { value: "example/policies" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(await screen.findByText("Discard unsaved changes?")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Keep editing" }));
  expect(screen.getByLabelText("Repository")).toHaveValue("example/policies");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.click(await screen.findByRole("button", { name: "Discard" }));
  expect(close).toHaveBeenCalledWith(false);
});

test("keeps the validation folder and the saved schedule, and stays open on server rejection", async () => {
  server.use(
    http.get("http://localhost:9000/api/credentials", () =>
      HttpResponse.json([]),
    ),
  );
  let saved: Record<string, unknown> | undefined;
  let reject = true;
  server.use(
    http.put(url, async ({ request }) => {
      saved = (await request.json()) as Record<string, unknown>;
      if (reject)
        return HttpResponse.json(
          { error: { message: "appa.toml not found", type: "api_error" } },
          { status: 404 },
        );
      return HttpResponse.json(state);
    }),
  );
  const close = vi.fn();
  show(
    <OpenAppaSourceForm
      source={{ ...source, interval: "1d" }}
      onOpenChange={close}
    />,
  );
  expect(
    screen.queryByLabelText("Validation directory (optional)"),
  ).not.toBeInTheDocument();
  expect(screen.getByLabelText("Sync schedule")).toHaveTextContent(
    "Once a day",
  );
  fireEvent.click(screen.getByRole("button", { name: "Save source and sync" }));
  expect(await screen.findByText("appa.toml not found")).toBeVisible();
  expect(close).not.toHaveBeenCalled();
  expect(saved).not.toHaveProperty("validationDirectory");
  expect(saved?.interval).toBe("1d");
  reject = false;
  fireEvent.click(screen.getByRole("button", { name: "Save source and sync" }));
  await waitFor(() => expect(close).toHaveBeenCalledWith(false));
});

test("keeps the merge notice after reload, and Done in the wizard syncs at once so the notice goes once the merge is pulled", async () => {
  state = {
    ...state,
    source: { ...source, setupPullRequestNumber: 7, sourceCommit: null },
  };
  // The pull requests step syncs as it opens: still waiting for the merge.
  server.use(http.patch(url, () => HttpResponse.json(state)));
  show();
  expect(await screen.findByText("Merge PR #7.")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  const pulls = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  expect(
    within(pulls).getByRole("link", { name: "Initial policy #7" }),
  ).toHaveAttribute("href", "https://github.com/example/policies/pull/7");
  fireEvent.click(within(pulls).getByRole("button", { name: "Continue" }));
  const dialog = await screen.findByRole("dialog", { name: "Finish setup" });
  // Merged on GitHub meanwhile: Done syncs at once, the card shows the sync
  // running, and the notice goes once it lands.
  let finish!: () => void;
  const landed = new Promise<void>((resolve) => {
    finish = resolve;
  });
  server.use(
    http.patch(url, async () => {
      await landed;
      state = { ...state, source };
      return HttpResponse.json(state);
    }),
  );
  fireEvent.click(within(dialog).getByRole("button", { name: "Done" }));
  expect(
    await screen.findByRole("button", { name: "Syncing…" }),
  ).toBeDisabled();
  finish();
  await waitFor(() =>
    expect(screen.queryByText("Merge PR #7.")).not.toBeInTheDocument(),
  );
  expect(screen.getByText("Connected")).toBeVisible();
});

test("links the pull request that includes the servers' folder while it waits, and offers to finish the setup when a part is missing", async () => {
  state = {
    ...state,
    source: { ...source, githubAppConfigId: "app-1" },
  };
  let include: Record<string, unknown> = {
    folder: "mcp",
    state: "pull_open",
    pull: { number: 12, url: "https://github.com/example/policies/pull/12" },
  };
  server.use(
    http.get(`${url}/protection`, () =>
      HttpResponse.json({
        checkName: "Guardrails Policy Admission",
        include,
        branchRules: {
          state: "active",
          url: "https://github.com/example/policies/rules/5",
        },
      }),
    ),
    http.get(`${url}/app-permissions`, () =>
      HttpResponse.json({
        name: "Policy App",
        url: "https://github.com/apps/policy-app",
        settingsUrl: "https://github.com/settings/apps/policy-app/permissions",
        installationUrl: "https://github.com/settings/installations/7",
        repositoryAccess: true,
        permissions: [
          { name: "contents", granted: true },
          { name: "pull_requests", granted: true },
          { name: "checks", granted: true },
        ],
      }),
    ),
  );
  show();
  const link = await screen.findByRole("link", { name: "Pull request #12" });
  expect(link).toHaveAttribute(
    "href",
    "https://github.com/example/policies/pull/12",
  );
  expect(link.closest("p")).toHaveTextContent(
    "Pull request #12 adds mcp/*.toml to appa.toml. Merge pull request → Confirm merge, then Sync now.",
  );
  expect(screen.getByText("Merge PR #12.")).toBeVisible();

  cleanup();
  include = { folder: "mcp", state: "missing" };
  const actions: unknown[] = [];
  server.use(
    http.patch(url, async ({ request }) => {
      const body = (await request.json()) as { action?: string };
      actions.push(body);
      if (body.action === "include_servers")
        include = {
          folder: "mcp",
          state: "pull_open",
          pull: {
            number: 12,
            url: "https://github.com/example/policies/pull/12",
          },
        };
      return HttpResponse.json(state);
    }),
  );
  show();
  expect(
    await screen.findByText("Finish the self-service protection."),
  ).toBeVisible();
  expect(
    screen.getByRole("heading", {
      name: "MCP Guardrails Self-Service is ready to be Enabled",
    }),
  ).toBeVisible();
  // The wizard opens the missing include's pull request itself and lists it
  // with the pull requests to merge: no button asks for it.
  fireEvent.click(screen.getByRole("button", { name: "Finish setup" }));
  const dialog = await screen.findByRole("dialog", {
    name: "Merge the pull request",
  });
  expect(
    await within(dialog).findByRole("link", {
      name: "Servers' folder include #12",
    }),
  ).toHaveAttribute("href", "https://github.com/example/policies/pull/12");
  expect(actions).toContainEqual({ action: "include_servers" });
  expect(
    within(dialog).queryByRole("button", { name: "Open the pull request" }),
  ).toBeNull();
  // Finish says it waits for that merge, with no button either.
  fireEvent.click(within(dialog).getByRole("button", { name: "Continue" }));
  const finish = await screen.findByRole("dialog", { name: "Finish setup" });
  expect(
    (await within(finish).findByRole("link", { name: "PR #12" })).closest("li"),
  ).toHaveTextContent("waiting for merge");
  expect(
    within(finish).queryByRole("button", { name: "Open the pull request" }),
  ).toBeNull();
});
