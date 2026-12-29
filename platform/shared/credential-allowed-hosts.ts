/**
 * A host a credential may be sent to: a lowercase DNS name, or `*.` and a
 * name for any name under it. No scheme, port or path.
 */
export const CREDENTIAL_ALLOWED_HOST_PATTERN =
  /^(\*\.)?([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/;
