import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";
import { Notice } from "./notice";

describe("Notice", () => {
  it("interrupts for a warning and shows its title, body and action", () => {
    render(
      <Notice
        tone="warning"
        title="Copilot needs reconnecting"
        action={<Button size="sm">Reconnect</Button>}
      >
        Sign in again to continue.
      </Notice>,
    );
    const notice = screen.getByRole("alert");
    expect(notice).toHaveTextContent("Copilot needs reconnecting");
    expect(notice).toHaveTextContent("Sign in again to continue.");
    expect(screen.getByRole("button", { name: "Reconnect" })).toBeVisible();
  });

  it("waits its turn for information", () => {
    render(<Notice tone="info">Each signed-in user pays.</Notice>);
    expect(screen.getByRole("status")).toHaveTextContent(
      "Each signed-in user pays.",
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});
