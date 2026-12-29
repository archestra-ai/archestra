import { describe, expect, it } from "vitest";
import { isLoopbackRedirect } from "./loopback-redirect";

describe("isLoopbackRedirect", () => {
  it("takes the program's address on this computer, with the result in its query", () => {
    expect(
      isLoopbackRedirect("http://127.0.0.1:53682/callback?code=abc&state=xyz"),
    ).toBe(true);
    expect(
      isLoopbackRedirect(
        "http://[::1]:53682/callback?error=access_denied&state=xyz",
      ),
    ).toBe(true);
  });

  it("refuses any other address", () => {
    for (const address of [
      "https://127.0.0.1:53682/callback",
      "http://localhost:53682/callback",
      "http://127.0.0.1/callback",
      "http://user:pass@127.0.0.1:53682/callback",
      "https://evil.example.com/callback",
      "javascript:alert(1)",
      "/connection",
      "not a url",
    ]) {
      expect(isLoopbackRedirect(address), address).toBe(false);
    }
  });
});
