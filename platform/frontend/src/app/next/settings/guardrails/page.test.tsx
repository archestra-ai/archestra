import { archestraApiClient, type archestraApiTypes } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { HttpResponse, http } from "msw";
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
import appConfig from "@/lib/config/config";
import { useFeature } from "@/lib/config/config.query";
import {
  GUARDRAILS_MODE_TOAST,
  type GuardrailsMode,
  type PersonApproval,
} from "@/lib/guardrails-deployment.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { usePathname, useRouter } from "@/lib/navigation";
import NextGuardrailsSettingsPage from "./page";

vi.mock("@/lib/config/config.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/hooks/use-app-name");
vi.mock("@/lib/navigation");
vi.mock("sonner");
// Git sync has its own tests; this page's are the settings the save bar saves.
vi.mock("./_parts/git-sync-section", () => ({ GitSyncSection: () => null }));
const keys = vi.hoisted(() => ({
  list: [] as { id: string; name: string; provider: string }[],
}));
vi.mock("@/lib/llm-provider-api-keys.query", () => ({
  useAvailableLlmProviderApiKeys: () => ({ data: keys.list }),
}));
vi.mock("@/lib/organization.query", () => ({
  useOrganization: () => ({ data: undefined }),
}));
vi.mock("@/lib/llm-models.query", () => ({
  useLlmModels: () => ({
    data: [],
    isPending: false,
    isPlaceholderData: false,
  }),
}));

