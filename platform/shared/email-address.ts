/**
 * The length limits of an email address a mail server will accept (RFC 5321):
 * 254 characters in all, 64 before the `@`. Format checks stay with the
 * callers; this is the part they did not have.
 */

/** Why an address is too long to deliver to, as a sentence, or null. */
export function getEmailLengthProblem(email: string): string | null {
  const address = email.trim();
  if (address.length > EMAIL_ADDRESS_MAX_LENGTH) {
    return `Email address must be at most ${EMAIL_ADDRESS_MAX_LENGTH} characters`;
  }
  const at = address.lastIndexOf("@");
  if (at > EMAIL_LOCAL_PART_MAX_LENGTH) {
    return `The part before the @ must be at most ${EMAIL_LOCAL_PART_MAX_LENGTH} characters`;
  }
  return null;
}

const EMAIL_ADDRESS_MAX_LENGTH = 254;
const EMAIL_LOCAL_PART_MAX_LENGTH = 64;
