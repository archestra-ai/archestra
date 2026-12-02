import { describe, expect, test } from "vitest";
import { describeConnectionFailure } from "./connection-failure";

/** What Node's fetch throws: the wrapper, with the system error as its cause. */
function fetchFailed(cause?: unknown): TypeError {
  return new TypeError("fetch failed", { cause });
}

describe("describeConnectionFailure", () => {
  test("reads the system error behind fetch's wrapper", () => {
    expect(
      describeConnectionFailure(
        fetchFailed(
          Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:1"), {
            code: "ECONNREFUSED",
          }),
        ),
      ),
    ).toBe("nothing answered at that address");
    expect(
      describeConnectionFailure(
        fetchFailed(
          Object.assign(new Error("getaddrinfo ENOTFOUND nowhere.invalid"), {
            code: "ENOTFOUND",
          }),
        ),
      ),
    ).toBe("the host name could not be found");
  });

  test("reads a cause nested in an aggregate (a host with several addresses)", () => {
    const aggregate = new AggregateError([
      Object.assign(new Error("connect ECONNREFUSED ::1:1"), {
        code: "ECONNREFUSED",
      }),
    ]);
    expect(describeConnectionFailure(fetchFailed(aggregate))).toBe(
      "nothing answered at that address",
    );
  });

  test("a timeout is not reported as a refused connection", () => {
    expect(
      describeConnectionFailure(
        new DOMException("The operation timed out", "TimeoutError"),
      ),
    ).toBe("the server did not answer in time");
  });

  test("falls back to a plain sentence when only the wrapper text is left", () => {
    // A caller that kept `error.message` and dropped the cause.
    expect(describeConnectionFailure(new Error("fetch failed"))).toBe(
      "the server did not answer",
    );
    expect(describeConnectionFailure("fetch failed")).toBe(
      "the server did not answer",
    );
  });

  test("an answer from the server is not a connection failure", () => {
    expect(
      describeConnectionFailure(new Error("Failed to fetch models: 401")),
    ).toBeNull();
    expect(describeConnectionFailure(undefined)).toBeNull();
  });
});
