/**
 * The format rules for a network egress policy's allowlists, shared by the API
 * schema and the forms so both refuse the same entries with the same words,
 * and a form can say which entry is wrong at the field instead of after a
 * failed save.
 */

/** A list field's text as its entries: one per line or comma, blanks dropped. */
export function splitNetworkPolicyList(text: string): string[] {
  return text
    .split(/\r?\n|,/)
    .map((entry) => entry.trim())
    .filter(Boolean);
}

/**
 * Whether `value` is an IPv4 or IPv6 CIDR a Kubernetes NetworkPolicy accepts:
 * canonical octets (no leading zeros) and an in-range prefix.
 */
export function isValidCidr(value: string): boolean {
  const [address, prefixRaw, ...rest] = value.split("/");
  if (!address || !prefixRaw || rest.length > 0 || !/^\d+$/.test(prefixRaw)) {
    return false;
  }

  const prefix = Number(prefixRaw);
  if (address.includes(":")) {
    return prefix >= 0 && prefix <= 128 && isValidIpv6(address);
  }

  return prefix >= 0 && prefix <= 32 && isValidIpv4(address);
}

/**
 * A domain or a `*.` wildcard domain, as an allowlist takes it. Exported as a
 * pattern because the API schema publishes it in the OpenAPI document.
 */
export const NETWORK_POLICY_DOMAIN_PATTERN =
  /^(\*\.)?[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** The sentence for an entry that is not a CIDR. */
export function describeInvalidCidr(value: string): string {
  return `"${value}" is not a CIDR range. Use one such as 203.0.113.0/24 or 2001:db8::/32.`;
}

/** The sentence for an entry that is not a domain. */
export function describeInvalidNetworkPolicyDomain(value: string): string {
  return `"${value}" is not a domain. Use one such as api.example.com or *.example.com.`;
}

/**
 * What is wrong with a list of allowed CIDRs, as one sentence that names the
 * entry, or null. The first problem only: the reader fixes one entry at a time.
 * Letter case does not count for a repeat: an IPv6 range reads the same in
 * either.
 */
export function findAllowedCidrsProblem(
  entries: readonly string[],
): string | null {
  const invalid = entries.find((entry) => !isValidCidr(entry));
  if (invalid !== undefined) return describeInvalidCidr(invalid);
  return describeRepeatedEntry(entries.map((entry) => entry.toLowerCase()));
}

/** As {@link findAllowedCidrsProblem}, for allowed domains (case does not count). */
export function findAllowedDomainsProblem(
  entries: readonly string[],
): string | null {
  const invalid = entries.find(
    (entry) =>
      entry.length > DOMAIN_MAX_LENGTH ||
      !NETWORK_POLICY_DOMAIN_PATTERN.test(entry),
  );
  if (invalid !== undefined) return describeInvalidNetworkPolicyDomain(invalid);
  return describeRepeatedEntry(entries.map((entry) => entry.toLowerCase()));
}

// === Internal helpers ===

/** The longest name DNS allows. */
const DOMAIN_MAX_LENGTH = 253;

function describeRepeatedEntry(entries: readonly string[]): string | null {
  const repeated = entries.find(
    (entry, index) => entries.indexOf(entry) !== index,
  );
  return repeated === undefined
    ? null
    : `"${repeated}" is listed more than once.`;
}

function isValidIpv4(value: string): boolean {
  const parts = value.split(".");
  return (
    parts.length === 4 &&
    parts.every((part) => {
      if (!/^\d+$/.test(part)) return false;
      const number = Number(part);
      return number >= 0 && number <= 255 && String(number) === part;
    })
  );
}

function isValidIpv6(value: string): boolean {
  if (value === "::") {
    return true;
  }

  if (!/^[0-9a-f:]+$/i.test(value) || value.includes(":::")) {
    return false;
  }

  const doubleColonCount = value.split("::").length - 1;
  if (doubleColonCount > 1) {
    return false;
  }

  const groups = value
    .split("::")
    .flatMap((part) => (part.length === 0 ? [] : part.split(":")));
  return (
    groups.length <= (doubleColonCount === 1 ? 7 : 8) &&
    groups.length >= (doubleColonCount === 1 ? 1 : 8) &&
    groups.every((group) => /^[0-9a-f]{1,4}$/i.test(group))
  );
}
