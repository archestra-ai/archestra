import type { IdentityProviderFormValues } from "@archestra/shared";
import { fireEvent, render, screen } from "@testing-library/react";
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

function TestDialog({ onOpenChange }: { onOpenChange: () => void }) {
  const [activeSection, setActiveSection] =
    useState<IdentityProviderDialogSection>("general");
  const form = useForm<IdentityProviderFormValues>({
    defaultValues: { providerId: "", providerType: "oidc" },
  });
  return (
    <IdentityProviderDialogShell
      open
      onOpenChange={onOpenChange}
      title="Configure Generic OIDC"
      description="Connect an identity provider."
      providerLabel="Generic OIDC"
      form={form}
      activeSection={activeSection}
      navItems={[{ id: "general", label: "OIDC Settings" }]}
      onActiveSectionChange={setActiveSection}
      onSubmit={vi.fn()}
      footer={<Button type="submit">Create Provider</Button>}
    >
      <Input aria-label="Provider ID" {...form.register("providerId")} />
    </IdentityProviderDialogShell>
  );
}

const pressEscape = () =>
  fireEvent.keyDown(document.activeElement ?? document.body, {
    key: "Escape",
  });

// A half-filled provider form used to close on Escape and lose every field.
describe("IdentityProviderDialogShell — unsaved work", () => {
  it("asks before Escape drops what was typed, and keeps it on Keep editing", async () => {
    const onOpenChange = vi.fn();
    render(<TestDialog onOpenChange={onOpenChange} />);
    const providerId = screen.getByLabelText("Provider ID");
    await userEvent.type(providerId, "okta-main");

    pressEscape();
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(onOpenChange).not.toHaveBeenCalled();

    await userEvent.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(providerId).toHaveValue("okta-main");
  });

  it("closes an untouched form at once", () => {
    const onOpenChange = vi.fn();
    render(<TestDialog onOpenChange={onOpenChange} />);

    pressEscape();

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });
});
