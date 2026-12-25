import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

const { emojiModuleLoaded } = vi.hoisted(() => ({
  emojiModuleLoaded: vi.fn(),
}));

vi.mock("@ferrucc-io/emoji-picker", () => {
  emojiModuleLoaded();

  const EmojiPicker = Object.assign(
    ({
      children,
      onEmojiSelect,
    }: {
      children: ReactNode;
      onEmojiSelect: (emoji: string) => void;
    }) => (
      <div>
        {children}
        <button type="button" onClick={() => onEmojiSelect("🎉")}>
          Party popper
        </button>
      </div>
    ),
    {
      Header: ({ children }: { children: ReactNode }) => <div>{children}</div>,
      Input: ({ placeholder }: { placeholder: string }) => (
        <input aria-label={placeholder} />
      ),
      Group: ({ children }: { children: ReactNode }) => <div>{children}</div>,
      List: () => null,
    },
  );

  return { EmojiPicker };
});

import { AgentIconPicker } from "./agent-icon-picker";

describe("AgentIconPicker", () => {
  it("loads the emoji picker on open and keeps emoji selection accessible", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();

    render(<AgentIconPicker value={null} onChange={onChange} />);

    expect(emojiModuleLoaded).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Choose icon" }));
    const emoji = await screen.findByRole("button", { name: "Party popper" });

    expect(emojiModuleLoaded).toHaveBeenCalledOnce();

    emoji.focus();
    await user.keyboard("{Enter}");

    expect(onChange).toHaveBeenCalledWith("🎉");
    await waitFor(() => expect(emoji).not.toBeInTheDocument());
  });

  it("says in place of the hint why an upload was refused, and accepts the next file", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<AgentIconPicker value={null} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Choose icon" }));
    await user.click(await screen.findByRole("tab", { name: /upload/i }));
    const input =
      document.querySelector<HTMLInputElement>('input[type="file"]');
    if (!input) throw new Error("The upload tab has no file input");

    fireEvent.change(input, {
      target: {
        files: [
          new File([new Uint8Array(700 * 1024)], "icon.png", {
            type: "image/png",
          }),
        ],
      },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "700.0 KB is too large. Max 512 KB.",
    );
    expect(
      screen.queryByText("PNG, JPG, SVG or GIF. Max 512 KB."),
    ).not.toBeInTheDocument();
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.change(input, {
      target: {
        files: [new File(["icon"], "icon.png", { type: "image/png" })],
      },
    });

    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("data:image/png;base64,aWNvbg=="),
    );
  });

  it("accepts dropped images through the same validation with a visible drag-over state", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<AgentIconPicker value={null} onChange={onChange} />);
    await user.click(screen.getByRole("button", { name: "Choose icon" }));
    await user.click(await screen.findByRole("tab", { name: /upload/i }));
    const dropArea = screen.getByText(
      "PNG, JPG, SVG or GIF. Max 512 KB.",
    ).parentElement;
    if (!dropArea) throw new Error("The upload tab has no drop area");

    fireEvent.dragEnter(dropArea, { dataTransfer: { types: ["Files"] } });
    expect(screen.getByText("Drop files to upload")).toBeInTheDocument();
    fireEvent.dragLeave(dropArea, { dataTransfer: { types: ["Files"] } });
    expect(screen.queryByText("Drop files to upload")).not.toBeInTheDocument();

    fireEvent.drop(dropArea, {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["not an image"], "icon.txt", { type: "text/plain" })],
      },
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Not an image file.",
    );
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.drop(dropArea, {
      dataTransfer: {
        types: ["Files"],
        files: [new File(["icon"], "icon.png", { type: "image/png" })],
      },
    });
    await waitFor(() =>
      expect(onChange).toHaveBeenCalledWith("data:image/png;base64,aWNvbg=="),
    );
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Choose image" }),
      ).not.toBeInTheDocument(),
    );
  });

  it("renders a built-in service logo value as its icon, not the raw token text", () => {
    render(
      <AgentIconPicker value="logo:github" onChange={vi.fn()} showLogos />,
    );

    const trigger = screen.getByRole("button", { name: "Change icon" });
    expect(trigger).not.toHaveTextContent("logo:github");
    expect(trigger.querySelector("svg > path")).not.toBeNull();
  });
});
