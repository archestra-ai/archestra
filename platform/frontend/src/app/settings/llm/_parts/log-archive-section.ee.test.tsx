import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { ArchiveStatus } from "./log-archive-section.ee";

describe("ArchiveStatus", () => {
  it("shows a failed run in one line, with the full error behind a toggle", async () => {
    const error =
      'canceling statement due to statement timeout\n\nFailed query: SELECT "interactions"."id" FROM "interactions"';
    render(
      <ArchiveStatus
        lastRunAt="2026-12-05T10:22:23.000Z"
        lastRunStatus="failed"
        lastRunError={error}
        archived={0}
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent(/The last run failed/);
    expect(screen.queryByText(/Failed query/)).not.toBeInTheDocument();

    await userEvent.click(
      screen.getByRole("button", { name: "Show error details" }),
    );
    expect(
      screen.getByText(/canceling statement due to statement timeout/).tagName,
    ).toBe("PRE");
  });
});
