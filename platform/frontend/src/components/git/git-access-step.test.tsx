import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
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
import { GitAccessStep } from "./git-access-step";

vi.mock("@/lib/auth/auth.query");

const API_ORIGIN = "http://localhost:9000";
const server = setupServer(
  http.get(`${API_ORIGIN}/api/git-credentials`, () => HttpResponse.json([])),
);

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API_ORIGIN });
  vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
    typeof useHasPermissions
  >);
});
afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

describe("adding a GitLab token", () => {
  it("says why Save token is off when the GitLab URL is not a web address", async () => {
    const user = userEvent.setup();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <GitAccessStep
          provider="gitlab"
          access={null}
          onAccessChange={() => {}}
          allowPublic={false}
        />
      </QueryClientProvider>,
    );
    await user.click(
      await screen.findByRole("radio", { name: /Add a GitLab token/ }),
    );
    await user.type(screen.getByLabelText("Token"), "glpat-example");
    const url = screen.getByLabelText("GitLab URL");
    const save = screen.getByRole("button", { name: "Save token" });
    // The default address is valid: nothing to say, and the token can be saved.
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(save).toBeEnabled();

    await user.clear(url);
    await user.type(url, "not a url");

    expect(save).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Enter a web address, like https://gitlab.com.",
    );
    expect(url).toHaveAccessibleDescription(
      "Enter a web address, like https://gitlab.com.",
    );

    await user.clear(url);
    await user.type(url, "gitlab.example.com");

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(save).toBeEnabled();
  });
});
