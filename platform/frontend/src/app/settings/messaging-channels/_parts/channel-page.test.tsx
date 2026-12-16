import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChannelPage } from "./channel-page";

function renderPage(isLoading: boolean) {
  return render(
    <ChannelPage
      providerLabel="Slack"
      docsUrl={null}
      setupDone={false}
      isLoading={isLoading}
      steps={<div>step content</div>}
    >
      <div>section after setup</div>
    </ChannelPage>,
  );
}

describe("ChannelPage", () => {
  it("draws neither the steps nor the later sections while loading", () => {
    renderPage(true);

    expect(screen.getByText("Setup")).toBeInTheDocument();
    expect(screen.queryByText("step content")).not.toBeInTheDocument();
    expect(screen.queryByText("section after setup")).not.toBeInTheDocument();
  });

  it("draws the steps and the later sections once loaded", () => {
    renderPage(false);

    expect(screen.getByText("step content")).toBeInTheDocument();
    expect(screen.getByText("section after setup")).toBeInTheDocument();
  });
});
