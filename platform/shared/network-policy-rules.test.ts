import { describe, expect, it, test } from "vitest";
import {
  findAllowedCidrsProblem,
  findAllowedDomainsProblem,
  isValidCidr,
  splitNetworkPolicyList,
} from "./network-policy-rules";

describe("isValidCidr", () => {
  test.each([
    "10.0.0.0/8",
    "203.0.113.7/32",
    "0.0.0.0/0",
    "2001:db8::/32",
    "fd00::/8",
    "::/0",
  ])("accepts %s", (cidr) => {
    expect(isValidCidr(cidr)).toBe(true);
  });

  test.each([
    "10.0.0.0",
    "10.0.0.0/33",
    "10.0.0.0/8/8",
    "010.0.0.0/8",
    "256.0.0.0/8",
    "2001:db8::/129",
    "2001:db8:::/32",
    "api.example.com/32",
    "10.0.0.0/x",
  ])("rejects %s", (cidr) => {
    expect(isValidCidr(cidr)).toBe(false);
  });
});

describe("splitNetworkPolicyList", () => {
  it("takes one entry per line or comma and drops blanks and outer spaces", () => {
    expect(
      splitNetworkPolicyList(" 10.0.0.0/8 \r\n\n192.168.0.0/16, fd00::/8,\n"),
    ).toEqual(["10.0.0.0/8", "192.168.0.0/16", "fd00::/8"]);
  });
});

describe("findAllowedCidrsProblem", () => {
  it("accepts a list of distinct CIDRs, and an empty list", () => {
    expect(findAllowedCidrsProblem([])).toBeNull();
    expect(findAllowedCidrsProblem(["10.0.0.0/8", "2001:db8::/32"])).toBeNull();
  });

  it("names the first entry that is not a CIDR", () => {
    expect(
      findAllowedCidrsProblem(["10.0.0.0/8", "999.1.1.1/33", "not-a-cidr"]),
    ).toBe(
      '"999.1.1.1/33" is not a CIDR range. Use one such as 203.0.113.0/24 or 2001:db8::/32.',
    );
  });

  it("names an entry given twice once every entry is a CIDR", () => {
    expect(
      findAllowedCidrsProblem(["10.0.0.0/8", "172.16.0.0/12", "10.0.0.0/8"]),
    ).toBe('"10.0.0.0/8" is listed more than once.');
  });

  it("treats an IPv6 range written in another letter case as the same entry", () => {
    expect(findAllowedCidrsProblem(["2001:DB8::/32", "2001:db8::/32"])).toBe(
      '"2001:db8::/32" is listed more than once.',
    );
    expect(
      findAllowedCidrsProblem(["2001:db8::/32", "2001:db9::/32"]),
    ).toBeNull();
  });
});

describe("findAllowedDomainsProblem", () => {
  it("accepts domains and wildcard domains", () => {
    expect(
      findAllowedDomainsProblem(["api.example.com", "*.registry.example.com"]),
    ).toBeNull();
  });

  it("names an entry that is not a domain, such as a URL or a bare word", () => {
    expect(findAllowedDomainsProblem(["https://api.example.com"])).toBe(
      '"https://api.example.com" is not a domain. Use one such as api.example.com or *.example.com.',
    );
    expect(findAllowedDomainsProblem(["localhost"])).toMatch(/^"localhost" is/);
    // Longer than a DNS name may be (253 characters).
    const tooLong = `${Array(4).fill("a".repeat(63)).join(".")}.com`;
    expect(findAllowedDomainsProblem([tooLong])).toMatch(/is not a domain/);
  });

  it("treats two spellings of one domain as the same entry", () => {
    expect(
      findAllowedDomainsProblem(["API.example.com", "api.example.com"]),
    ).toBe('"api.example.com" is listed more than once.');
  });
});
