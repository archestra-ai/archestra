import { getRedirectUriProblem } from "@archestra/shared/oauth";
import { SafeUrlSchema } from "@better-auth/core/utils/redirect-uri";
import { describe, expect, test } from "vitest";

/**
 * The authorization endpoint validates a request's `redirect_uri` with the
 * provider's schema. A client must only be able to save a URI that passes it,
 * so the rule the API and the form apply has to refuse everything it refuses.
 */
describe("getRedirectUriProblem", () => {
  const cases = [
    "https://app.example.com/callback",
    "https://app.example.com:8443/cb?x=1",
    "http://localhost:53682/callback",
    "http://127.0.0.1/callback",
    "http://127.0.0.2:8080/callback",
    "http://[::1]:9000/callback",
    "http://tenant.localhost/callback",
    "com.example.app:/oauth2redirect",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "http://example.com/callback",
    "http://0.0.0.0/callback",
    "http://192.168.1.10/callback",
    "javascript:alert(1)",
    "JavaScript:alert(1)",
    "data:text/html,<script>alert(1)</script>",
    "vbscript:msgbox(1)",
    "https://app.example.com/callback#fragment",
    "https://app.example.com/callback#",
    "not a url",
    "/relative/path",
    "example.com/callback",
    "",
  ];

  test.each(cases)("agrees with the authorization endpoint on %j", (uri) => {
    const accepted = getRedirectUriProblem(uri) === null;

    expect(accepted).toBe(SafeUrlSchema.safeParse(uri).success);
  });

  test("also refuses a user name or password, which the endpoint never matches", () => {
    expect(getRedirectUriProblem("https://user:pw@app.example.com/cb")).toBe(
      "A redirect URI cannot contain a user name or password",
    );
  });

  test("says what to change", () => {
    expect(getRedirectUriProblem("javascript:alert(1)")).toBe(
      "A redirect URI cannot start with javascript:",
    );
    expect(getRedirectUriProblem("not a url")).toBe(
      "Enter a full URL, such as https://app.example.com/callback",
    );
    expect(getRedirectUriProblem("http://example.com/cb")).toBe(
      "Use https://. Plain http:// is accepted only for localhost and 127.0.0.1",
    );
    expect(getRedirectUriProblem("https://a.example/cb#x")).toBe(
      "A redirect URI cannot contain a # part",
    );
  });
});
