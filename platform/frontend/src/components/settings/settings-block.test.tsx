import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter } from "@/lib/navigation";
import {
  FloatingActionBar,
  SettingsBlock,
  SettingsSaveBar,
  SettingsSectionStack,
  SettingsValuesCurrentContext,
} from "./settings-block";

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");

describe("FloatingActionBar", () => {
  it("floats its actions in a sticky bar when there is no stack to portal into", () => {
    // The shape the agent, skill and plugin detail pages render it in: on their
    // own, not inside a SettingsSectionStack, so the bar sticks from where it
    // stands instead of riding away at the foot of a long form.
    render(
      <FloatingActionBar>
        <button type="button">Save changes</button>
      </FloatingActionBar>,
    );

    const save = screen.getByRole("button", { name: "Save changes" });
    expect(save.closest(".sticky")).not.toBeNull();
  });

  it("moves into the stack's slot when rendered inside one", () => {
    const { container } = render(
      <SettingsSectionStack>
        <FloatingActionBar>
          <button type="button">Save changes</button>
        </FloatingActionBar>
      </SettingsSectionStack>,
    );

    const stack = container.firstElementChild as HTMLElement;
    const slot = stack.lastElementChild as HTMLElement;
    expect(slot.className).toContain("sticky");
    expect(slot).toContainElement(
      screen.getByRole("button", { name: "Save changes" }),
    );
  });
});

describe("SettingsBlock", () => {
  it("renders a semantic section with an accessible heading", () => {
    render(
      <SettingsBlock
        title="Default model"
        description="Pick the model used by default."
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Default model" }),
    ).toBeVisible();
    expect(screen.getByText("Pick the model used by default.")).toBeVisible();
  });

  it("supports an aligned control and full-width content", () => {
    render(
      <SettingsBlock
        title="Default model"
        description="Pick the model used by default."
        control={<button type="button">Reset</button>}
      >
        <div>Advanced controls</div>
      </SettingsBlock>,
    );

    expect(screen.getByRole("button", { name: "Reset" })).toBeVisible();
    expect(screen.getByText("Advanced controls")).toBeVisible();
  });
});

