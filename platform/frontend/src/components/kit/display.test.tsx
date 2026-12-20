import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Avatar } from "./avatar";
import { IconStack } from "./icon-stack";
import { Kbd } from "./kbd";
import { Meter, Progress } from "./progress";
import { ShareBar } from "./share-bar";
import { Skeleton, Spinner } from "./skeleton";
import { Stat, StatGrid } from "./stat";
import { Step, Stepper, Steps } from "./steps";

// The kit's small read-only parts: what they say to a screen reader.

describe("Skeleton and Spinner", () => {
  it("hides the placeholder and names the spinner", () => {
    const { container } = render(
      <>
        <Skeleton className="h-4 w-24" />
        <Spinner label="Scanning repository" />
      </>,
    );
    expect(container.querySelector("[data-slot=skeleton]")).toHaveAttribute(
      "aria-hidden",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Scanning repository");
  });
});

describe("Stat", () => {
  it("pairs each label with its value, and dashes a pending one", () => {
    render(
      <StatGrid>
        <Stat label="Expected spend" value="$12.40" note="a day" />
        <Stat label="Quality" value="" pending />
      </StatGrid>,
    );
    expect(screen.getByText("Expected spend").tagName).toBe("DT");
    expect(screen.getByText("$12.40").tagName).toBe("DD");
    expect(screen.getByLabelText("Not known yet")).toHaveTextContent("–");
  });
});

describe("Progress and Meter", () => {
  it("reports progress and clamps the share", () => {
    const { container } = render(
      <>
        <Progress value={3} max={10} aria-label="Sessions toward a plan" />
        <Meter value={140} />
      </>,
    );
    const bar = screen.getByRole("progressbar", {
      name: "Sessions toward a plan",
    });
    expect(bar).toHaveAttribute("aria-valuenow", "3");
    expect(screen.getByText("100%")).toBeInTheDocument();
    expect(container.querySelector("[data-slot=meter]")).toBeInTheDocument();
  });
});

describe("IconStack", () => {
  it("names every item once and folds the rest into +n", () => {
    render(
      <IconStack
        max={2}
        items={["OpenAI", "Anthropic", "Gemini", "Mistral"].map((label) => ({
          key: label,
          label,
          icon: <svg />,
        }))}
      />,
    );
    expect(
      screen.getByText("OpenAI, Anthropic, Gemini, Mistral"),
    ).toBeInTheDocument();
    expect(screen.getByText("+2")).toBeInTheDocument();
  });

  it("shows the last icon rather than +1", () => {
    render(
      <IconStack
        max={2}
        items={["A", "B", "C"].map((label) => ({
          key: label,
          label,
          icon: <svg />,
        }))}
      />,
    );
    expect(screen.queryByText("+1")).not.toBeInTheDocument();
  });
});

describe("Kbd and Avatar", () => {
  it("renders keys and an avatar's fallback", () => {
    render(
      <>
        <Kbd>⌘</Kbd>
        <Avatar alt="octocat" fallback="OC" />
      </>,
    );
    expect(screen.getByText("⌘").tagName).toBe("KBD");
    expect(screen.getByText("OC")).toBeInTheDocument();
  });
});

describe("ShareBar", () => {
  it("says each row's split in words and keeps a legend", () => {
    render(
      <ShareBar
        series={[
          { key: "fast", label: "Fast", color: "var(--chart-1)" },
          { key: "smart", label: "Smart", color: "var(--chart-3)" },
        ]}
        rows={[{ name: "Sessions", shares: [3, 1] }]}
      />,
    );
    expect(screen.getByText("Fast 75%, Smart 25%")).toBeInTheDocument();
    const legend = screen.getByRole("list", { name: "Legend" });
    expect(legend).toHaveTextContent("Fast");
    expect(legend).toHaveTextContent("Smart");
  });
});

describe("Steps and Stepper", () => {
  it("numbers steps and marks the current one", () => {
    render(
      <>
        <Steps>
          <Step number={1} title="Endpoint" done />
          <Step number={2} title="Authentication" />
        </Steps>
        <Stepper steps={["Organization", "GitHub App", "Access"]} current={1} />
      </>,
    );
    expect(
      screen.getByText("Step 1, done:", { exact: false }),
    ).toBeInTheDocument();
    const current = screen.getByText("GitHub App").closest("li");
    expect(current).toHaveAttribute("aria-current", "step");
  });
});
