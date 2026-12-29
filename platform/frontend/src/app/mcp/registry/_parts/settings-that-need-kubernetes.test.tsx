import { render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { useForm } from "react-hook-form";
import { expect, it, vi } from "vitest";
import type { McpCatalogFormValues } from "./mcp-catalog-form.types";
import { SettingsThatNeedKubernetes } from "./settings-that-need-kubernetes";

const resetYaml = vi.hoisted(() => vi.fn());
vi.mock("@/lib/mcp/internal-mcp-catalog.query", () => ({
  useResetDeploymentYaml: () => ({ mutate: resetYaml, isPending: false }),
}));

type LocalConfig = Partial<NonNullable<McpCatalogFormValues["localConfig"]>>;

function Harness({
  localConfig,
  hasDeploymentYaml = false,
}: {
  localConfig: LocalConfig;
  hasDeploymentYaml?: boolean;
}) {
  const form = useForm<McpCatalogFormValues>({
    defaultValues: { localConfig } as McpCatalogFormValues,
  });
  return (
    <>
      <SettingsThatNeedKubernetes
        form={form}
        hasUnsavedEdits={form.formState.isDirty}
        catalogId="server"
        hasDeploymentYaml={hasDeploymentYaml}
      />
      <output>{JSON.stringify(form.watch("localConfig"))}</output>
    </>
  );
}

function values() {
  return JSON.parse(screen.getByRole("status").textContent ?? "");
}

it("shows nothing for a server Docker can run", () => {
  render(
    <Harness
      localConfig={{
        serviceAccount: "default",
        imagePullSecrets: [
          { source: "credentials", server: "ghcr.io", username: "bot" },
        ],
      }}
    />,
  );

  expect(screen.queryByRole("button")).not.toBeInTheDocument();
});

it("removes one saved setting and leaves the rest", async () => {
  render(
    <Harness
      localConfig={{
        serviceAccount: "operator",
        envFrom: [{ type: "secret", name: "shared" }],
        imagePullSecrets: [
          { source: "existing", name: "regcred" },
          { source: "credentials", server: "ghcr.io", username: "bot" },
        ],
      }}
    />,
  );

  await userEvent.click(
    screen.getByRole("button", { name: "Remove Existing image pull secrets" }),
  );

  expect(values()).toEqual({
    serviceAccount: "operator",
    envFrom: [{ type: "secret", name: "shared" }],
    imagePullSecrets: [
      { source: "credentials", server: "ghcr.io", username: "bot" },
    ],
  });
  await userEvent.click(
    screen.getByRole("button", { name: "Remove Service account operator" }),
  );
  expect(values().serviceAccount).toBe("");
});

it("removes a custom deployment YAML from the saved server", async () => {
  render(<Harness localConfig={{}} hasDeploymentYaml />);

  await userEvent.click(
    screen.getByRole("button", { name: "Remove Custom deployment YAML" }),
  );

  expect(resetYaml).toHaveBeenCalledWith("server");
});

it("keeps the YAML while other edits are unsaved, which removing it would lose", async () => {
  render(
    <Harness localConfig={{ serviceAccount: "operator" }} hasDeploymentYaml />,
  );

  await userEvent.click(
    screen.getByRole("button", { name: "Remove Service account operator" }),
  );

  expect(
    screen.getByRole("button", { name: "Remove Custom deployment YAML" }),
  ).toBeDisabled();
});
