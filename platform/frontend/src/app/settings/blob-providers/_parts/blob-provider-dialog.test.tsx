import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { BlobProviderDialog } from "./blob-provider-dialog";

const API = "http://localhost:9000";
const server = setupServer();
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());
afterEach(() => {
  server.resetHandlers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
beforeEach(() => {
  archestraApiClient.setConfig({ baseUrl: API });
  Element.prototype.scrollIntoView = vi.fn();
  // The Advanced section asks whether motion is reduced when it opens.
  vi.stubGlobal("matchMedia", (query: string) =>
    Object.assign(new EventTarget(), {
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
    }),
  );
});

function renderDialog() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <BlobProviderDialog
        open
        onOpenChange={() => {}}
        provider={null}
        onSaved={() => {}}
      />
    </QueryClientProvider>,
  );
}

it("stops a malformed bucket, region or key prefix at its field, before any request", async () => {
  const posted: unknown[] = [];
  server.use(
    http.post(`${API}/api/blob-providers`, async ({ request }) => {
      posted.push(await request.json());
      return HttpResponse.json({ id: "new", name: "FinOps exports" });
    }),
  );
  const user = userEvent.setup();
  renderDialog();

  await user.type(screen.getByLabelText("Name"), "FinOps exports");
  await user.type(screen.getByLabelText("Bucket"), "Bad Bucket Name!! ../etc");
  await user.clear(screen.getByLabelText("Region"));
  await user.type(screen.getByLabelText("Region"), "not a region!!");
  await user.click(screen.getByRole("button", { name: "Test and add" }));

  expect(await screen.findByText(/^Must be a bucket name/)).toBeVisible();
  expect(
    screen.getByText(/^Must be a region name such as us-east-1/),
  ).toBeVisible();
  expect(screen.getByLabelText("Bucket")).toBeInvalid();
  expect(posted).toEqual([]);

  await user.clear(screen.getByLabelText("Bucket"));
  await user.type(screen.getByLabelText("Bucket"), "finops-exports");
  await user.clear(screen.getByLabelText("Region"));
  await user.type(screen.getByLabelText("Region"), "eu-west-1");
  await user.click(screen.getByRole("button", { name: "Test and add" }));

  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0]).toMatchObject({
    name: "FinOps exports",
    config: { type: "s3", bucket: "finops-exports", region: "eu-west-1" },
  });
});

it("takes a key prefix with spaces and non-Latin letters, and stops one that climbs out at its field", async () => {
  const posted: Array<{ config: { keyPrefix: string } }> = [];
  server.use(
    http.post(`${API}/api/blob-providers`, async ({ request }) => {
      posted.push((await request.json()) as (typeof posted)[number]);
      return HttpResponse.json({ id: "new", name: "FinOps exports" });
    }),
  );
  const user = userEvent.setup();
  renderDialog();

  await user.type(screen.getByLabelText("Name"), "FinOps exports");
  await user.type(screen.getByLabelText("Bucket"), "finops-exports");
  await user.click(screen.getByRole("button", { name: /Advanced/ }));
  const prefix = await screen.findByLabelText("Key prefix");
  expect(prefix).toHaveAttribute("maxlength", "512");

  await user.type(prefix, "exports/../secrets");
  await user.click(screen.getByRole("button", { name: "Test and add" }));
  expect(await screen.findByText(/^Must be a folder path/)).toBeVisible();
  expect(posted).toEqual([]);

  // Fixing it keeps the same field under the keyboard: the section does not
  // remount when its problem goes away.
  const refused = screen.getByLabelText("Key prefix");
  await user.clear(refused);
  await user.type(refused, "team exports/année 2026");
  expect(refused).toBeInTheDocument();
  expect(refused).toHaveFocus();
  expect(refused).toHaveValue("team exports/année 2026");
  await user.click(screen.getByRole("button", { name: "Test and add" }));

  await waitFor(() => expect(posted).toHaveLength(1));
  expect(posted[0].config.keyPrefix).toBe("team exports/année 2026");
});
