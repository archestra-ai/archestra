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
});
beforeEach(() => {
  decisions.length = 0;
  vi.mocked(postConnected).mockClear();
  onApproved.mockClear();
  onDenied.mockClear();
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
        userCode: "ABCD-1234",
        expiresAt: "2099-01-01T00:00:00Z",
        kind: "batch",
        signIn: true,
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

test("shows the sign-in alone, with no app, and approves it once the code is confirmed", async () => {
  show();
  await screen.findByText("ABCD-1234");
  // One line under the code: the computer it connects.
  expect(screen.getByText("work-laptop").closest("p")).toHaveTextContent(
    "Connect work-laptop.",
  );
  expect(screen.queryByText(/signs in as/)).not.toBeInTheDocument();
  expect(screen.queryByText(/Sign-in code/)).not.toBeInTheDocument();
  expect(screen.queryByText("Claude Code")).not.toBeInTheDocument();
  const approve = screen.getByRole("button", { name: "Connect this computer" });
  expect(approve).toBeDisabled();

  fireEvent.click(screen.getByRole("checkbox"));
  expect(approve).toBeEnabled();
  fireEvent.click(approve);

  // The page is told, and so is any other open Connect page.
  await vi.waitFor(() => expect(onApproved).toHaveBeenCalledOnce());
  expect(decisions).toEqual([{ decision: "approve", signIn: true }]);
  expect(postConnected).toHaveBeenCalledOnce();
});

test("a denial is sent, and the card is told", async () => {
  show();
  await screen.findByText("ABCD-1234");
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  await vi.waitFor(() => expect(onDenied).toHaveBeenCalledOnce());
  expect(decisions).toEqual([{ decision: "deny" }]);
  expect(onApproved).not.toHaveBeenCalled();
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
    await screen.findByText("This sign-in request expired"),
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
        userCode: "ABCD-1234",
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
