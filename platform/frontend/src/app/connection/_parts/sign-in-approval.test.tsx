import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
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
import { useSession } from "@/lib/auth/auth.query";
import { postConnected } from "@/lib/connect-signal";
import { SignInApproval, useSignInRequestProblem } from "./sign-in-approval";

const onApproved = vi.fn();
const assign = vi.fn();
const onDenied = vi.fn();

vi.mock("sonner");
vi.mock("@/lib/connect-signal");
vi.mock("@/lib/auth/auth.query", () => ({ useSession: vi.fn() }));
const origin = "http://localhost:9000";
const server = setupServer();
const decisions: unknown[] = [];
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
afterEach(() => {
  cleanup();
  server.resetHandlers();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  decisions.length = 0;
  vi.mocked(postConnected).mockClear();
  onApproved.mockClear();
  onDenied.mockClear();
  assign.mockClear();
  vi.stubGlobal("location", { ...window.location, assign });
  vi.mocked(useSession).mockReturnValue({
    data: { user: { email: "ada@example.com" } },
  } as ReturnType<typeof useSession>);
  archestraApiClient.setConfig({ baseUrl: origin });
  server.use(
    http.get(`${origin}/api/client-connections/request`, () =>
      HttpResponse.json({
        id: "request",
        clientId: "claude-code",
        platform: "linux",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "work-laptop",
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "batch",
        signIn: true,
        startedElsewhere: false,
        clients: [
          {
            clientId: "claude-code",
            mode: "new",
            previous: null,
            revokedInArchestra: false,
          },
        ],
      }),
    ),
    http.post(
      `${origin}/api/client-connections/request/decision`,
      async ({ request }) => {
        const body = (await request.json()) as { decision: string };
        decisions.push(body);
        return HttpResponse.json({
          status: body.decision === "approve" ? "approved" : "denied",
          clientId: "claude-code",
          platform: "linux",
          redirectTo:
            body.decision === "approve"
              ? "http://127.0.0.1:53682/callback?code=abc&state=xyz"
              : "http://127.0.0.1:53682/callback?error=access_denied&state=xyz",
        });
      },
    ),
  );
});

function show() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({
          defaultOptions: {
            queries: { retry: false },
            mutations: { retry: false },
          },
        })
      }
    >
      <SignInApproval
        requestId="request"
        headline="Bring the agents on your computer into Example Platform"
        onApproved={onApproved}
        onDenied={onDenied}
      />
    </QueryClientProvider>,
  );
}

test("shows the computer that asks, with no code to compare, and hands the approval back to the app", async () => {
  show();
  expect(await screen.findByText("work-laptop")).toBeVisible();
  expect(screen.getByText("work-laptop").closest("p")).toHaveTextContent(
    "Connect work-laptop",
  );
  expect(screen.queryByText("ABCD-1234")).not.toBeInTheDocument();
  expect(screen.queryByRole("checkbox")).not.toBeInTheDocument();
  expect(screen.queryByText(/signs in as/)).not.toBeInTheDocument();
  expect(screen.queryByText("Claude Code")).not.toBeInTheDocument();

  // Nothing to confirm first.
  const approve = screen.getByRole("button", { name: "Connect this computer" });
  expect(approve).toBeEnabled();
  fireEvent.click(approve);

  // The page is told, so is any other open Connect page, and the browser
  // goes to the address the app listens on.
  await vi.waitFor(() => expect(onApproved).toHaveBeenCalledOnce());
  expect(decisions).toEqual([{ decision: "approve", signIn: true }]);
  expect(postConnected).toHaveBeenCalledOnce();
  expect(assign).toHaveBeenCalledWith(
    "http://127.0.0.1:53682/callback?code=abc&state=xyz",
  );
});

test("says so when the sign-in was started from another network, and still lets the person approve", async () => {
  server.use(
    http.get(`${origin}/api/client-connections/request`, () =>
      HttpResponse.json({
        id: "request",
        clientId: null,
        platform: "linux",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "work-laptop",
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "batch",
        signIn: true,
        startedElsewhere: true,
        clients: [],
      }),
    ),
  );
  show();
  expect(
    await screen.findByText(
      "This sign-in was started from another network. Approve only if you started it on that computer.",
    ),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: "Connect this computer" }),
  ).toBeEnabled();
});

test("a denial is sent, the card is told, and the app stops waiting", async () => {
  show();
  await screen.findByText("work-laptop");
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  await vi.waitFor(() => expect(onDenied).toHaveBeenCalledOnce());
  expect(decisions).toEqual([{ decision: "deny" }]);
  expect(onApproved).not.toHaveBeenCalled();
  expect(assign).toHaveBeenCalledWith(
    "http://127.0.0.1:53682/callback?error=access_denied&state=xyz",
  );
});

function Problem() {
  const problem = useSignInRequestProblem("request");
  return <p>{problem ?? "none"}</p>;
}

function showProblem() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <Problem />
    </QueryClientProvider>,
  );
}

test("a sign-in request has no problem to report", async () => {
  showProblem();
  // The request loads, and stays answerable.
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(screen.getByText("none")).toBeInTheDocument();
});

test("an expired request sends the person back to the app's login", async () => {
  server.use(
    http.get(`${origin}/api/client-connections/request`, () =>
      HttpResponse.json({ error: { message: "gone" } }, { status: 410 }),
    ),
  );
  showProblem();
  expect(
    await screen.findByText("Connection request expired"),
  ).toBeInTheDocument();
});

test("a request of an older app, for each agent's setup, is not approved here", async () => {
  server.use(
    http.get(`${origin}/api/client-connections/request`, () =>
      HttpResponse.json({
        id: "request",
        clientId: "claude-code",
        platform: "linux",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "work-laptop",
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "batch",
        clients: [
          {
            clientId: "claude-code",
            mode: "new",
            previous: null,
            revokedInArchestra: false,
          },
        ],
      }),
    ),
  );
  showProblem();
  expect(
    await screen.findByText("This request needs a newer app"),
  ).toBeInTheDocument();
});
