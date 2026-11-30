import type { IdentityProviderFormValues } from "@archestra/shared";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  type IdentityProviderDialogSection,
  IdentityProviderDialogShell,
} from "./identity-provider-dialog-shell.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";

function TestDialog({
  onSubmit,
  invalidRule = false,
  issuer = "https://example.com",
  ruleExpression = "",
}: {
  onSubmit: () => void;
  invalidRule?: boolean;
  issuer?: string;
  ruleExpression?: string;
}) {
  const [activeSection, setActiveSection] =
    useState<IdentityProviderDialogSection>("general");
  const form = useForm<IdentityProviderFormValues>({
    resolver: testResolver,
    defaultValues: {
      providerId: "test-idp",
      issuer,
      ssoLoginEnabled: true,
      domain: "",
      providerType: "oidc",
      oidcConfig: {
        issuer: "https://example.com",
        pkce: true,
        clientId: "client",
        clientSecret: "secret",
        discoveryEndpoint:
          "https://example.com/.well-known/openid-configuration",
        scopes: ["openid"],
        mapping: { id: "sub", email: "email", name: "name" },
      },
      roleMapping: {
        rules: invalidRule
          ? [{ expression: ruleExpression, role: "member" }]
          : [],
      },
    },
  });

  return (
    <IdentityProviderDialogShell
      open
      onOpenChange={vi.fn()}
      title="Edit Identity Provider"
      description="Update provider settings."
      providerLabel="test-idp"
      form={form}
      activeSection={activeSection}
      navItems={[
        { id: "general", label: "OIDC settings" },
        { id: "role-mapping", label: "Role mapping" },
        { id: "team-sync", label: "Team sync" },
      ]}
      onActiveSectionChange={setActiveSection}
      onSubmit={onSubmit}
      footer={<Button type="submit">Save</Button>}
    >
      <div>
        <span>{activeSection}</span>
        {activeSection === "general" && (
          <Input aria-label="Issuer" {...form.register("issuer")} />
        )}
        {activeSection === "role-mapping" && invalidRule && (
          <Input
            aria-label="Rule expression"
            {...form.register("roleMapping.rules.0.expression")}
          />
        )}
      </div>
    </IdentityProviderDialogShell>
  );
}

const testResolver = identityProviderFormResolver();

describe("IdentityProviderDialogShell", () => {
  it("refuses a rule that does not parse, counts every refused field, and marks the sections that hold them", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <TestDialog
        onSubmit={onSubmit}
        invalidRule
        issuer="not a url"
        ruleExpression="{{#if (includes groups 'platform-admins'}}broken"
      />,
    );

    await user.click(screen.getByRole("button", { name: "Save" }));

    expect(onSubmit).not.toHaveBeenCalled();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "2 fields need fixing. The first is in OIDC settings: Enter the issuer as a URL",
    );
    expect(
      screen.getByRole("button", { name: "OIDC settings" }),
    ).toHaveAccessibleDescription("1 field to fix");
    expect(
      screen.getByRole("button", { name: "Role mapping" }),
    ).toHaveAccessibleDescription("1 field to fix");
    expect(
      screen.getByRole("button", { name: "Team sync" }),
    ).not.toHaveAccessibleDescription();

    await user.clear(screen.getByRole("textbox", { name: "Issuer" }));
    await user.type(
      screen.getByRole("textbox", { name: "Issuer" }),
      "https://idp.example.test",
    );
    // The summary follows the fields: with the issuer fixed it counts and
    // names what is still wrong, as the section list does.
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Fix the error in Role mapping: This template has a syntax error.",
      ),
    );
    expect(
      screen.getByRole("button", { name: "OIDC settings" }),
    ).not.toHaveAccessibleDescription();
    await user.click(screen.getByRole("button", { name: "Save" }));

    // The remaining refusal is in a section that was not on screen.
    const rule = await screen.findByRole("textbox", {
      name: "Rule expression",
    });
    expect(rule).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Fix the error in Role mapping: This template has a syntax error.",
    );
    expect(onSubmit).not.toHaveBeenCalled();

    await user.clear(rule);
    await user.type(rule, "true");
    // Nothing is wrong any more, so the summary goes before the next save.
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
  });

  it("switches sidebar sections and submits from the active section", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(<TestDialog onSubmit={onSubmit} />);

    expect(screen.getByText("general")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Team sync" }));
    expect(screen.getByText("team-sync")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });
  it("reveals an invalid rule in an unmounted section and lets the admin fix it", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<TestDialog onSubmit={onSubmit} invalidRule />);
    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).not.toHaveBeenCalled();
    expect(
      await screen.findByRole("textbox", { name: "Rule expression" }),
    ).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Role mapping");
    await user.type(
      screen.getByRole("textbox", { name: "Rule expression" }),
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
