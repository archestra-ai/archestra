import {
  IdentityProviderFormSchema,
  type IdentityProviderFormValues,
  type IdentityProviderSecretPath,
} from "@archestra/shared";
import { zodResolver } from "@hookform/resolvers/zod";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { Form } from "@/components/ui/form";
import { useAppName } from "@/lib/hooks/use-app-name";
import { OidcConfigForm } from "./oidc-config-form.ee";

vi.mock("./role-mapping-form.ee", () => ({
  RoleMappingForm: () => <div>Role mapping</div>,
}));

vi.mock("./team-sync-config-form.ee", () => ({
  TeamSyncConfigForm: () => <div>Team sync</div>,
}));

vi.mock("@/lib/hooks/use-app-name");

// Radix Select uses scrollIntoView and pointer capture
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as unknown as typeof ResizeObserver;

beforeEach(() => {
  vi.mocked(useAppName).mockReturnValue("Archestra");
});

function TestWrapper({
  onSubmit,
  providerId = "test",
  activeSection,
  configuredSecretPaths,
  clientSecret = "secret",
}: {
  onSubmit?: (data: IdentityProviderFormValues) => void;
  providerId?: string;
  activeSection?: ComponentProps<typeof OidcConfigForm>["activeSection"];
  configuredSecretPaths?: IdentityProviderSecretPath[];
  clientSecret?: string;
}) {
  const form = useForm<IdentityProviderFormValues>({
    // oxlint-disable-next-line typescript/no-explicit-any -- test setup
    resolver: zodResolver(IdentityProviderFormSchema as any),
    defaultValues: {
      providerId,
      issuer: "https://example.com",
      domain: "example.com",
      providerType: "oidc",
      oidcConfig: {
        issuer: "https://example.com",
        pkce: true,
        enableRpInitiatedLogout: true,
        hd: "",
        clientId: "test",
        clientSecret,
        discoveryEndpoint:
          "https://example.com/.well-known/openid-configuration",
        scopes: ["openid"],
        mapping: { id: "sub", email: "email", name: "name" },
      },
    },
  });

  return (
    <Form {...form}>
      <form onSubmit={form.handleSubmit((data) => onSubmit?.(data))}>
        <OidcConfigForm
          form={form}
          activeSection={activeSection}
          configuredSecretPaths={configuredSecretPaths}
        />
        <Button type="submit">Save</Button>
      </form>
    </Form>
  );
}

describe("OidcConfigForm", () => {
  it("defaults RP-Initiated Logout to enabled", async () => {
    render(<TestWrapper />);

    expect(screen.getByLabelText("Enable RP-initiated logout")).toBeChecked();
  });

  it("submits the RP-Initiated Logout toggle when disabled", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(<TestWrapper onSubmit={onSubmit} />);

    await user.click(screen.getByLabelText("Enable RP-initiated logout"));
    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        oidcConfig: expect.objectContaining({
          enableRpInitiatedLogout: false,
        }),
      }),
    );
  });

  describe("stored secrets", () => {
    // Reads redact the secret, so an edit dialog opens with a blank Client
    // Secret box. Without this hint that reads as "the credential was lost".
    const storedNote = /Stored\. Leave blank to keep it\./;

    it("says a saved client secret is stored when the field comes back blank", () => {
      render(
        <TestWrapper
          clientSecret=""
          configuredSecretPaths={["oidcConfig.clientSecret"]}
        />,
      );

      expect(screen.getByLabelText("Client secret")).toHaveValue("");
      expect(screen.getByText(storedNote)).toBeInTheDocument();
    });

    it("says nothing about a stored secret when none is saved", () => {
      render(<TestWrapper clientSecret="" />);

      expect(screen.queryByText(storedNote)).not.toBeInTheDocument();
    });

    it("marks stored exchange credentials in the enterprise section, showing only the fields of the chosen authentication", async () => {
      const user = userEvent.setup();
      render(
        <TestWrapper
          activeSection="enterprise-managed-credentials"
          configuredSecretPaths={[
            "oidcConfig.enterpriseManagedCredentials.clientSecret",
            "oidcConfig.enterpriseManagedCredentials.privateKeyPem",
          ]}
        />,
      );

      // A generic issuer defaults to client secret authentication: the
      // private key fields would only read as more to fill in.
      const secret = screen.getByLabelText("Exchange client secret");
      expect(secret.closest("div")).toHaveTextContent(storedNote);
      expect(
        screen.queryByLabelText("Private key PEM"),
      ).not.toBeInTheDocument();
      expect(screen.queryByLabelText("Signing key ID")).not.toBeInTheDocument();
      expect(screen.getAllByText(storedNote)).toHaveLength(1);

      await user.click(
        screen.getByRole("combobox", {
          name: "Exchange client authentication",
        }),
      );
      await user.click(screen.getByRole("option", { name: "Private key JWT" }));

      expect(
        screen.queryByLabelText("Exchange client secret"),
      ).not.toBeInTheDocument();
      expect(screen.getByLabelText("Signing key ID")).toBeVisible();
      expect(
        screen.getByLabelText("Private key PEM").closest("div"),
      ).toHaveTextContent(storedNote);
    });
  });

  it("shows allowed email domains for non-Google providers", () => {
    render(<TestWrapper />);

    expect(screen.getByLabelText("Allowed email domains")).toBeInTheDocument();
  });

  it("explains that allowed email domains gate SSO sign-in", () => {
    render(<TestWrapper />);

    expect(screen.getByLabelText("Allowed email domains")).toBeInTheDocument();
    expect(
      screen.getByText(
        /Users can sign in with this provider only when their returned email matches one of these domains/i,
      ),
    ).toBeInTheDocument();
  });

  it("shows the hosted domain field for Google providers", () => {
    render(<TestWrapper providerId="Google" />);

    expect(
      screen.getByLabelText("Hosted domain hint (optional)"),
    ).toBeInTheDocument();
    expect(
      screen.getByText(/This is a Google hint, not the security boundary/i),
    ).toBeInTheDocument();
  });

  it("hides the hosted domain field for non-Google providers", () => {
    render(<TestWrapper />);

    expect(
      screen.queryByLabelText("Hosted domain hint (optional)"),
    ).not.toBeInTheDocument();
  });

  it("renders only the active dialog section when provided", () => {
    render(<TestWrapper activeSection="role-mapping" />);

    expect(screen.getByText("Role mapping")).toBeInTheDocument();
    expect(screen.queryByLabelText("Client ID")).not.toBeInTheDocument();
    expect(screen.queryByText("Team sync")).not.toBeInTheDocument();
  });

  it("opens accordion-backed sections when selected from the dialog sidebar", () => {
    render(<TestWrapper activeSection="attribute-mapping" />);

    expect(screen.getByLabelText("User ID claim")).toBeInTheDocument();
    expect(
      screen.getByLabelText("Email verified claim (optional)"),
    ).toBeInTheDocument();
  });
});