describe("SettingsSaveBar", () => {
  const push = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>);
    vi.mocked(useRouter).mockReturnValue({
      push,
    } as unknown as ReturnType<typeof useRouter>);
  });

  const renderStack = (ui: React.ReactNode) =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <SettingsSectionStack>{ui}</SettingsSectionStack>
        {/* jsdom cannot navigate; the guard runs before this handler. */}
        <a href="/settings/auth" onClick={(event) => event.preventDefault()}>
          Auth
        </a>
        <a
          href="/settings/appearance/chat"
          onClick={(event) => event.preventDefault()}
        >
          Chat
        </a>
      </QueryClientProvider>,
    );

  const section = (props: Partial<Parameters<typeof SettingsSaveBar>[0]>) => (
    <SettingsSaveBar
      hasChanges
      isSaving={false}
      permissions={{ organizationSettings: ["update"] }}
      onSave={() => {}}
      onCancel={() => {}}
      {...props}
    />
  );

  it("renders nothing until there is something to save", () => {
    const { container } = renderStack(section({ hasChanges: false }));

    expect(screen.queryByRole("button", { name: "Save" })).toBeNull();
    // The slot collapses rather than leaving a gap at the foot of the page.
    expect(container.querySelector(".sticky")?.childElementCount ?? 0).toBe(0);
  });

  it("floats at the foot of the stack, not where the page declared it", async () => {
    // A page that declares its save bar between two sections — the shape that
    // stopped the bar floating, because `position: sticky` only lifts a box
    // that would otherwise fall below the viewport.
    const { container } = renderStack(
      <>
        <div data-testid="first-section" />
        {section({})}
        <div data-testid="trailing-section" />
      </>,
    );

    const save = await screen.findByRole("button", { name: "Save" });
    const stack = container.firstElementChild as HTMLElement;
    const last = stack.lastElementChild as HTMLElement;

    expect(last.className).toContain("sticky");
    expect(last).toContainElement(save);
    expect(
      screen.getByTestId("trailing-section").compareDocumentPosition(last),
    ).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
  });

  // Each section used to draw its own identical card: four edited sections,
  // four unlabelled "Save | Cancel" bars, and no telling which saved what.
  it("shows one bar for the page and saves every edited section in page order", async () => {
    const saved: string[] = [];
    const onSave = (name: string) => async () => {
      await Promise.resolve();
      saved.push(name);
    };
    renderStack(
      <>
        {section({ onSave: onSave("proxy") })}
        {section({ hasChanges: false, onSave: onSave("untouched") })}
        {section({ onSave: onSave("providers") })}
      </>,
    );

    const save = await screen.findByRole("button", { name: "Save" });
    expect(screen.getAllByRole("button", { name: "Save" })).toHaveLength(1);
    expect(screen.getAllByRole("button", { name: "Cancel" })).toHaveLength(1);

    await userEvent.click(save);

    await waitFor(() => expect(saved).toEqual(["proxy", "providers"]));
  });

  // The failure is the section's to report. The bar used to throw it on into
  // a promise nobody held, which logged an uncaught error per failed save.
  it("saves the other sections when one fails, and leaves no uncaught error behind", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const second = vi.fn(async () => {});
    renderStack(
      <>
        {section({
          onSave: async () => {
            throw new Error("Could not save");
          },
        })}
        {section({ onSave: second })}
      </>,
    );

    await userEvent.click(await screen.findByRole("button", { name: "Save" }));

    await waitFor(() => expect(second).toHaveBeenCalledTimes(1));
    expect(screen.getByRole("status")).toHaveTextContent(
      "Some changes could not be saved",
    );
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("reverts every edited section on Cancel", async () => {
    const first = vi.fn();
    const second = vi.fn();
    const untouched = vi.fn();
    renderStack(
      <>
        {section({ onCancel: first })}
        {section({ onCancel: second })}
        {section({ hasChanges: false, onCancel: untouched })}
      </>,
    );

    await userEvent.click(
      await screen.findByRole("button", { name: "Cancel" }),
    );

    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(untouched).not.toHaveBeenCalled();
  });

  it("keeps Save off while any edited section cannot be saved", async () => {
    renderStack(
      <>
        {section({})}
        {section({ disabledSave: true })}
      </>,
    );

    expect(await screen.findByRole("button", { name: "Save" })).toBeDisabled();
  });

  it("keeps Save off until the page shows what the server holds now", async () => {
    const onSave = vi.fn();
    const page = (valuesCurrent: boolean) => (
      <QueryClientProvider client={new QueryClient()}>
        <SettingsValuesCurrentContext.Provider value={valuesCurrent}>
          <SettingsSectionStack>{section({ onSave })}</SettingsSectionStack>
        </SettingsValuesCurrentContext.Provider>
      </QueryClientProvider>
    );
    const { rerender } = render(page(false));

    const save = await screen.findByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    await userEvent.click(save);
    expect(onSave).not.toHaveBeenCalled();

    rerender(page(true));
    await waitFor(() => expect(save).toBeEnabled());
  });

  it("saves once when Save is double-clicked", async () => {
    let finish = () => {};
    const onSave = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    renderStack(section({ onSave }));

    const save = await screen.findByRole("button", { name: "Save" });
    // Two clicks before React hears that a request is running.
    fireEvent.click(save);
    fireEvent.click(save);

    expect(onSave).toHaveBeenCalledTimes(1);
    finish();
  });

  it("asks before a link leaves the page with unsaved edits, and goes there only on Discard", async () => {
    renderStack(section({}));
    await screen.findByRole("button", { name: "Save" });

    await userEvent.click(screen.getByRole("link", { name: "Auth" }));

    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();

    await userEvent.click(
      screen.getByRole("button", { name: "Discard changes" }),
    );
    expect(push).toHaveBeenCalledWith("/settings/auth");
  });

  it("lets links through when nothing is edited", async () => {
    renderStack(section({ hasChanges: false }));

    await userEvent.click(screen.getByRole("link", { name: "Auth" }));

    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
  });

  it("does not ask between the sub-pages of a form that keeps its edits", async () => {
    renderStack(section({ editsSurviveWithin: "/settings/appearance" }));
    await screen.findByRole("button", { name: "Save" });

    await userEvent.click(screen.getByRole("link", { name: "Chat" }));
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();

    await userEvent.click(screen.getByRole("link", { name: "Auth" }));
    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
  });

  it("stands alone outside a stack", async () => {
    const onSave = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        {section({ onSave })}
      </QueryClientProvider>,
    );

    await userEvent.click(screen.getByRole("button", { name: "Save" }));

    expect(onSave).toHaveBeenCalledTimes(1);
  });
});
