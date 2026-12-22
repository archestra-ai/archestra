import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { FormProvider, useFieldArray, useForm } from "react-hook-form";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialBindingOption } from "@/components/environment-variable-dialog";
import { EnvironmentVariablesFormField } from "./environment-variables-form-field";

Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();
Element.prototype.scrollIntoView = vi.fn();
global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
} as typeof ResizeObserver;

const bindings = vi.hoisted(() => ({
  options: [] as CredentialBindingOption[],
  createCredential: vi.fn(),
  connectCredential: vi.fn(),
  connectGitHub: vi.fn(),
}));
vi.mock("@/components/use-credential-bindings", () => ({
  useCredentialBindings: () => bindings,
}));
vi.mock("@/components/kit/settings-link", () => ({
  useCredentialsPageHref: () => "/settings/credentials",
}));

type Row = Record<string, unknown>;

function Harness({ initial = [] }: { initial?: Row[] }) {
  const form = useForm<{ env: Row[] }>({ defaultValues: { env: initial } });
  const { fields, append, remove } = useFieldArray({
    control: form.control,
    name: "env",
  });
  return (
    <FormProvider {...form}>
      <EnvironmentVariablesFormField
        fields={fields}
        append={append}
        remove={remove}
        fieldNamePrefix="env"
        form={form}
      />
      <output data-testid="rows">{JSON.stringify(form.watch("env"))}</output>
    </FormProvider>
  );
}

const rows = () =>
  JSON.parse(screen.getByTestId("rows").textContent ?? "[]") as Row[];

describe("EnvironmentVariablesFormField credentials", () => {
  beforeEach(() => {
    bindings.options = [
      {
        id: "credential-pagerduty-token",
        label: "PagerDuty token",
        description: "",
        defaultKey: "PAGERDUTY_TOKEN",
        allowedScopes: ["static"],
        connected: false,
        canConnect: true,
      },
    ];
    bindings.connectCredential.mockReset().mockResolvedValue(undefined);
  });

  it("adds a value kept with this server through the shared credential dialog", async () => {
    const user = userEvent.setup();
    render(<Harness />);

    // The same entry points as an Agent's runtime.
    await user.click(screen.getByRole("button", { name: "Add credential" }));
    const dialog = screen.getByRole("dialog", { name: "Add credential" });
    expect(dialog).toHaveTextContent("A token or key the MCP server reads");
    await user.click(within(dialog).getByLabelText("Credential"));
    await user.click(
      screen.getByRole("option", { name: /^Value for this server only/ }),
    );
    await user.type(within(dialog).getByLabelText("Value"), "weather-test");
    await user.type(
      within(dialog).getByLabelText("Environment variable"),
      "WEATHER_API_KEY",
    );
    await user.click(
      within(dialog).getByRole("button", { name: "Add credential" }),
    );

    expect(rows()).toEqual([
      expect.objectContaining({
        key: "WEATHER_API_KEY",
        type: "secret",
        value: "weather-test",
        promptOnInstallation: false,
      }),
    ]);
    // Kept with this server, not bound to a saved credential.
    expect(rows()[0]).not.toHaveProperty("credentialId");
  });

  it("marks a saved credential with no value and connects it from its row", async () => {
    const user = userEvent.setup();
    render(
      <Harness
        initial={[
          {
            key: "PAGERDUTY_TOKEN",
            type: "secret",
            credentialId: "credential-pagerduty-token",
            credentialScope: "organization",
            value: "",
            promptOnInstallation: false,
            required: true,
            description: "",
          },
        ]}
      />,
    );

    expect(screen.getByText("Not connected yet")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Connect" }));
    const dialog = screen.getByRole("dialog", { name: "Edit credential" });
    await user.type(
      within(dialog).getByLabelText("PagerDuty token has no value yet"),
      "pd-test",
    );
    await user.click(within(dialog).getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(bindings.connectCredential).toHaveBeenCalledWith(
        "credential-pagerduty-token",
        "pd-test",
      ),
    );
  });

  it("keeps plain settings on their own dialog", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    await user.click(screen.getByRole("button", { name: "Add setting" }));
    expect(
      screen.getByRole("dialog", { name: /Add environment variable/i }),
    ).toBeVisible();
  });
});
