import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { LoadError } from "./load-error";

function apiError(type: string, message: string) {
  return new Error(message, { cause: { error: { type, message } } });
}

describe("LoadError", () => {
  it("blames the connection when the server never answered, and retries", async () => {
    const onRetry = vi.fn();
    render(
      <LoadError
        title="Couldn't load connections"
        error={new TypeError("Failed to fetch")}
        onRetry={onRetry}
      />,
    );
    expect(
      screen.getByText("Check your internet connection and try again."),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("says access is missing, without Retry, when the server refused", () => {
    render(
      <LoadError
        title="Couldn't load connections"
        error={apiError("api_authorization_error", "Forbidden")}
        onRetry={() => {}}
      />,
    );
    expect(
      screen.getByText(/You don't have access to this/),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).toBeNull();
  });

  it("fits inside a picker as a notice", () => {
    render(
      <LoadError
        variant="inline"
        title="Could not load recipients"
        onRetry={() => {}}
      />,
    );
    expect(screen.getByText("Could not load recipients")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
