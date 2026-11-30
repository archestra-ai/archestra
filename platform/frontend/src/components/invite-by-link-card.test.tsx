import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { authClient } from "@/lib/clients/auth/auth-client";
import { InviteByLinkCard } from "./invite-by-link-card";

vi.mock("sonner");
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/clients/auth/auth-client");
// The role picker loads the organization's roles; the email is under test.
vi.mock("@/components/ui/role-select", () => ({
  RoleSelect: ({
    id,
    "aria-describedby": ariaDescribedBy,
  }: {
    id?: string;
    "aria-describedby"?: string;
  }) => (
    <div id={id} aria-describedby={ariaDescribedBy}>
      Member
    </div>
  ),
}));

const inviteMember = vi.mocked(authClient.organization.inviteMember);

function renderCard() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <InviteByLinkCard organizationId="org-1" />
    </QueryClientProvider>,
  );
}

async function invite(email: string) {
  const user = userEvent.setup();
  const field = screen.getByLabelText("Email address");
  await user.clear(field);
  await user.type(field, email);
  await user.click(
    screen.getByRole("button", { name: "Generate invitation link" }),
  );
  return user;
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useHasPermissions).mockReturnValue({
    data: true,
    isPending: false,
  } as ReturnType<typeof useHasPermissions>);
});

describe("InviteByLinkCard", () => {
  it("places field descriptions directly beneath their labels and above controls", () => {
    renderCard();

    const emailLabel = screen.getByText("Email address");
    const emailDescription = screen.getByText(
      "The email of the person you want to invite",
    );
    const emailInput = screen.getByLabelText("Email address");

    expect(
      emailLabel.compareDocumentPosition(emailDescription) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      emailDescription.compareDocumentPosition(emailInput) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(emailInput).toHaveAccessibleDescription(
      "The email of the person you want to invite",
    );

    const roleLabel = screen.getByText("Roles");
    const roleDescription = screen.getByText(
      "The roles this person will have in your organization",
    );
    const roleControl = document.getElementById("role");
    expect(roleControl).not.toBeNull();
    expect(
      roleLabel.compareDocumentPosition(roleDescription) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(
      roleDescription.compareDocumentPosition(roleControl as Node) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(roleControl).toHaveAttribute("aria-describedby", "role-description");
  });

  it("says at the field that the email is already invited, with no toast and no link", async () => {
    inviteMember.mockResolvedValue({
      data: null,
      error: {
        code: "USER_IS_ALREADY_INVITED_TO_THIS_ORGANIZATION",
        message: "User is already invited to this organization",
      },
    } as never);
    renderCard();
    const user = await invite("ada@example.test");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This person already has a pending invitation. Copy its link from the Invitations tab.",
    );
    // A refusal used to be followed by "Invitation link generated".
    expect(toast.success).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("Invitation link")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Email address")).toHaveAttribute(
      "aria-invalid",
      "true",
    );

    // The message was about that email; a new one starts clean.
    await user.type(screen.getByLabelText("Email address"), "x");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("says at the field that the person is already a member", async () => {
    inviteMember.mockResolvedValue({
      data: null,
      error: {
        code: "USER_IS_ALREADY_A_MEMBER_OF_THIS_ORGANIZATION",
        message: "User is already a member of this organization",
      },
    } as never);
    renderCard();
    await invite("admin@example.test");

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "This person is already a member of the organization.",
    );
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("reports any other refusal once, as an error only", async () => {
    inviteMember.mockResolvedValue({
      data: null,
      error: { code: "SOMETHING_ELSE", message: "Invitations are paused" },
    } as never);
    renderCard();
    await invite("ada@example.test");

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Invitations are paused"),
    );
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.success).not.toHaveBeenCalled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("shows the link for the email as the server stored it", async () => {
    inviteMember.mockResolvedValue({
      data: { id: "invitation-1", email: "ada.lovelace@example.test" },
      error: null,
    } as never);
    renderCard();
    await invite("Ada.Lovelace@Example.Test");

    const link = await screen.findByLabelText("Invitation link");
    expect(link).toHaveValue(
      `${window.location.origin}/auth/sign-up-with-invitation?invitationId=invitation-1&email=ada.lovelace%40example.test&name=Ada+Lovelace`,
    );
    expect(
      screen.getByText(/Send this link to/).closest("p, div"),
    ).toHaveTextContent(
      "Send this link to ada.lovelace@example.test. They join with these roles: Member",
    );
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(toast.error).not.toHaveBeenCalled();
  });
});
