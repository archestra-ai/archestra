import { E2eTestId } from "@archestra/shared";
import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { AddServiceAccountDialog } from "./add-service-account-dialog";

global.ResizeObserver = class ResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
};
Element.prototype.scrollIntoView = vi.fn();

describe("AddServiceAccountDialog", () => {
  it("explains that the shared key is used as a static key or an on-behalf-of fallback", () => {
    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={[]}
        canAddOrg
        onConfirm={() => {}}
      />,
    );

    expect(screen.getByText(/This connection is shared/i)).toBeInTheDocument();
    expect(screen.getByText("Static key")).toBeInTheDocument();
    expect(screen.getByText("Fallback")).toBeInTheDocument();
  });

  it("describes local shared targets as installations, not service accounts", () => {
    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={[]}
        canAddOrg
        resourceKind="installation"
        onConfirm={() => {}}
      />,
    );

    expect(
      screen.getByRole("heading", { name: "Add a shared installation" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("Who should own this installation?"),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(/This connection is shared/i),
    ).not.toBeInTheDocument();
  });

  it("confirms an organization service account (the default when org is allowed)", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={[{ id: "team-1", name: "Engineering" }]}
        canAddOrg
        onConfirm={onConfirm}
      />,
    );

    await user.click(
      screen.getByTestId(E2eTestId.AddServiceAccountConfirmButton),
    );

    expect(onConfirm).toHaveBeenCalledWith({ type: "org" });
  });

  it("confirms the specific team the user selects", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();

    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={[
          { id: "team-1", name: "Engineering" },
          { id: "team-2", name: "Sales" },
        ]}
        canAddOrg={false}
        onConfirm={onConfirm}
      />,
    );

    await user.click(screen.getByRole("combobox", { name: "Team" }));
    await user.click(screen.getByRole("option", { name: /^Sales/ }));
    await user.click(
      screen.getByTestId(E2eTestId.AddServiceAccountConfirmButton),
    );

    expect(onConfirm).toHaveBeenCalledWith({ type: "team", teamId: "team-2" });
  });

  it("picks a team owner from a searchable team picker when the organization is also offered", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const teams = Array.from({ length: 150 }, (_, i) => ({
      id: `team-${i + 1}`,
      name: `Team ${String(i + 1).padStart(3, "0")}`,
    }));

    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={teams}
        canAddOrg
        onConfirm={onConfirm}
      />,
    );

    // Two owner cards, not one card per team.
    expect(screen.getAllByRole("radio")).toHaveLength(2);
    await user.click(
      screen.getByTestId(E2eTestId.ManageCredentialsAddToTeamOption),
    );
    await user.click(screen.getByRole("combobox", { name: "Team" }));
    await user.type(
      screen.getByRole("combobox", { name: "Search teams" }),
      "Team 150",
    );
    await user.click(screen.getByRole("option", { name: /^Team 150/ }));
    await user.click(
      screen.getByTestId(E2eTestId.AddServiceAccountConfirmButton),
    );

    expect(onConfirm).toHaveBeenCalledWith({
      type: "team",
      teamId: "team-150",
    });
  });

  it("disables confirmation when there is no team or organization to add", () => {
    render(
      <AddServiceAccountDialog
        open
        onOpenChange={() => {}}
        availableTeams={[]}
        canAddOrg={false}
        onConfirm={() => {}}
      />,
    );

    expect(
      screen.getByTestId(E2eTestId.AddServiceAccountConfirmButton),
    ).toBeDisabled();
  });
});
