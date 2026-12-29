import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { CodeBlock, CopyButton } from "./copy-button";

const copy = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("@/lib/clipboard", () => ({ copyToClipboard: copy }));
vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

describe("CopyButton", () => {
  it("copies fetched text and nothing when the fetch gives none", async () => {
    copy.mockClear();
    render(
      <>
        <CopyButton label="Copy key" read={async () => "sk-123"} />
        <CopyButton label="Copy missing" read={async () => null} />
      </>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Copy key" }));
    expect(copy).toHaveBeenCalledWith("sk-123");
    await userEvent.click(screen.getByRole("button", { name: "Copy missing" }));
    expect(copy).toHaveBeenCalledTimes(1);
  });
});

describe("CodeBlock", () => {
  it("masks a secret until revealed and always copies the real code", async () => {
    copy.mockClear();
    render(
      <CodeBlock
        label="command"
        code="curl -H 'Authorization: sk-123'"
        secret={{ masked: "curl -H 'Authorization: sk-•••'" }}
      />,
    );
    expect(
      screen.getByText("curl -H 'Authorization: sk-•••'"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Show secrets" }));
    expect(
      screen.getByText("curl -H 'Authorization: sk-123'"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Copy command" }));
    expect(copy).toHaveBeenCalledWith("curl -H 'Authorization: sk-123'");
  });

  it("offers Retry when making the code failed", async () => {
    const onRetry = vi.fn();
    render(
      <CodeBlock
        code=""
        error="Couldn't generate the command"
        onRetry={onRetry}
      />,
    );
    expect(
      screen.queryByRole("button", { name: "Copy" }),
    ).not.toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});
