import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConnectionsList } from "./connections-list";

function renderAdds(reason: string | null) {
  const run = vi.fn();
  render(
    <ConnectionsList
      noun="installation"
      rows={[]}
      adds={[{ label: "Install for me", reason, run }]}
      adding={null}
      emptyText={null}
      busy={false}
      selectable={false}
      bulkLabel="Uninstall"
      onBulkRemove={vi.fn()}
    />,
  );
  return run;
}

describe("ConnectionsList add row", () => {
  it("adds when nothing stands in the way", async () => {
    const run = renderAdds(null);
    await userEvent.click(
      screen.getByRole("button", { name: "Install for me" }),
    );
    expect(run).toHaveBeenCalledOnce();
  });

  it("starts nothing while the server cannot be installed", async () => {
    const run = renderAdds("Self-hosted servers need Kubernetes");
    const add = screen.getByRole("button", { name: "Install for me" });
    expect(add).toHaveAttribute("aria-disabled", "true");
    await userEvent.click(add);
    expect(run).not.toHaveBeenCalled();
  });
});
