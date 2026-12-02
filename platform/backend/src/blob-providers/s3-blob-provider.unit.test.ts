import { S3Client } from "@aws-sdk/client-s3";
import { describe, expect, test, vi } from "vitest";
import { S3BlobProvider } from "./s3-blob-provider";

function provider(endpoint: string | null) {
  return new S3BlobProvider({
    config: {
      type: "s3",
      bucket: "finops-exports",
      region: "eu-west-1",
      keyPrefix: "",
      endpoint,
      forcePathStyle: true,
      authMethod: "access_key",
      roleArn: null,
      externalId: null,
    },
    credentials: {
      accessKeyId: "id",
      secretAccessKey: "secret",
      sessionToken: undefined,
    },
  });
}

describe("S3BlobProvider.describeError", () => {
  test("a store that does not answer is named by host, without the SDK's timeout text", () => {
    // The AWS SDK's own connection timeout: a name, no socket code.
    const timeout = Object.assign(
      new Error(
        "@smithy/node-http-handler - the request socket did not establish a connection with the server within the configured timeout of 10000 ms.",
      ),
      { name: "TimeoutError" },
    );

    expect(provider("http://127.0.0.1:9/b").describeError(timeout)).toBe(
      "Could not reach 127.0.0.1:9: it did not answer in time. Check the endpoint, and that the server is allowed to connect to it.",
    );
  });

  test("a refused connection and an unknown host say which, and what decides the host", () => {
    const refused = new Error("connect ECONNREFUSED 10.0.0.5:9000", {
      cause: Object.assign(new Error("connect"), { code: "ECONNREFUSED" }),
    });
    const unknownHost = Object.assign(
      new Error("getaddrinfo ENOTFOUND minio.internal"),
      { code: "ENOTFOUND" },
    );

    expect(provider("https://minio.internal:9000").describeError(refused)).toBe(
      "Could not reach minio.internal:9000: the connection was refused. Check the endpoint and its port.",
    );
    expect(
      provider("https://minio.internal:9000").describeError(unknownHost),
    ).toBe(
      "Could not find minio.internal:9000. Check the endpoint's host name.",
    );
    // Without an endpoint the host comes from the region: nothing was typed
    // that could have a wrong host name.
    expect(provider(null).describeError(unknownHost)).toBe(
      "Could not find s3.eu-west-1.amazonaws.com. Check the region.",
    );
  });

  test("an https endpoint on a plain HTTP port says so, without the OpenSSL text", () => {
    const wrongProtocol = Object.assign(
      new Error(
        "write EPROTO 405D2C21F4770000:error:0A0000C6:SSL routines:tls_get_more_records:packet length too long:../deps/openssl/openssl/ssl/record/methods/tls_common.c:660:\n",
      ),
      { code: "EPROTO" },
    );

    expect(
      provider("https://127.0.0.1:9000").describeError(wrongProtocol),
    ).toBe(
      "Could not open a secure connection to 127.0.0.1:9000: it did not answer as an HTTPS server. If it serves plain HTTP, start the endpoint with http://.",
    );
  });

  test("a certificate the server does not accept says why", () => {
    const selfSigned = Object.assign(new Error("self-signed certificate"), {
      code: "DEPTH_ZERO_SELF_SIGNED_CERT",
    });
    const otherHost = Object.assign(
      new Error("Hostname/IP does not match certificate's altnames"),
      { code: "ERR_TLS_CERT_ALTNAME_INVALID" },
    );

    expect(
      provider("https://minio.internal:9000").describeError(selfSigned),
    ).toBe(
      "Could not open a secure connection to minio.internal:9000: the certificate presented by the storage endpoint has an untrusted issuer.",
    );
    expect(
      provider("https://minio.internal:9000").describeError(otherHost),
    ).toBe(
      "Could not open a secure connection to minio.internal:9000: its TLS certificate was issued for another host name. Check the endpoint.",
    );
  });

  test("a server that answers, but is not an S3 store, is named as that", () => {
    // What the SDK throws for a JSON body where it expects S3's XML.
    const notS3 = Object.assign(
      new Error(
        "char '{' is not expected.:1:1\n  Deserialization error: to see the raw response, inspect the hidden field {error}.$response on this object.",
      ),
      { $metadata: { httpStatusCode: 401 }, $response: { statusCode: 401 } },
    );
    // An empty body: Smithy returns an Unknown error with the HTTP status in metadata.
    const noBody = Object.assign(new Error("UnknownError"), {
      name: "Unknown",
      $metadata: { httpStatusCode: 403 },
    });

    expect(provider("http://127.0.0.1:9000").describeError(notS3)).toBe(
      "127.0.0.1:9000 answered (HTTP 401), but not as an S3-compatible store. Check the endpoint.",
    );
    expect(provider("http://127.0.0.1:9000").describeError(noBody)).toBe(
      "127.0.0.1:9000 answered (HTTP 403), but not as an S3-compatible store. Check the endpoint.",
    );
  });

  test("a store that connects and then stays silent is not called unreachable", () => {
    const silent = Object.assign(
      new Error(
        "@smithy/node-http-handler - [ERROR] a request has exceeded the configured 30000 ms requestTimeout.",
      ),
      { name: "TimeoutError", code: "ETIMEDOUT" },
    );

    expect(provider("http://minio.internal:9000").describeError(silent)).toBe(
      "minio.internal:9000 accepted the connection but did not answer in time. Try again, and check the endpoint if it keeps happening.",
    );
  });

  test("bounds a connection check even when the SDK never settles and aborts the outstanding request", async () => {
    const send = vi
      .spyOn(S3Client.prototype, "send")
      .mockImplementation(() => new Promise(() => {}));
    vi.useFakeTimers();
    try {
      const store = provider("http://minio.internal:9000");
      const message = store
        .testConnection()
        .catch((error) => store.describeError(error));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(await message).toContain("did not finish in time");
      expect(send).toHaveBeenCalledTimes(1);
      expect(send).toHaveBeenCalledWith(expect.anything(), {
        abortSignal: expect.objectContaining({ aborted: true }),
      });
    } finally {
      vi.useRealTimers();
      send.mockRestore();
    }
  });

  test("an error code that is not a socket code is passed on as it is", () => {
    // "constructor" is a key every object inherits; it names no failure.
    const odd = Object.assign(new Error("Something else failed\nwith detail"), {
      name: "OddError",
      code: "constructor",
    });

    expect(provider(null).describeError(odd)).toBe(
      "OddError: Something else failed",
    );
    expect(provider(null).describeError(new Error("Plain failure"))).toBe(
      "Plain failure",
    );
  });

  test("an answer from the store keeps its own explanation", () => {
    const missing = Object.assign(new Error("The bucket does not exist"), {
      name: "NoSuchBucket",
    });

    expect(provider("http://127.0.0.1:9000").describeError(missing)).toBe(
      'Bucket "finops-exports" does not exist at http://127.0.0.1:9000.',
    );
  });
});
