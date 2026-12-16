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
import { SignInApproval } from "./sign-in-approval";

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
      <SignInApproval requestId="request" />
    </QueryClientProvider>,
  );
}

test("shows the sign-in alone, with no app, and approves it once the code is confirmed", async () => {
  show();
  await screen.findByText("ABCD-1234");
  expect(screen.getByText("Confirm the sign-in")).toBeInTheDocument();
  expect(
    screen.getByText(
      "Archestra on work-laptop signs in as ada@example.com and connects its apps with that sign-in.",
    ),
  ).toBeInTheDocument();
  expect(screen.queryByText("Claude Code")).not.toBeInTheDocument();
  const approve = screen.getByRole("button", { name: "Approve sign-in" });
  expect(approve).toBeDisabled();

  fireEvent.click(screen.getByRole("checkbox"));
  expect(approve).toBeEnabled();
  fireEvent.click(approve);

  expect(await screen.findByText("Signed in")).toBeInTheDocument();
  expect(
    screen.getByText(
      "Archestra finishes connecting the apps on work-laptop. You can close this tab.",
    ),
  ).toBeInTheDocument();
  expect(decisions).toEqual([{ decision: "approve", signIn: true }]);
  expect(postConnected).toHaveBeenCalledOnce();
});

test("a denial says nothing on the computer changed", async () => {
  show();
  await screen.findByText("ABCD-1234");
  fireEvent.click(screen.getByRole("button", { name: "Deny" }));
  expect(
    await screen.findByText(
      "Sign-in denied. Nothing on that computer was changed.",
    ),
  ).toBeInTheDocument();
  expect(decisions).toEqual([{ decision: "deny" }]);
});

test("an expired request sends the person back to archestra login", async () => {
  server.use(
    http.get(`${origin}/api/client-connections/request`, () =>
      HttpResponse.json({ error: { message: "gone" } }, { status: 410 }),
    ),
  );
  show();
  expect(
    await screen.findByText(
      "This sign-in request is unavailable or expired. Run archestra login again.",
    ),
  ).toBeInTheDocument();
});
