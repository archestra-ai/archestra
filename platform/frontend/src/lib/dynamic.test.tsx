import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useEffect, useState } from "react";
import { describe, expect, it } from "vitest";
import dynamic from "./dynamic";

describe("dynamic", () => {
  it("preserves child state and mount identity across parent rerenders after lazy resolution", async () => {
    let mounts = 0;
    let resolveLoader!: (mod: {
      default: (props: { label: string }) => React.JSX.Element;
    }) => void;

    function StatefulEditor({ label }: { label: string }) {
      const [draft, setDraft] = useState("initial");
      useEffect(() => {
        mounts += 1;
      }, []);
      return (
        <div>
          <span>{label}</span>
          <input
            aria-label="Draft"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
          />
        </div>
      );
    }

    const DynamicEditor = dynamic<{ label: string }>(
      () =>
        new Promise((resolve) => {
          resolveLoader = resolve;
        }),
      { loading: () => <div>Loading editor…</div> },
    );

    function Parent() {
      const [step, setStep] = useState(1);
      return (
        <div>
          <button type="button" onClick={() => setStep((s) => s + 1)}>
            Rerender parent ({step})
          </button>
          <DynamicEditor label={`Step ${step}`} />
        </div>
      );
    }

    const user = userEvent.setup();
    render(<Parent />);
    expect(screen.getByText("Loading editor…")).toBeVisible();

    resolveLoader({ default: StatefulEditor });
    const input = await screen.findByRole("textbox", { name: "Draft" });
    expect(mounts).toBe(1);

    await user.clear(input);
    await user.type(input, "unsaved user input");
    expect(input).toHaveValue("unsaved user input");

    // Parent rerender after `Resolved` has been cached must NOT switch wrapper
    // topology from `<Suspense><Lazy /></Suspense>` to `<Resolved />`.
    await user.click(
      screen.getByRole("button", { name: "Rerender parent (1)" }),
    );
    expect(screen.getByText("Step 2")).toBeVisible();
    expect(screen.getByRole("textbox", { name: "Draft" })).toHaveValue(
      "unsaved user input",
    );
    expect(mounts).toBe(1);
  });

  it("renders synchronously without fallback once preloaded before mount", async () => {
    const PreloadedView = dynamic<{ title: string }>(
      async () => ({
        default: ({ title }: { title: string }) => <p>{title}</p>,
      }),
      { loading: () => <div>Fallback</div> },
    );

    await PreloadedView.preload?.();
    render(<PreloadedView title="Ready immediately" />);

    expect(screen.getByText("Ready immediately")).toBeVisible();
    expect(screen.queryByText("Fallback")).toBeNull();
  });
});
