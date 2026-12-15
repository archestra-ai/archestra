import { getIP } from "@better-auth/core/utils/ip";
import { describe, expect, test } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";

/**
 * Better Auth stores the IP it resolves from the request on each new session,
 * and the Sessions card shows it. These pin which header that IP comes from.
 */
describe("session IP address", () => {
  test("takes the IP the auth routes resolved, not a multi-hop x-forwarded-for", () => {
    // Behind a load balancer `x-forwarded-for` lists every hop. Better Auth
    // refuses such a chain without trusted proxies, which left the session's
    // IP empty; in a test it would fall back to 127.0.0.1.
    const request = new Request("http://localhost/api/auth/sign-in/email", {
      headers: {
        "x-archestra-client-ip": "203.0.113.42",
        "x-forwarded-for": "203.0.113.42, 10.0.0.7",
      },
    });

    expect(getIP(request, betterAuth.options)).toBe("203.0.113.42");
  });

  test("still reads a single-hop x-forwarded-for when the route header is absent", () => {
    const request = new Request("http://localhost/api/auth/sign-in/email", {
      headers: { "x-forwarded-for": "198.51.100.7" },
    });

    expect(getIP(request, betterAuth.options)).toBe("198.51.100.7");
  });
});
