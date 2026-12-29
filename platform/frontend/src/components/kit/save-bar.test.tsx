import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { SaveBar } from "./save-bar";

function renderPage(props: { problem?: string; changes?: string[] } = {}) {
  const onSave = vi.fn();
  render(
    <>
      <input aria-label="Name" />
      <textarea aria-label="Notes" />
      <button
        type="button"
        role="combobox"
        aria-expanded="false"
        aria-label="Add a model"
      >
        Add a model
      </button>
      <button type="button">Edit budget</button>
      <div role="dialog">
        <input aria-label="Search people" />
      </div>
      <SaveBar
        changes={props.changes ?? ["Name"]}
        problem={props.problem}
        onDiscard={() => {}}
        onSave={onSave}
      />
    </>,
  );
  return onSave;
}

describe("SaveBar", () => {
  it("saves on Enter in a text field of the page", () => {
    const onSave = renderPage();
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    expect(onSave).toHaveBeenCalledOnce();
  });

  it("leaves Enter alone in a textarea and in an open dialog", () => {
    const onSave = renderPage();
    fireEvent.keyDown(screen.getByLabelText("Notes"), { key: "Enter" });
    fireEvent.keyDown(screen.getByLabelText("Search people"), {
      key: "Enter",
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("saves on Enter after a pick, with focus on the page or a closed picker", () => {
    const onSave = renderPage();
    fireEvent.keyDown(document.body, { key: "Enter" });
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Add a model" }), {
      key: "Enter",
    });
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("leaves Enter to a focused button", () => {
    const onSave = renderPage();
    fireEvent.keyDown(screen.getByRole("button", { name: "Edit budget" }), {
      key: "Enter",
    });
    expect(onSave).not.toHaveBeenCalled();
  });

  it("does not save on Enter when nothing changed", () => {
    const unchanged = renderPage({ changes: [] });
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    expect(unchanged).not.toHaveBeenCalled();
  });

  it("does not save on Enter while the changes cannot be saved", () => {
    const blocked = renderPage({ problem: "Choose at least one model." });
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    expect(blocked).not.toHaveBeenCalled();
  });
});

describe("SaveBar on a New page", () => {
  it("is always there, with Cancel and the create action, and Enter creates", () => {
    const onCreate = vi.fn();
    render(
      <>
        <input aria-label="Name" />
        <SaveBar
          create={{ label: "Create key", cancelHref: "/keys" }}
          onSave={onCreate}
        />
      </>,
    );
    expect(
      screen.getByRole("link", { name: "Cancel" }).getAttribute("href"),
    ).toBe("/keys");
    fireEvent.click(screen.getByRole("button", { name: "Create key" }));
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "Enter" });
    expect(onCreate).toHaveBeenCalledTimes(2);
  });
});
