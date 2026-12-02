// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { IdentityProviderFormValues } from "@archestra/shared";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useForm } from "react-hook-form";
import { expect, it, vi } from "vitest";
import { Form } from "@/components/ui/form";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import { defaultSamlCallbackUrl } from "./identity-provider-form.utils";
import { SamlConfigForm } from "./saml-config-form.ee";

vi.mock("./role-mapping-form.ee", () => ({ RoleMappingForm: () => null }));
vi.mock("./team-sync-config-form.ee", () => ({
  TeamSyncConfigForm: () => null,
}));

function TestForm({ callbackUrl }: { callbackUrl?: string }) {
  const form = useForm<IdentityProviderFormValues>({
    resolver: testResolver,
    defaultValues: {
      providerId: "",
      issuer: "",
      domain: "",
      providerType: "saml",
      samlConfig: {
        issuer: "",
        entryPoint: "",
        cert: "",
        callbackUrl:
          callbackUrl ??
          defaultSamlCallbackUrl({
            origin: "https://app.example.test",
            providerId: "",
          }),
        spMetadata: {},
      },
    },
  });
  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit(() => {})}>
        <SamlConfigForm form={form} activeSection="general" />
        <button type="submit">Save</button>
      </form>
    </Form>
  );
}

const testResolver = identityProviderFormResolver();

it("fills the typed provider ID into the callback URL the admin copies to the identity provider", async () => {
  const user = userEvent.setup();
  render(<TestForm />);
  const callback = screen.getByLabelText("Callback URL (ACS URL)");
  const providerId = screen.getByLabelText("Provider ID");

  await user.type(providerId, "acme-saml");
  expect(callback).toHaveValue(
    "https://app.example.test/api/auth/sso/saml2/sp/acs/acme-saml",
  );

  await user.clear(providerId);
  await user.type(providerId, "other");
  expect(callback).toHaveValue(
    "https://app.example.test/api/auth/sso/saml2/sp/acs/other",
  );
});

it("leaves a callback URL the admin typed themselves alone", async () => {
  const user = userEvent.setup();
  render(<TestForm callbackUrl="https://proxy.example.test/saml/acs" />);

  await user.type(screen.getByLabelText("Provider ID"), "acme-saml");

  expect(screen.getByLabelText("Callback URL (ACS URL)")).toHaveValue(
    "https://proxy.example.test/saml/acs",
  );
});

it("says how the two issuer fields differ", () => {
  render(<TestForm />);

  expect(screen.getByLabelText("Issuer")).toHaveAccessibleDescription(
    /A URL that identifies your identity provider/,
  );
  expect(
    screen.getByLabelText("SAML issuer / entity ID"),
  ).toHaveAccessibleDescription(/Unlike the issuer above/);
});

it("stops asking for an entry point once the IdP metadata is pasted instead", async () => {
  const user = userEvent.setup();
  render(<TestForm />);
  await user.type(screen.getByLabelText("Provider ID"), "acme-saml");
  await user.type(screen.getByLabelText("Issuer"), "https://idp.example.test");
  await user.click(screen.getByRole("button", { name: "Save" }));
  const entryPoint = screen.getByLabelText("SSO entry point URL");
  await waitFor(() => expect(entryPoint).toBeInvalid());

  await user.click(screen.getByLabelText("IdP metadata XML (recommended)"));
  await user.paste("<EntityDescriptor/>");

  await waitFor(() => expect(entryPoint).toBeValid());
  expect(
    screen.queryByText(/Enter the SSO entry point URL, or paste/),
  ).not.toBeInTheDocument();
});
