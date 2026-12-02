import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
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
import { useFeature } from "@/lib/config/config.query";
import { useAppName } from "@/lib/hooks/use-app-name";
import { AgentRuntimeUnavailableNotice } from "./agent-runtime-unavailable-notice";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("@/lib/hooks/use-app-name");

const API_ORIGIN = "http://localhost:9000";
const inspectCluster = vi.fn();
const server = setupServer(
  http.get(`${API_ORIGIN}/api/k8s/capabilities`, () => {
    inspectCluster();
    return HttpResponse.json({
      agentSandbox: {
        installed: false,
        missingResources: ["sandboxclaims.extensions.agents.x-k8s.io"],
        message: "The Agent Sandbox controller is not installed.",
      },
    });
  }),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  inspectCluster.mockClear();
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
  vi.mocked(useAppName).mockReturnValue("Acme");
  // Kubernetes is connected unless a test says otherwise.
  vi.mocked(useFeature).mockReturnValue(true);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

function renderNotice() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <AgentRuntimeUnavailableNotice />
    </QueryClientProvider>,
  );
}

describe("Agent Runtime unavailable notice", () => {
  it("toggles the diagnostic disclosure state", async () => {
    renderNotice();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Some agent options are unavailable. The Agent Sandbox controller is not installed.",
    );
    const toggle = await screen.findByRole("button", { name: "Show details" });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(toggle);
    expect(screen.getByText(/Missing API resources/)).toHaveTextContent(
      "sandboxclaims.extensions.agents.x-k8s.io",
    );
    fireEvent.click(screen.getByRole("button", { name: "Hide details" }));
    expect(
      screen.getByRole("button", { name: "Show details" }),
    ).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByText(/Missing API resources/)).toBeInTheDocument();
  });

  it("does not inspect the cluster or expose diagnostics to members", () => {
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    renderNotice();
    expect(screen.getByRole("alert")).toHaveTextContent("Ask an administrator");
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
    expect(inspectCluster).not.toHaveBeenCalled();
  });

  it("names the missing cluster, not a missing controller, when there is no Kubernetes at all", async () => {
    // Nothing can be installed into a cluster that is not there, so
    // "Install controller" was the wrong fix and "some options" the wrong
    // extent: the whole page is unavailable.
    vi.mocked(useFeature).mockImplementation((feature) =>
      feature === "orchestratorK8sRuntime" ? false : undefined,
    );
    server.use(
      http.get(`${API_ORIGIN}/api/k8s/capabilities`, () =>
        HttpResponse.json({
          agentSandbox: {
            installed: false,
            missingResources: [],
            message:
              "Kubernetes capabilities could not be inspected. Agent Runtime is unavailable until Kubernetes access is configured.",
          },
        }),
      ),
    );
    renderNotice();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Agent Runtime is unavailable. Acme is not connected to a Kubernetes cluster.",
    );
    expect(
      screen.getByRole("link", { name: /Set up Kubernetes/ }),
    ).toHaveAttribute(
      "href",
      expect.stringContaining("agents/runtime/setup#cluster-prerequisites"),
    );
    expect(screen.getByRole("alert")).not.toHaveTextContent("controller");
    await screen.findByRole("button", { name: "Show details" });
  });

  it("tells a member to ask for Kubernetes when there is none", () => {
    vi.mocked(useFeature).mockImplementation((feature) =>
      feature === "orchestratorK8sRuntime" ? false : undefined,
    );
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    renderNotice();

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Agent Runtime is unavailable. Ask an administrator to connect Acme to a Kubernetes cluster.",
    );
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it("shows the inspection failure without inventing missing resources", async () => {
    server.use(
      http.get(`${API_ORIGIN}/api/k8s/capabilities`, () =>
        HttpResponse.json({
          agentSandbox: {
            installed: false,
            missingResources: [],
            message: "Kubernetes capabilities could not be inspected.",
          },
        }),
      ),
    );
    renderNotice();
    fireEvent.click(
      await screen.findByRole("button", { name: "Show details" }),
    );
    expect(
      screen.getByText("Kubernetes capabilities could not be inspected."),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Missing API resources/)).not.toBeInTheDocument();
  });
});
