import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { Select, type SelectOption } from "./select";

beforeAll(() => {
  global.ResizeObserver = class ResizeObserver {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as typeof ResizeObserver;
  Element.prototype.scrollIntoView = () => {};
});

const OPTIONS: SelectOption[] = [
  { value: "opus", label: "Claude Opus", group: "Anthropic" },
  {
    value: "sonnet",
    label: "Claude Sonnet",
    description: "Fast",
    group: "Anthropic",
  },
  { value: "gpt", label: "GPT-5", group: "OpenAI", keywords: ["chatgpt"] },
  { value: "o3", label: "o3", group: "OpenAI", disabled: true },
];

function Single({
  options = OPTIONS,
  onChange = () => {},
  searchable,
}: {
  options?: SelectOption[];
  onChange?: (value: string) => void;
  searchable?: boolean;
}) {
  const [value, setValue] = useState<string | null>(null);
  return (
    <Select
      aria-label="Model"
      placeholder="Pick a model"
      options={options}
      searchable={searchable}
      value={value}
      onValueChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

describe("Select", () => {
  it("opens a listbox with group headings and shows the placeholder", async () => {
    const user = userEvent.setup();
    render(<Single />);
    const trigger = screen.getByRole("combobox", { name: "Model" });
    expect(trigger).toHaveTextContent("Pick a model");
    expect(trigger).toHaveAttribute("aria-expanded", "false");

    await user.click(trigger);

    expect(trigger).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(screen.getByText("Anthropic")).toBeInTheDocument();
    expect(screen.getByText("OpenAI")).toBeInTheDocument();
    expect(screen.getAllByRole("option")).toHaveLength(4);
  });

  it("filters by label, description and keywords when searchable", async () => {
    const user = userEvent.setup();
    render(<Single searchable />);
    await user.click(screen.getByRole("combobox", { name: "Model" }));
    const search = screen.getByPlaceholderText("Search…");

    await user.type(search, "claude fast");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "Claude SonnetFast",
    ]);

    await user.clear(search);
    await user.type(search, "chatgpt");
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      "GPT-5",
    ]);

    await user.clear(search);
    await user.type(search, "zzz");
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No results found.")).toBeInTheDocument();
  });

  it("turns search on past the threshold only", async () => {
    const user = userEvent.setup();
    const many = Array.from({ length: 8 }, (_, i) => ({
      value: `v${i}`,
      label: `Option ${i}`,
    }));
    const { unmount } = render(<Single options={many} />);
    await user.click(screen.getByRole("combobox", { name: "Model" }));
    expect(screen.getByPlaceholderText("Search…")).toBeInTheDocument();
    unmount();

    render(<Single />);
    await user.click(screen.getByRole("combobox", { name: "Model" }));
    expect(screen.queryByPlaceholderText("Search…")).not.toBeInTheDocument();
  });

  it("selects on click, closes, and shows the label in the trigger", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Single onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Model" });
    await user.click(trigger);
    await user.click(screen.getByRole("option", { name: /GPT-5/ }));

    expect(onChange).toHaveBeenCalledWith("gpt");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("GPT-5");
  });

  it("does not pick disabled options", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Single onChange={onChange} />);
    await user.click(screen.getByRole("combobox", { name: "Model" }));
    fireEvent.click(screen.getByRole("option", { name: /o3/ }));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("selects with the keyboard: arrow to open, arrows to move, Enter to pick", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Single onChange={onChange} />);
    const trigger = screen.getByRole("combobox", { name: "Model" });
    trigger.focus();

    await user.keyboard("{ArrowDown}");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await user.keyboard("{ArrowDown}{Enter}");

    expect(onChange).toHaveBeenCalledWith("sonnet");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(trigger).toHaveTextContent("Claude Sonnet");
  });

  it("jumps by typing and picks with Space when there is no search", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(<Single onChange={onChange} />);
    screen.getByRole("combobox", { name: "Model" }).focus();
    await user.keyboard("{ArrowDown}");
    await user.keyboard("g");
    await new Promise((resolve) => setTimeout(resolve, 550));
    await user.keyboard(" ");
    expect(onChange).toHaveBeenCalledWith("gpt");
  });

  it("toggles several values and stays open when multiple", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Multi() {
      const [value, setValue] = useState<string[]>(["opus"]);
      return (
        <Select
          multiple
          aria-label="Models"
          options={OPTIONS}
          value={value}
          onValueChange={(next) => {
            setValue(next);
            onChange(next);
          }}
        />
      );
    }
    render(<Multi />);
    const trigger = screen.getByRole("combobox", { name: "Models" });
    await user.click(trigger);
    expect(screen.getByRole("listbox")).toHaveAttribute(
      "aria-multiselectable",
      "true",
    );
    await user.click(screen.getByRole("option", { name: /GPT-5/ }));
    expect(onChange).toHaveBeenLastCalledWith(["opus", "gpt"]);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(screen.getByRole("option", { name: /GPT-5/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await user.click(screen.getByRole("option", { name: /Claude Opus/ }));
    expect(onChange).toHaveBeenLastCalledWith(["gpt"]);
    expect(trigger).toHaveTextContent("GPT-5");
  });

  it("hands the query to the caller and shows loading for async search", async () => {
    const user = userEvent.setup();
    const onSearchChange = vi.fn();
    const { rerender } = render(
      <Select
        aria-label="User"
        options={[]}
        loading
        value={null}
        onValueChange={() => {}}
        onSearchChange={onSearchChange}
      />,
    );
    await user.click(screen.getByRole("combobox", { name: "User" }));
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    await user.type(screen.getByPlaceholderText("Search…"), "ad");
    expect(onSearchChange).toHaveBeenLastCalledWith("ad");

    rerender(
      <Select
        aria-label="User"
        options={[{ value: "u1", label: "Grace Hopper" }]}
        value={null}
        onValueChange={() => {}}
        onSearchChange={onSearchChange}
      />,
    );
    // Shown as given: the caller already searched.
    expect(screen.getByRole("option", { name: "Grace Hopper" })).toBeVisible();
  });

  it("offers a typed value that isn't listed, and shows it once picked", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    function Custom() {
      const [value, setValue] = useState<string | null>(null);
      return (
        <Select
          aria-label="Model"
          allowCustom
          options={[{ value: "gpt-5", label: "gpt-5", badge: "Not synced" }]}
          value={value}
          onValueChange={(next) => {
            setValue(next);
            onChange(next);
          }}
        />
      );
    }
    render(<Custom />);
    await user.click(screen.getByRole("combobox", { name: "Model" }));
    expect(screen.getByText("Not synced")).toBeInTheDocument();
    await user.keyboard("gpt-5-mini");
    await user.click(screen.getByRole("option", { name: 'Use "gpt-5-mini"' }));
    expect(onChange).toHaveBeenCalledWith("gpt-5-mini");
    expect(screen.getByRole("combobox", { name: "Model" })).toHaveTextContent(
      "gpt-5-mini",
    );
  });
});
