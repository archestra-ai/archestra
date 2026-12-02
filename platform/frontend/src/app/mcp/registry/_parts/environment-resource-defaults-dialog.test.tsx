import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import {
  useEnvironments,
  useUpdateEnvironmentResourceDefaults,
} from "@/lib/environment.query";
import { useDefaultEnvironment } from "@/lib/organization.query";
import { EnvironmentResourceDefaultsDialog } from "./environment-resource-defaults-dialog";

// Radix Select relies on pointer-capture / scrollIntoView, which jsdom omits.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/organization.query");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/environment.query", () => ({
  useEnvironments: vi.fn(),
  useUpdateEnvironmentResourceDefaults: vi.fn(),
}));

const mutate = vi.fn();

function setEnvironments(
  environments: { id: string; name: string }[],
  resourceDefaults: Record<string, string | null> = {},
) {
  vi.mocked(useEnvironments).mockReturnValue({
    data: {
      environments,
      defaultAssignedCatalogCount: 0,
      resourceDefaults: {
        mcpRegistry: null,
        app: null,
        agent: null,
        mcpGateway: null,
        llmProxy: null,
        knowledgeSource: null,
        ...resourceDefaults,
      },
    },
  } as unknown as ReturnType<typeof useEnvironments>);
}

function renderDialog(
  props: { canEdit: boolean; open?: boolean } = {
    canEdit: true,
  },
) {
  return render(
    <EnvironmentResourceDefaultsDialog
      open={props.open ?? true}
      onOpenChange={vi.fn()}
      canEdit={props.canEdit}
    />,
  );
}

describe("EnvironmentResourceDefaultsDialog", () => {
  beforeEach(() => {
    mutate.mockClear();
    vi.mocked(useHasPermissions).mockReturnValue({ data: false } as ReturnType<
      typeof useHasPermissions
    >);
    vi.mocked(useUpdateEnvironmentResourceDefaults).mockReturnValue({
      mutate,
      isPending: false,
    } as unknown as ReturnType<typeof useUpdateEnvironmentResourceDefaults>);
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Default",
    } as unknown as ReturnType<typeof useDefaultEnvironment>);
  });

  test("shows the configured environment per resource kind", () => {
    setEnvironments(
      [
        { id: "env-explore", name: "Explore" },
        { id: "env-launch", name: "Launch" },
      ],
      { mcpRegistry: "env-explore", app: "env-launch" },
    );
    renderDialog();

    expect(screen.getByLabelText("MCP servers")).toHaveTextContent("Explore");
    expect(screen.getByLabelText("MCP Apps")).toHaveTextContent("Launch");
    // Unconfigured kinds keep landing in the org Default environment.
    expect(screen.getByLabelText("Agents")).toHaveTextContent("Default");
  });

  test("saves only the kind that changed", async () => {
    setEnvironments([{ id: "env-launch", name: "Launch" }]);
    renderDialog();

    await userEvent.click(screen.getByLabelText("MCP Apps"));
    await userEvent.click(screen.getByRole("option", { name: "Launch" }));

    expect(mutate).toHaveBeenCalledWith({
      defaults: { app: "env-launch" },
      successMessage: "New MCP Apps land in Launch",
    });
  });

  test("the answer names the kind and where it lands now, also when it goes back to the default environment", async () => {
    vi.mocked(useDefaultEnvironment).mockReturnValue({
      name: "Shared",
    } as unknown as ReturnType<typeof useDefaultEnvironment>);
    setEnvironments([{ id: "env-launch", name: "Launch" }], {
      agent: "env-launch",
    });
    renderDialog();

    await userEvent.click(screen.getByLabelText("Agents"));
    await userEvent.click(screen.getByRole("option", { name: /Shared/ }));

    expect(mutate).toHaveBeenCalledWith({
      defaults: { agent: null },
      successMessage: "New agents land in Shared",
    });
  });

  test("warns that creators who may not deploy into the target fall back", () => {
    setEnvironments([{ id: "env-locked", name: "Locked" }], {
      mcpRegistry: "env-locked",
    });
    renderDialog();

    expect(
      screen.getByText(
        /Creators who may not deploy into this environment fall back to/,
      ),
    ).toHaveTextContent("Default");
  });

  test("is read-only without environment:update", () => {
    setEnvironments([{ id: "env-launch", name: "Launch" }]);
    renderDialog({ canEdit: false });

    expect(screen.getByLabelText("MCP Apps")).toBeDisabled();
  });

  test("renders nothing while closed", () => {
    setEnvironments([{ id: "env-launch", name: "Launch" }]);
    renderDialog({ canEdit: true, open: false });

    expect(screen.queryByLabelText("MCP Apps")).not.toBeInTheDocument();
  });
});
