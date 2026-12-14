import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { RatingCard } from "./rating-card";

vi.mock("sonner");

const INSIGHT_ID = "6f1c1f9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

function renderCard() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <RatingCard targetType="insight" targetId={INSIGHT_ID} label={null} />
    </QueryClientProvider>,
  );
}

describe("RatingCard", () => {
  let put: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    put = vi.spyOn(archestraApiClient, "put").mockResolvedValue({
      data: {},
      error: undefined,
    } as never);
  });

  it("does not save Bad until feedback says what is wrong", async () => {
    renderCard();
    const save = screen.getByRole("button", { name: "Save" });

    fireEvent.click(screen.getByRole("button", { name: "Bad" }));
    expect(save).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Feedback"), {
      target: { value: "   " },
    });
    expect(save).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Feedback"), {
      target: { value: "It repeats a rule we already have" },
    });
    expect(save).toBeEnabled();
    fireEvent.click(save);

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          url: "/api/dreamer/labels",
          body: {
            targetType: "insight",
            targetId: INSIGHT_ID,
            label: "bad",
            feedback: "It repeats a rule we already have",
          },
        }),
      ),
    );
  });

  it("saves Good without feedback", async () => {
    renderCard();

    fireEvent.click(screen.getByRole("button", { name: "Good" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(put).toHaveBeenCalledWith(
        expect.objectContaining({
          body: expect.objectContaining({ label: "good", feedback: "" }),
        }),
      ),
    );
  });
});
