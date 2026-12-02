import { describe, expect, test } from "vitest";
import { AzureBlobProvider } from "./azure-blob-provider";

function accountKeyProvider(endpoint: string | null) {
  return new AzureBlobProvider({
    config: {
      type: "azure_blob",
      accountName: "finopsexports",
      container: "cost-exports",
      keyPrefix: "",
      endpoint,
      authMethod: "account_key",
      tenantId: null,
      clientId: null,
    },
    credentials: { accountKey: "a2V5" },
  });
}

/** An error as the Azure SDK throws it: a `RestError` with a socket code. */
function restError(message: string, extra: Record<string, unknown>) {
  return Object.assign(new Error(message), { name: "RestError", ...extra });
}

describe("AzureBlobProvider.describeError", () => {
  test("an unknown host is described like the other provider types, by what decides the host", () => {
    const unknownHost = restError("getaddrinfo ENOTFOUND", {
      code: "ENOTFOUND",
    });

    expect(accountKeyProvider(null).describeError(unknownHost)).toBe(
      "Could not find finopsexports.blob.core.windows.net. Check the storage account name.",
    );
    expect(
      accountKeyProvider("http://azurite.internal:10000").describeError(
        unknownHost,
      ),
    ).toBe(
      "Could not find azurite.internal:10000. Check the endpoint's host name.",
    );
  });

  test("a store that does not answer, and an https endpoint on a plain HTTP port, are named by host", () => {
    const timeout = restError("connect ETIMEDOUT 10.0.0.5:10000", {
      code: "ETIMEDOUT",
    });
    const wrongProtocol = restError(
      "write EPROTO 405D2C21F4770000:error:0A0000C6:SSL routines:tls_get_more_records:packet length too long:../deps/openssl/openssl/ssl/record/methods/tls_common.c:660:\n",
      { code: "EPROTO" },
    );

    expect(
      accountKeyProvider("http://azurite.internal:10000").describeError(
        timeout,
      ),
    ).toBe(
      "Could not reach azurite.internal:10000: it did not answer in time. Check the endpoint, and that the server is allowed to connect to it.",
    );
    expect(
      accountKeyProvider("https://azurite.internal:10000").describeError(
        wrongProtocol,
      ),
    ).toBe(
      "Could not open a secure connection to azurite.internal:10000: it did not answer as an HTTPS server. If it serves plain HTTP, start the endpoint with http://.",
    );
  });

  test("a server that answers, but is not Azure Blob Storage, is named as that", () => {
    // No `x-ms-error-code`: the SDK has a status and a body, and no code.
    const notAzure = restError("Unauthenticated", { statusCode: 401 });

    expect(
      accountKeyProvider("http://127.0.0.1:9000").describeError(notAzure),
    ).toBe(
      "127.0.0.1:9000 answered (HTTP 401), but not as Azure Blob Storage. Check the endpoint.",
    );
  });

  test("an answer from Azure keeps its own explanation", () => {
    const missing = restError("The specified container does not exist.", {
      statusCode: 404,
      code: "ContainerNotFound",
      details: { errorCode: "ContainerNotFound" },
    });

    expect(accountKeyProvider(null).describeError(missing)).toBe(
      'Container "cost-exports" does not exist in storage account "finopsexports".',
    );
  });
});

describe("AzureBlobProvider", () => {
  test("object locations never carry the SAS token", () => {
    const provider = new AzureBlobProvider({
      config: {
        type: "azure_blob",
        accountName: "finopsexports",
        container: "cost-exports",
        keyPrefix: "archestra",
        endpoint: null,
        authMethod: "sas_token",
        tenantId: null,
        clientId: null,
      },
      credentials: { sasToken: "sv=2026-04-06&sp=cwd&sig=secret" },
    });

    const location = (
      provider as unknown as { locationOf: (key: string) => string }
    ).locationOf("archestra/file.csv");

    expect(location).toBe(
      "https://finopsexports.blob.core.windows.net/cost-exports/archestra/file.csv",
    );
  });

  test("an Entra sign-in error keeps only the AADSTS reason", () => {
    const provider = new AzureBlobProvider({
      config: {
        type: "azure_blob",
        accountName: "finopsexports",
        container: "cost-exports",
        keyPrefix: "",
        endpoint: null,
        authMethod: "service_principal",
        tenantId: "tenant",
        clientId: "client",
      },
      credentials: { clientSecret: "x" },
    });
    const error = Object.assign(
      new Error(
        "unauthorized_client: Error(s): 700016 - Timestamp: 2026-11-11 - Description: AADSTS700016: Application with identifier 'client' was not found in the directory. Trace ID: abc Correlation ID: def",
      ),
      { name: "AuthenticationRequiredError" },
    );

    expect(provider.describeError(error)).toBe(
      "Microsoft Entra sign-in failed: AADSTS700016: Application with identifier 'client' was not found in the directory.",
    );
  });
});
