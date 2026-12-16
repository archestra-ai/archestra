import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  test,
  vi,
} from "vitest";
import { authClient } from "@/lib/clients/auth/auth-client";
import { makeSession, makeUserPermissions } from "@/mocks/data/auth";
import { FinishSetupHost } from "./finish-setup-dialog";
import { GithubManagedPolicyNotice } from "./github-managed-policy-notice";

vi.mock("@/lib/clients/auth/auth-client");
// Guardrails is on: the environments' pull request notice reads it.
vi.mock("@/lib/config/config.query", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/config/config.query")>()),
  useFeature: (feature: string) => feature === "openappaEnabled",
}));

const server = setupServer();
beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  server.listen({ onUnhandledRequest: "error" });
});
beforeEach(() => {
  vi.mocked(authClient.getSession).mockResolvedValue({
    data: makeSession(),
    error: null,
  } as Awaited<ReturnType<typeof authClient.getSession>>);
  server.use(
    http.get("http://localhost:9000/api/user/permissions", () =>
      HttpResponse.json(makeUserPermissions()),
    ),
  );
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
});
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

test.each([
  [undefined, "blob/policy%2Fupdate/config/openappa.toml"],
  ["traces/required", "tree/policy%2Fupdate/traces/required"],
])(
  "offers sync recovery for %s and removes guidance after success",
  async (validationDirectory, path) => {
    let lastSyncError: string | null = "GitHub returned HTTP 404";
    server.use(
      http.get("http://localhost:9000/api/openappa/github-sync", () =>
        HttpResponse.json({
          enabled: true,
          githubWebUrl: "https://github.com",
          source: {
            repo: "example/policies",
            ref: "policy/update",
            path: "config/openappa.toml",
            lastSyncError,
          },
        }),
      ),
    );
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <GithubManagedPolicyNotice validationDirectory={validationDirectory} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Git sync failed")).toBeVisible();
    expect(
      screen.getByRole("link", { name: "Review sync settings" }),
    ).toHaveAttribute("href", "/settings/guardrails");
    expect(screen.getByRole("link", { name: /repository/ })).toHaveAttribute(
      "href",
      `https://github.com/example/policies/${path}`,
    );
    expect(screen.getByRole("link", { name: /repository/ })).toHaveAttribute(
      "target",
      "_blank",
    );
    lastSyncError = null;
    await client.invalidateQueries();
    await waitFor(() =>
      expect(screen.queryByText("Git sync failed")).not.toBeInTheDocument(),
    );
    expect(
      screen.queryByRole("link", { name: "Review sync settings" }),
    ).not.toBeInTheDocument();
    // A healthy sync is a chip linking to the same source, not a banner.
    expect(
      screen.getByRole("link", { name: /Managed in GitHub/ }),
    ).toHaveAttribute("href", `https://github.com/example/policies/${path}`);
    client.clear();
  },
);

