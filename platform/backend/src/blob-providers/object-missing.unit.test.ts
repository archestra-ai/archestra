import { describe, expect, test } from "vitest";
import { AzureBlobProvider } from "./azure-blob-provider";
import { GcsBlobProvider } from "./gcs-blob-provider";
import { S3BlobProvider } from "./s3-blob-provider";

/**
 * A read whose object is gone (deleted, or expired by a lifecycle rule) is a
 * settled state the log archive shows as such; a missing bucket or a refused
 * identity is a setup problem it reports as an error. The errors below are
 * the shapes each SDK throws.
 */
describe("isObjectMissing", () => {
  test("S3: NoSuchKey only, not a missing bucket or a denied read", () => {
    const provider = new S3BlobProvider({
      config: {
        type: "s3",
        bucket: "archive",
        region: "us-east-1",
        keyPrefix: "",
        endpoint: null,
        forcePathStyle: false,
        authMethod: "default_chain",
        roleArn: null,
        externalId: null,
      },
      credentials: null,
    });
    const s3Error = (name: string) =>
      Object.assign(new Error(name), { name, Code: name });

    expect(provider.isObjectMissing(s3Error("NoSuchKey"))).toBe(true);
    expect(provider.isObjectMissing(s3Error("NoSuchBucket"))).toBe(false);
    expect(provider.isObjectMissing(s3Error("AccessDenied"))).toBe(false);
  });

  test("GCS: a 404 for the object, not for the bucket", () => {
    const provider = new GcsBlobProvider({
      config: {
        type: "gcs",
        bucket: "archive",
        keyPrefix: "",
        authMethod: "application_default",
      },
      credentials: null,
    });
    const gcsError = (status: number, message: string) =>
      Object.assign(new Error(message), {
        status,
        response: { status, data: { error: { message } } },
      });
    // A media read (`alt=media`, ArrayBuffer response) gets its error back as
    // plain-text bytes, with a generic error message: the shape seen live.
    const mediaReadError = (status: number, body: string) =>
      Object.assign(new Error(`Request failed with status code ${status}`), {
        status,
        response: { status, data: new TextEncoder().encode(body).buffer },
      });

    expect(
      provider.isObjectMissing(gcsError(404, "No such object: archive/a.gz")),
    ).toBe(true);
    expect(
      provider.isObjectMissing(
        mediaReadError(404, "No such object: archive/a.gz"),
      ),
    ).toBe(true);
    expect(
      provider.isObjectMissing(
        mediaReadError(404, "The specified bucket does not exist."),
      ),
    ).toBe(false);
    expect(
      provider.isObjectMissing(
        gcsError(404, "The specified bucket does not exist."),
      ),
    ).toBe(false);
    expect(provider.isObjectMissing(gcsError(403, "No such object"))).toBe(
      false,
    );
  });

  test("Azure: BlobNotFound, not a missing container", () => {
    const provider = new AzureBlobProvider({
      config: {
        type: "azure_blob",
        accountName: "archive",
        container: "logs",
        keyPrefix: "",
        endpoint: null,
        authMethod: "sas_token",
        tenantId: null,
        clientId: null,
      },
      credentials: { sasToken: "sv=2026-04-06&sp=rcwd&sig=test" },
    });
    const azureError = (errorCode: string) =>
      Object.assign(new Error(errorCode), { details: { errorCode } });

    expect(provider.isObjectMissing(azureError("BlobNotFound"))).toBe(true);
    expect(provider.isObjectMissing(azureError("ContainerNotFound"))).toBe(
      false,
    );
  });
});
