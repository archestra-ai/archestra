import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { NocturneLabel } from "./nocturne.query";
import { RatingCard } from "./rating-card";

vi.mock("sonner");

const PROPOSAL_ID = "6f1c1f9e-1a2b-4c3d-8e9f-0a1b2c3d4e5f";

const BAD: NocturneLabel = {
  label: "bad",
  feedback: "Too long",
  userId: "u-1",
  userName: "Alice",
  updatedAt: "2026-12-18T00:49:00.000Z",
};

function renderCard(label: NocturneLabel | null = null) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <RatingCard targetType="proposal" targetId={PROPOSAL_ID} label={label} />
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
    // Spying again on a spied method keeps its earlier calls.
    put.mockClear();
  });

  const sent = () =>
    put.mock.calls.map((call: unknown[]) => {
      const { label, feedback } = (
        call[0] as { body: { label: string; feedback: string } }
      ).body;
      return [label, feedback];
    });

  it("saves Bad on the click, without feedback, and opens the field for it", async () => {
    renderCard();
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Bad" }));

    expect(
      await screen.findByLabelText("What is wrong? (optional)"),
    ).toHaveFocus();
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(sent()).toEqual([["bad", ""]]);
  });

  it("saves the feedback when the field is left, once", async () => {
    renderCard(BAD);
    const field = screen.getByLabelText("What is wrong? (optional)");
    expect(field).toHaveValue("Too long");
    // Opened on an item rated before, it does not take the cursor.
    expect(field).not.toHaveFocus();

    fireEvent.change(field, { target: { value: "Repeats a rule we have " } });
    fireEvent.blur(field);
    await waitFor(() =>
      expect(sent()).toEqual([["bad", "Repeats a rule we have"]]),
    );
    fireEvent.blur(field);
    expect(await screen.findByText("Saved")).toBeVisible();
    expect(sent()).toHaveLength(1);
  });

  it("saves what was typed when the page is left", async () => {
    const { unmount } = renderCard(BAD);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Wrong file" },
    });
    unmount();

    await waitFor(() => expect(sent()).toEqual([["bad", "Wrong file"]]));
  });

  it("keeps the text and goes back to the saved rating when a save fails", async () => {
    put.mockResolvedValue({
      data: undefined,
      error: { error: { message: "Down", type: "api_internal_server_error" } },
    } as never);
    renderCard(BAD);
    fireEvent.change(screen.getByRole("textbox"), {
      target: { value: "Wrong file" },
    });

    fireEvent.click(screen.getByRole("button", { name: "Good" }));
    await waitFor(() => expect(sent()).toContainEqual(["good", "Wrong file"]));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Bad" })).toHaveAttribute(
        "aria-pressed",
        "true",
      ),
    );
    expect(screen.getByRole("textbox")).toHaveValue("Wrong file");
    expect(screen.queryByText("Saved")).toBeNull();
  });
});
