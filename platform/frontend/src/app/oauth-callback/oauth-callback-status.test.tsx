import { fireEvent, render, screen } from "@testing-library/react";
import { OAuthCallbackStatus } from "./oauth-callback-status";

describe("OAuthCallbackStatus", () => {
  it("shows the provider error and returns through the supplied action", () => {
    const onAction = vi.fn();

    render(
      <OAuthCallbackStatus
        status="error"
        errorTitle="OAuth authentication failed"
        errorDescription="The authorization request was declined."
        actionLabel="Go Back"
        onAction={onAction}
      />,
    );

    expect(screen.getByText("Connection Not Completed")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The authorization request was declined.",
    );

    fireEvent.click(screen.getByRole("button", { name: "Go Back" }));
    expect(onAction).toHaveBeenCalledOnce();
  });
});
