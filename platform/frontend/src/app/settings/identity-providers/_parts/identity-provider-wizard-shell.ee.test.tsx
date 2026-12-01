// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import type { IdentityProviderFormValues } from "@archestra/shared";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { useForm } from "react-hook-form";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { getIdentityProviderDialogNavItems } from "./identity-provider-dialog-nav-items.ee";
import { identityProviderFormResolver } from "./identity-provider-form-resolver.ee";
import {
  type IdentityProviderDialogSection,
  IdentityProviderWizardShell,
} from "./identity-provider-wizard-shell.ee";

function TestWizard({
  onSubmit,
  invalidRule = false,
  issuer = "https://example.com",
  ruleExpression = "",
  fullFiveSteps = false,
}: {
  onSubmit: () => void;
  invalidRule?: boolean;
  issuer?: string;
  ruleExpression?: string;
  fullFiveSteps?: boolean;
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

  const navItems = fullFiveSteps
    ? getIdentityProviderDialogNavItems("oidc")
    : [
        { id: "general" as const, label: "OIDC settings" },
        { id: "role-mapping" as const, label: "Role mapping" },
        { id: "team-sync" as const, label: "Team sync" },
      ];

  return (
    <IdentityProviderWizardShell
      title="Configure test provider"
      form={form}
      activeSection={activeSection}
      navItems={navItems}
      onActiveSectionChange={setActiveSection}
      onSubmit={onSubmit}
      primaryAction={
        <Button type="submit">
          <span>Save</span>
        </Button>
      }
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
    </IdentityProviderWizardShell>
  );
}

const testResolver = identityProviderFormResolver();

describe("IdentityProviderWizardShell", () => {
  it("refuses a rule that does not parse, counts every refused field, and marks the steps that hold them", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(
      <TestWizard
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
    await waitFor(() =>
      expect(screen.getByRole("alert")).toHaveTextContent(
        "Fix the error in Role mapping: This template has a syntax error.",
      ),
    );
    expect(
      screen.getByRole("button", { name: "OIDC settings" }),
    ).not.toHaveAccessibleDescription();
    await user.click(screen.getByRole("button", { name: "Save" }));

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
    await waitFor(() =>
      expect(screen.queryByRole("alert")).not.toBeInTheDocument(),
    );
    await user.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSubmit).toHaveBeenCalledOnce());
  });

  it("steps across all 5 OIDC wizard steps via Next, Back, and direct step clicks", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<TestWizard onSubmit={onSubmit} fullFiveSteps />);

    const expectedLabels = [
      "OIDC settings",
      "Attribute mapping",
      "Role mapping",
      "Team sync",
      "Tool access",
    ];
    for (const label of expectedLabels) {
      expect(screen.getByRole("button", { name: label })).toBeInTheDocument();
    }
    expect(
      screen.queryByRole("button", { name: "Back" }),
    ).not.toBeInTheDocument();

    for (const nextLabel of expectedLabels.slice(1)) {
      await user.click(screen.getByRole("button", { name: "Next" }));
      expect(screen.getByRole("button", { name: nextLabel })).toHaveAttribute(
        "aria-current",
        "step",
      );
    }
    expect(
      screen.queryByRole("button", { name: "Next" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("button", { name: "Team sync" })).toHaveAttribute(
      "aria-current",
      "step",
    );

    await user.click(screen.getByRole("button", { name: "Save" }));
    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("reveals an invalid rule in an unmounted step and lets the admin fix it", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();
    render(<TestWizard onSubmit={onSubmit} invalidRule />);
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