test("a pending setup pull request shows the Finish setup notice, whose wizard links it on the configured GitHub host", async () => {
  let lastSyncError: string | null = null;
  server.use(
    http.get("http://localhost:9000/api/openappa/github-sync", () =>
      HttpResponse.json({
        enabled: true,
        githubWebUrl: "https://github.example.com",
        source: {
          repo: "example/policies",
          ref: "main",
          path: "appa.toml",
          interval: "1h",
          setupPullRequestNumber: 7,
          lastSyncError,
        },
      }),
    ),
    // The wizard's pull requests step syncs as it opens.
    http.patch("http://localhost:9000/api/openappa/github-sync", () =>
      HttpResponse.json({
        enabled: true,
        githubWebUrl: "https://github.example.com",
        source: {
          repo: "example/policies",
          ref: "main",
          path: "appa.toml",
          interval: "1h",
          setupPullRequestNumber: 7,
          lastSyncError,
        },
      }),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GithubManagedPolicyNotice />
      <FinishSetupHost />
    </QueryClientProvider>,
  );
  // The one Finish setup notice, as on the Git sync settings.
  expect(await screen.findByText("Finish the Git sync setup")).toBeVisible();
  expect(screen.getByText("Merge PR #7.")).toBeVisible();
  expect(screen.queryByText("Managed in GitHub")).not.toBeInTheDocument();
  fireEvent.click(await screen.findByRole("button", { name: "Finish setup" }));
  expect(
    within(
      await screen.findByRole("dialog", { name: "Merge the pull request" }),
    ).getByRole("link", { name: "Initial policy #7" }),
  ).toHaveAttribute(
    "href",
    "https://github.example.com/example/policies/pull/7",
  );
  cleanup();
  // A failed sync outranks the setup: the error is what to act on.
  lastSyncError = "GitHub returned HTTP 403";
  await client.invalidateQueries();
  render(
    <QueryClientProvider client={client}>
      <GithubManagedPolicyNotice />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Git sync failed")).toBeVisible();
  expect(
    screen.queryByText("Finish the Git sync setup"),
  ).not.toBeInTheDocument();
  client.clear();
});

test("the environments' pull request shows on the Guardrails pages beside the sync's state, and not in a toolbar's chip", async () => {
  server.use(
    http.get("http://localhost:9000/api/openappa/github-sync", () =>
      HttpResponse.json({
        enabled: true,
        githubWebUrl: "https://github.com",
        source: {
          repo: "example/policies",
          ref: "main",
          path: "appa.toml",
          interval: "1h",
          setupPullRequestNumber: null,
          lastSyncError: null,
        },
        environmentFolders: {
          state: "pull_open",
          changes: [
            "Removes environments/review: the Review environment was deleted in Archestra.",
          ],
          pull: {
            number: 41,
            url: "https://github.com/example/policies/pull/41",
          },
          autoMerge: false,
          checkedAt: "2026-09-15T12:00:00Z",
        },
      }),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GithubManagedPolicyNotice hideHealthy />
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("Environments' guardrails are updating"),
  ).toBeVisible();
  expect(
    screen.getByText(
      "Pull request #41 on the policy repository waits for someone to review and merge it.",
    ),
  ).toBeVisible();
  expect(screen.getByRole("button", { name: "Show progress" })).toBeVisible();
  cleanup();
  render(
    <QueryClientProvider client={client}>
      <GithubManagedPolicyNotice healthyOnly />
    </QueryClientProvider>,
  );
  // The status is read already: a toolbar's chip does not repeat the notice.
  expect(
    screen.queryByText("Environments' guardrails are updating"),
  ).not.toBeInTheDocument();
  client.clear();
});

test("a failed sync that a missing permission does not explain shows beside the Finish setup notice; GitHub refusing the App for that permission shows the notice alone", async () => {
  let lastSyncError = "The policy file is not valid TOML.";
  server.use(
    http.get("http://localhost:9000/api/openappa/github-sync", () =>
      HttpResponse.json({
        enabled: true,
        githubWebUrl: "https://github.com",
        source: {
          repo: "example/policies",
          ref: "main",
          path: "appa.toml",
          interval: "1h",
          githubAppConfigId: "app-1",
          lastSyncError,
        },
      }),
    ),
    http.get(
      "http://localhost:9000/api/openappa/github-sync/app-permissions",
      () =>
        HttpResponse.json({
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
            { name: "workflows", granted: false },
          ],
        }),
    ),
  );
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <GithubManagedPolicyNotice />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Finish the Git sync setup")).toBeVisible();
  expect(screen.getByText("Git sync failed")).toBeVisible();

  // The refusal that the missing permission explains is the notice's to say.
  lastSyncError =
    "The GitHub App cannot act on example/policies with Workflows (read and write).";
  await client.invalidateQueries();
  await waitFor(() =>
    expect(screen.queryByText("Git sync failed")).not.toBeInTheDocument(),
  );
  expect(screen.getByText("Finish the Git sync setup")).toBeVisible();
  client.clear();
  cleanup();

  // On a page that opens before GitHub has said what the App holds, the
  // refusal is not announced first only to give way to the notice.
  let announced = false;
  const watcher = new MutationObserver(() => {
    if (document.body.textContent?.includes("Git sync failed"))
      announced = true;
  });
  watcher.observe(document.body, {
    childList: true,
    subtree: true,
    characterData: true,
  });
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <GithubManagedPolicyNotice />
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Finish the Git sync setup")).toBeVisible();
  watcher.disconnect();
  expect(announced).toBe(false);
});
