import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import type { LinkedApiKey } from "@/lib/llm-models.query";
import { ModelSourceKeys } from "./model-source-keys";

const keys = (count: number): LinkedApiKey[] =>
  Array.from({ length: count }, (_, index) => ({
    id: `key-${index + 1}`,
    name: `Key ${index + 1}`,
    provider: "vllm",
    scope: "personal",
    isSystem: false,
  }));

describe("the keys in a model's Source column", () => {
  it("shows every key while they fit: one extra key is not folded into '+1 more'", () => {
    render(<ModelSourceKeys apiKeys={keys(3)} />);

    expect(screen.getByText("Key 1")).toBeVisible();
    expect(screen.getByText("Key 3")).toBeVisible();
    expect(screen.queryByText(/more$/)).not.toBeInTheDocument();
  });

  it("folds a long list into one chip that names the rest on focus", async () => {
    // Fourteen keys of one provider used to make the row about 350 px tall.
    const user = userEvent.setup();
    render(<ModelSourceKeys apiKeys={keys(14)} />);

    expect(screen.getByText("Key 1")).toBeVisible();
    expect(screen.getByText("Key 2")).toBeVisible();
    expect(screen.queryByText("Key 3")).not.toBeInTheDocument();
    const more = screen.getByText("+12 more");

    await user.tab();
    expect(more.closest("[tabindex]")).toHaveFocus();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Key 3");
    expect(tooltip).toHaveTextContent("Key 14");
  });

  it("stops naming keys in the tooltip after fifteen and counts the rest", async () => {
    const user = userEvent.setup();
    render(<ModelSourceKeys apiKeys={keys(30)} />);

    await user.tab();
    const tooltip = await screen.findByRole("tooltip");
    expect(tooltip).toHaveTextContent("Key 17");
    expect(tooltip).not.toHaveTextContent("Key 18");
    expect(tooltip).toHaveTextContent("and 13 more");
  });
});
