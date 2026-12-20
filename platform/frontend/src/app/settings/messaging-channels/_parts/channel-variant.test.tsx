import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { MessageSquare } from "lucide-react";
import { describe, expect, it, vi } from "vitest";
import { ChannelVariantProvider } from "./channel-variant.context";
import { ModeTile } from "./mode-tile";
import { SetupSection } from "./setup-section";
import { SetupStep } from "./setup-step";

function inKit(node: React.ReactNode) {
  return render(
    <ChannelVariantProvider variant="kit">{node}</ChannelVariantProvider>,
  );
}

describe("channel parts in the kit", () => {
  it("folds completed setup to its heading until shown", async () => {
    const user = userEvent.setup();
    inKit(
      <SetupSection
        allStepsCompleted
        isLoading={false}
        providerLabel="Slack"
        docsUrl={null}
        collapseWhenDone
      >
        <SetupStep title="Connect Slack" description="Install the app" done />
      </SetupSection>,
    );
    expect(screen.getByText("Completed")).toBeVisible();
    expect(screen.queryByText("Connect Slack")).toBeNull();
    await user.click(screen.getByRole("button", { name: "Show setup" }));
    expect(screen.getByText("Connect Slack")).toBeVisible();
    expect(screen.getByLabelText("Done")).toBeInTheDocument();
  });

  it("runs a step's action, and its done action once done", async () => {
    const user = userEvent.setup();
    const onAction = vi.fn();
    const onDoneAction = vi.fn();
    const { rerender } = inKit(
      <SetupStep
        title="Connect"
        description="Add the bot"
        done={false}
        ctaLabel="Set up"
        onAction={onAction}
        doneActionLabel="Reconfigure"
        onDoneAction={onDoneAction}
      />,
    );
    expect(screen.getByLabelText("Not done")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Set up" }));
    expect(onAction).toHaveBeenCalled();

    rerender(
      <ChannelVariantProvider variant="kit">
        <SetupStep
          title="Connect"
          description="Add the bot"
          done
          ctaLabel="Set up"
          onAction={onAction}
          doneActionLabel="Reconfigure"
          onDoneAction={onDoneAction}
        />
      </ChannelVariantProvider>,
    );
    await user.click(screen.getByRole("button", { name: "Reconfigure" }));
    expect(onDoneAction).toHaveBeenCalled();
  });

  it("marks the chosen mode", () => {
    inKit(
      <ModeTile
        icon={MessageSquare}
        title="WebSocket"
        description="No public URL"
        selected
        onSelect={() => {}}
      />,
    );
    expect(screen.getByRole("button", { name: /WebSocket/ })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });
});