const api = "http://localhost:9000/api";
const server = setupServer();
type Update = archestraApiTypes.UpdateGuardrailsDeploymentData["body"];
let mode: GuardrailsMode;
let personApproval: PersonApproval;
let enforcedMarks: string[];
let environmentOverrides: archestraApiTypes.GetGuardrailsDeploymentResponses[200]["environmentOverrides"];
let featureEnabled: boolean;
let clientAction: "bypass" | "block";
let revision: number;
let updates: Update[];
let warnings: string[];
function deployment() {
  return {
    mode,
    personApproval,
    enforcedMarks,
    enabled: mode !== "off",
    featureEnabled,
    active: mode !== "off",
    unsupportedClientAction: clientAction,
    humanApprovalMode: "block",
    unapprovableBlockMode: "refuse",
    environmentOverrides,
    annotatorModelId: null,
    annotatorLlmApiKeyId: null,
    reviewSummaryModelId: null,
    reviewSummaryLlmApiKeyId: null,
  };
}
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  vi.mocked(useFeature).mockImplementation(
    (feature) => feature === "openappaEnabled",
  );
  vi.mocked(usePathname).mockReturnValue("/next/settings/guardrails");
  vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
  Element.prototype.scrollIntoView = vi.fn();
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useAppName).mockReturnValue("Archestra");
  keys.list = [];
  mode = "enforce";
  personApproval = "ask";
  enforcedMarks = [];
  environmentOverrides = [];
  featureEnabled = true;
  clientAction = "bypass";
  revision = 1;
  updates = [];
  warnings = [];
  server.use(
    http.get(`${api}/guardrails-deployment`, () =>
      HttpResponse.json(deployment()),
    ),
    http.put(`${api}/guardrails-deployment`, async ({ request }) => {
      const update = (await request.json()) as Update;
      updates.push(update);
      mode = update.mode ?? mode;
      personApproval = update.personApproval ?? personApproval;
      enforcedMarks = update.enforcedMarks ?? enforcedMarks;
      clientAction = update.unsupportedClientAction ?? clientAction;
      return HttpResponse.json({ ...deployment(), warnings });
    }),
    http.get(`${api}/guardrails-policy`, () =>
      HttpResponse.json({
        organizationId: "org",
        revision,
        content: "",
        contentHash: "hash",
        updatedBy: null,
        updatedAt: null,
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
function show() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <NextGuardrailsSettingsPage />
      </QueryClientProvider>,
    ),
  };
}
/** Every permission but changing organization settings. */
function readOnly() {
  vi.mocked(useHasPermissions).mockImplementation(
    (permissions) =>
      ({
        data: !permissions.organizationSettings?.includes("update"),
      }) as ReturnType<typeof useHasPermissions>,
  );
}
async function pick(group: string, option: string) {
  const radio = await screen.findByRole("radio", { name: new RegExp(option) });
  await waitFor(() => expect(radio).toBeEnabled());
  expect(screen.getByRole("radiogroup", { name: group }).contains(radio)).toBe(
    true,
  );
  fireEvent.click(radio);
  return radio;
}
const save = () =>
  fireEvent.click(screen.getByRole("button", { name: "Save" }));

test("nothing is sent until Save; then the changes go in one request", async () => {
  vi.mocked(toast.success).mockClear();
  const { client } = show();
  await pick("Guardrails mode", "^Observe");
  await pick("Approvals", "^Always automatic");
  await pick("Requests from other clients", "^Blocked");
  expect(screen.getByText("3 unsaved changes")).toBeVisible();
  expect(client.isMutating()).toBe(0);
  save();
  await waitFor(() =>
    expect(updates).toEqual([
      {
        mode: "observe",
        personApproval: "auto_everywhere",
        unsupportedClientAction: "block",
      },
    ]),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Save" })).toBeNull(),
  );
  expect(vi.mocked(toast.success).mock.calls).toEqual([
    [GUARDRAILS_MODE_TOAST.observe],
  ]);
  expect(screen.getByRole("radio", { name: /^Observe/ })).toBeChecked();
});

test("a change between modes says open sessions keep theirs", async () => {
  show();
  await pick("Guardrails mode", "^Observe");
  expect(
    screen.getByText(/Sessions already open, and forks of them/),
  ).toBeVisible();
});

test("Discard puts back the saved settings", async () => {
  show();
  await pick("Requests from other clients", "^Blocked");
  fireEvent.click(screen.getByRole("button", { name: "Discard" }));
  expect(screen.getByRole("radio", { name: /^Allowed/ })).toBeChecked();
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
  expect(updates).toEqual([]);
});

test("a save's warnings show as toasts", async () => {
  warnings = ["first warning", "second warning"];
  vi.mocked(toast.warning).mockClear();
  show();
  await pick("Approvals", "^Always automatic");
  save();
  await waitFor(() =>
    expect(vi.mocked(toast.warning).mock.calls).toEqual([
      ["first warning"],
      ["second warning"],
    ]),
  );
});

test("the mode cannot be chosen before a policy exists", async () => {
  mode = "off";
  revision = 0;
  show();
  expect(
    await screen.findByRole("link", { name: "Create your policy" }),
  ).toHaveAttribute("href", "/openappa");
  for (const radio of screen
    .getByRole("radiogroup", { name: "Guardrails mode" })
    .querySelectorAll("button"))
    expect(radio).toBeDisabled();
});

test("members who cannot manage it see every setting disabled, and why", async () => {
  readOnly();
  const { client } = show();
  expect(
    await screen.findByText("Your role can't change organization settings."),
  ).toBeVisible();
  await waitFor(() => expect(client.isFetching()).toBe(0));
  for (const name of ["^Observe", "^Always automatic", "^Blocked"])
    expect(
      screen.getByRole("radio", { name: new RegExp(name) }),
    ).toBeDisabled();
  expect(screen.getByRole("button", { name: /Add mark/ })).toBeDisabled();
});

test("without the feature, settings are disabled and say why", async () => {
  featureEnabled = false;
  show();
  expect(
    await screen.findByText(/Guardrails aren't active on this deployment/),
  ).toBeVisible();
  expect(screen.getByRole("radio", { name: /^Blocked/ })).toBeDisabled();
});

test("approvals an environment variable sets cannot be changed", async () => {
  environmentOverrides = [
    { setting: "personApproval", variable: "APPROVAL_VARIABLE" },
  ];
  show();
  expect(await screen.findByText("APPROVAL_VARIABLE")).toBeVisible();
  expect(
    screen.getByRole("radio", { name: /^Always automatic/ }),
  ).toBeDisabled();
});

test("adding and removing marks keeps marks saved elsewhere meanwhile", async () => {
  enforcedMarks = ["pii"];
  show();
  fireEvent.click(await screen.findByRole("button", { name: /Add mark/ }));
  const input = screen.getByRole("textbox", { name: "New enforced mark" });
  fireEvent.change(input, { target: { value: "  secrets " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(input).toHaveValue("");
  expect(screen.getByText("secrets")).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Remove pii" }));
  expect(screen.queryByText("pii")).toBeNull();
  expect(updates).toEqual([]);
  enforcedMarks = ["pii", "payment"];
  save();
  await waitFor(() =>
    expect(updates).toEqual([{ enforcedMarks: ["payment", "secrets"] }]),
  );
});

test.each([
  ["a blank mark", "   ", "Enter a mark."],
  [
    "a mark over 128 characters",
    "m".repeat(129),
    "Use at most 128 characters.",
  ],
  ["a mark with NUL", "p\u0000ii", "A mark can't contain NUL."],
  ["a mark already listed", "pii", "Already in the list."],
])("%s is not added and says why", async (_name, value, error) => {
  enforcedMarks = ["pii"];
  show();
  fireEvent.click(await screen.findByRole("button", { name: /Add mark/ }));
  const input = screen.getByRole("textbox", { name: "New enforced mark" });
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(screen.getByRole("alert")).toHaveTextContent(error);
  expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
});

test("marks past the 64 limit are not sent", async () => {
  vi.mocked(toast.error).mockClear();
  enforcedMarks = Array.from({ length: 64 }, (_, i) => `m${i}`);
  show();
  fireEvent.click(await screen.findByRole("button", { name: /Add mark/ }));
  const input = screen.getByRole("textbox", { name: "New enforced mark" });
  fireEvent.change(input, { target: { value: "extra" } });
  fireEvent.keyDown(input, { key: "Enter" });
  save();
  await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
  expect(updates).toEqual([]);
  expect(screen.getByText("extra")).toBeVisible();
});

test("a rejected save keeps the draft", async () => {
  const rejected = vi.fn(() => new HttpResponse(null, { status: 403 }));
  server.use(http.put(`${api}/guardrails-deployment`, rejected));
  show();
  await pick("Requests from other clients", "^Blocked");
  save();
  await waitFor(() => expect(rejected).toHaveBeenCalledOnce());
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled(),
  );
  expect(screen.getByRole("radio", { name: /^Blocked/ })).toBeChecked();
});

test("links 'more' to the clients page and 'OpenAPPA session headers' to session-headers", async () => {
  show();
  const moreLink = await screen.findByRole("link", { name: /^more/ });
  expect(moreLink).toHaveAttribute(
    "href",
    expect.stringMatching(/\/agents\/guardrails\/clients$/),
  );
  expect(
    screen.getByRole("link", { name: /^OpenAPPA session headers/ }),
  ).toHaveAttribute(
    "href",
    expect.stringContaining("agents/guardrails/clients#session-headers"),
  );
});

test("hidden docs links keep the branded client coverage sentence", async () => {
  vi.spyOn(
    appConfig.enterpriseFeatures,
    "fullWhiteLabeling",
    "get",
  ).mockReturnValue(true);
  vi.mocked(useAppName).mockReturnValue("Workspace");
  const { container } = show();
  await screen.findByRole("radiogroup", {
    name: "Requests from other clients",
  });
  expect(container).toHaveTextContent(
    "Guardrails follow Workspace chat, Claude Code, Codex, and more, plus any client that sends OpenAPPA session headers.",
  );
  expect(screen.queryByRole("link", { name: /more|headers/ })).toBeNull();
});
