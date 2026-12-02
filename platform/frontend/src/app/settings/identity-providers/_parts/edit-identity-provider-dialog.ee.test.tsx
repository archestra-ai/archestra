// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, within } from "@testing-library/react";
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
import { useEnterpriseFeature } from "@/lib/config/config.query";
import { EditIdentityProviderDialog } from "./edit-identity-provider-dialog.ee";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");
vi.mock("sonner");

const origin = "http://localhost:9000";
const server = setupServer();

const storedOkta = {
  id: "idp-okta",
  providerId: "Okta",
  issuer: "https://acme.okta.com",
  domain: "acme.com",
  ssoLoginEnabled: true,
  configuredSecretPaths: ["oidcConfig.clientSecret"],
  oidcConfig: {
    issuer: "https://acme.okta.com",
    pkce: true,
    enableRpInitiatedLogout: true,
    clientId: "okta-client-id",
    clientSecret: "",
    discoveryEndpoint: "https://acme.okta.com/.well-known/openid-configuration",
    scopes: ["openid", "email", "profile"],
    mapping: { id: "sub", email: "email", name: "name" },
    overrideUserInfo: true,
  },
  roleMapping: { rules: [] },
};

beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: origin });
  server.listen({ onUnhandledRequest: "error" });
});

beforeEach(() => {
  vi.mocked(useEnterpriseFeature).mockReturnValue(true);
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
  server.use(
    http.get(`${origin}/api/identity-providers/idp-okta`, () =>
      HttpResponse.json(storedOkta),
    ),
  );
});

afterEach(() => server.resetHandlers());
afterAll(() => {
  server.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});

describe("EditIdentityProviderDialog", () => {
  it("loads the provider into a 5-step wizard dialog, guards unsaved edits, updates, and deletes", async () => {
    let updatedPayload: Record<string, unknown> | null = null;
    let deleted = false;
    server.use(
      http.put(
        `${origin}/api/identity-providers/idp-okta`,
        async ({ request }) => {
          updatedPayload = (await request.json()) as Record<string, unknown>;
          return HttpResponse.json({
            ...storedOkta,
            domain: String(updatedPayload.domain ?? storedOkta.domain),
          });
        },
      ),
      http.delete(`${origin}/api/identity-providers/idp-okta`, () => {
        deleted = true;
        return HttpResponse.json({ success: true });
      }),
    );

    const onOpenChange = vi.fn();
    const user = userEvent.setup();
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={client}>
        <EditIdentityProviderDialog
          identityProviderId="idp-okta"
          open
          onOpenChange={onOpenChange}
        />
      </QueryClientProvider>,
    );

    const dialog = await screen.findByRole("dialog", { name: "Edit Okta" });
    const issuer = within(dialog).getByRole("textbox", { name: "Issuer" });
    expect(issuer).toHaveValue("https://acme.okta.com");
    for (const label of [
      "OIDC settings",
      "Attribute mapping",
      "Role mapping",
      "Team sync",
      "Tool access",
    ]) {
      expect(
        within(dialog).getByRole("button", { name: label }),
      ).toBeInTheDocument();
    }

    // Typing guards Cancel with "Discard unsaved changes?".
    await user.clear(issuer);
    await user.type(issuer, "https://login.acme.com");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const confirm = await screen.findByRole("dialog", {
      name: "Discard unsaved changes?",
    });
    await user.click(
      within(confirm).getByRole("button", { name: "Keep editing" }),
    );
    expect(onOpenChange).not.toHaveBeenCalled();

    // Restore valid edits and save: updates and closes the dialog.
    const domains = within(dialog).getByLabelText(/Allowed email domains/i);
    await user.clear(domains);
    await user.type(domains, "acme.com, sub.acme.com");
    await user.click(
      within(dialog).getByRole("button", { name: "Update provider" }),
    );
    await waitFor(() =>
      expect(updatedPayload).toMatchObject({
        issuer: "https://login.acme.com",
        domain: "acme.com, sub.acme.com",
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);

    // Deleting confirms and closes the dialog.
    onOpenChange.mockClear();
    await user.click(within(dialog).getByRole("button", { name: "Delete" }));
    const deleteDialog = await screen.findByRole("dialog", {
      name: "Delete identity provider",
    });
    await user.click(
      within(deleteDialog).getByRole("button", { name: "Delete" }),
    );
    await waitFor(() => expect(deleted).toBe(true));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    client.clear();
  });
});
