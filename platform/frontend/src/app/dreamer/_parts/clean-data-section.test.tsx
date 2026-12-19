import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { CleanDataSection } from "./clean-data-section";

vi.mock("sonner");

describe("CleanDataSection", () => {
  let post: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    post = vi
      .spyOn(archestraApiClient, "post")
      .mockImplementation((async () => ({
        data: { success: true },
        error: undefined,
      })) as never);
    render(
      <QueryClientProvider client={new QueryClient()}>
        <CleanDataSection />
      </QueryClientProvider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Clean data" }));
  });

  it("deletes only once the phrase is typed, and keeps the records", async () => {
    const confirm = screen.getByRole("button", {
      name: "Delete all runs data",
    });
    typePhrase("I am an engineer");
    expect(confirm).toBeDisabled();
    typePhrase("I am AI Engineer");
    fireEvent.click(confirm);
    await expectPosted({ records: false });
  });

  it("deletes the records too when ticked", async () => {
    fireEvent.click(
      screen.getByRole("checkbox", { name: "Delete records too" }),
    );
    typePhrase("I am AI Engineer");
    fireEvent.click(
      screen.getByRole("button", { name: "Delete all runs data" }),
    );
    await expectPosted({ records: true });
  });

  const expectPosted = (body: { records: boolean }) =>
    waitFor(() =>
      expect(post).toHaveBeenCalledWith({ url: "/api/dreamer/clean", body }),
    );
});

function typePhrase(value: string) {
  fireEvent.change(screen.getByLabelText(/^To confirm/), { target: { value } });
}
