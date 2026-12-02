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
});
