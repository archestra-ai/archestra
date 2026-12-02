import { describe, expect, test } from "vitest";
import { GcsBlobProvider } from "./gcs-blob-provider";

function provider() {
  return new GcsBlobProvider({
    config: {
      type: "gcs",
      bucket: "finops-exports",
      keyPrefix: "",
      authMethod: "application_default",
    },
    credentials: null,
  });
}

describe("GcsBlobProvider.describeError", () => {
  test("a store that could not be reached is named by host, and no setting is blamed for a fixed address", () => {
    const timeout = Object.assign(
      new Error("request to https://storage.googleapis.com/upload failed"),
      { cause: Object.assign(new Error("connect"), { code: "ETIMEDOUT" }) },
    );
    const unknownHost = Object.assign(
      new Error("getaddrinfo ENOTFOUND storage.googleapis.com"),
      { code: "ENOTFOUND" },
    );

    expect(provider().describeError(timeout)).toBe(
      "Could not reach storage.googleapis.com: it did not answer in time. Check that the server is allowed to connect to it.",
    );
    expect(provider().describeError(unknownHost)).toBe(
      "Could not find storage.googleapis.com. Check that the server can look up host names.",
    );
  });

  test("an answer from Google keeps its own explanation", () => {
    const missing = Object.assign(new Error("Not Found"), {
      response: { status: 404, data: { error: { message: "Not Found" } } },
    });

    expect(provider().describeError(missing)).toBe(
      'Bucket "finops-exports" was not found. Check the bucket name.',
    );
  });
});
