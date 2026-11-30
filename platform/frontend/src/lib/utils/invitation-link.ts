/**
 * The link an invited person opens to create their account. Built in one
 * place so the link copied again from the Users page is the link the invite
 * dialog showed.
 *
 * The sign-up form is prefilled with the email and with a name read from it
 * ("ada.lovelace@…" suggests "Ada Lovelace"), which the person can change.
 */
export function buildInvitationLink(params: {
  invitationId: string;
  email: string;
}): string {
  const query = new URLSearchParams({
    invitationId: params.invitationId,
    email: params.email,
    name: suggestNameFromEmail(params.email),
  });
  return `${window.location.origin}/auth/sign-up-with-invitation?${query.toString()}`;
}

function suggestNameFromEmail(email: string): string {
  return email
    .split("@")[0]
    .split(".")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
    .join(" ");
}
