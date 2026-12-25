import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { IdentityPoolClient } from "google-auth-library";
import { beforeEach, describe, expect, test, vi } from "vitest";
import {
  createGoogleGenAIClient,
  createVertexClientForLocation,
  getVertexGoogleAuthOptions,
  isVertexModelReachable,
  resolveVertexLocation,
} from "@/clients/gemini-client";
import config from "@/config";

const mockGoogleGenAI = vi.hoisted(() => vi.fn());

vi.mock("@google/genai", () => ({ GoogleGenAI: mockGoogleGenAI }));

/**
 * A single Vertex location cannot serve the whole Gemini catalog — the 3.x
 * generations are global-only, while Gemma MaaS and `gemini-embedding-001` are
 * regional-only — so these two functions decide where each model is addressed
 * and whether it can be offered at all.
 */
describe("Vertex AI location resolution", () => {
  beforeEach(() => {
    // The shared setup restores the pristine config after every test.
    config.llm.gemini.vertexAi.location = "us-central1";
    config.llm.gemini.vertexAi.allowGlobalEndpoint = false;
  });

  describe("with a pinned region and the global endpoint disallowed", () => {
    test("keeps every model on the configured region", () => {
      expect(resolveVertexLocation("gemini-2.5-pro")).toBe("us-central1");
      // Routing a global-only model to the region would 404, but sending it to
      // `global` unasked would move traffic out of the pinned region; the model
      // is dropped from the catalog instead.
      expect(resolveVertexLocation("gemini-3.5-flash")).toBe("us-central1");
    });

    test("reports global-only models as unreachable", () => {
      expect(isVertexModelReachable("gemini-3.5-flash")).toBe(false);
      expect(isVertexModelReachable("gemini-nano-banana-2.1")).toBe(false);
      expect(resolveVertexLocation("gemini-nano-banana-2.1")).toBe(
        "us-central1",
      );
      expect(isVertexModelReachable("gemini-embedding-2")).toBe(false);
      expect(isVertexModelReachable("gemini-2.5-pro")).toBe(true);
      expect(isVertexModelReachable("gemini-embedding-001")).toBe(true);
      expect(isVertexModelReachable("gemma-4-26b-a4b-it-maas")).toBe(true);
    });
  });

  describe("with a pinned region and the global endpoint allowed", () => {
    beforeEach(() => {
      config.llm.gemini.vertexAi.allowGlobalEndpoint = true;
    });

    test("sends only global-only models to the global endpoint", () => {
      expect(resolveVertexLocation("gemini-3.5-flash")).toBe("global");
      expect(resolveVertexLocation("gemini-nano-banana-2.1")).toBe("global");
      expect(resolveVertexLocation("gemini-embedding-2")).toBe("global");
      // Everything the region can serve stays in the region, so enabling the
      // fallback does not relocate traffic that had no need to move.
      expect(resolveVertexLocation("gemini-2.5-pro")).toBe("us-central1");
      expect(resolveVertexLocation("gemini-embedding-001")).toBe("us-central1");
      expect(resolveVertexLocation("gemma-4-26b-a4b-it-maas")).toBe(
        "us-central1",
      );
    });

    test("reports every model as reachable", () => {
      expect(isVertexModelReachable("gemini-3.5-flash")).toBe(true);
      expect(isVertexModelReachable("gemini-2.5-pro")).toBe(true);
    });
  });

  describe("with the configured location already global", () => {
    beforeEach(() => {
      config.llm.gemini.vertexAi.location = "global";
    });

    test("addresses everything globally without needing the opt-in", () => {
      expect(resolveVertexLocation("gemini-3.5-flash")).toBe("global");
      expect(resolveVertexLocation("gemini-2.5-pro")).toBe("global");
      expect(isVertexModelReachable("gemini-3.5-flash")).toBe(true);
    });
  });

  describe("with a multi-region location", () => {
    test.each(["eu", "us"])(
      "serves global-only models from %s without the global endpoint",
      (location) => {
        config.llm.gemini.vertexAi.location = location;
        // The multi-region endpoints serve the global-only generations, so
        // they stay in the configured multi-region for data residency.
        expect(isVertexModelReachable("gemini-3.5-flash")).toBe(true);
        expect(isVertexModelReachable("gemini-embedding-2")).toBe(true);
        expect(resolveVertexLocation("gemini-3.5-flash")).toBe(location);

        config.llm.gemini.vertexAi.allowGlobalEndpoint = true;
        expect(resolveVertexLocation("gemini-3.5-flash")).toBe(location);
        expect(resolveVertexLocation("gemini-2.5-pro")).toBe(location);
      },
    );
  });

  test("falls back to the configured location when no model is given", () => {
    // Catalog-listing calls are not about one model.
    expect(resolveVertexLocation()).toBe("us-central1");
    expect(resolveVertexLocation(null)).toBe("us-central1");

    config.llm.gemini.vertexAi.allowGlobalEndpoint = true;
    expect(resolveVertexLocation()).toBe("us-central1");
  });
});

describe("GoogleGenAI credential configuration", () => {
  beforeEach(() => {
    mockGoogleGenAI.mockClear();
    config.llm.gemini.vertexAi.enabled = false;
  });

  test("configures a bearer credential as Google OAuth with its quota project", () => {
    createGoogleGenAIClient(
      "Bearer:oauth-access-token",
      "[GeminiOAuthTest]",
      "https://gemini.example.test",
      "gemini-2.5-pro",
      "caller-quota-project",
    );

    expect(mockGoogleGenAI).toHaveBeenCalledWith({
      googleAuthOptions: expect.objectContaining({
        authClient: expect.objectContaining({
          credentials: { access_token: "oauth-access-token" },
          quotaProjectId: "caller-quota-project",
        }),
      }),
      httpOptions: {
        baseUrl: "https://gemini.example.test",
        apiVersion: "v1beta",
        headers: { "x-goog-user-project": "caller-quota-project" },
      },
    });
  });

  test("keeps API-key client configuration unchanged", () => {
    createGoogleGenAIClient(
      "gemini-api-key",
      "[GeminiApiKeyTest]",
      "https://gemini.example.test",
    );

    expect(mockGoogleGenAI).toHaveBeenCalledWith({
      apiKey: "gemini-api-key",
      httpOptions: {
        baseUrl: "https://gemini.example.test",
        apiVersion: "v1beta",
      },
    });
  });
});

describe("Vertex AI endpoint host", () => {
  beforeEach(() => {
    mockGoogleGenAI.mockClear();
    config.llm.gemini.vertexAi.project = "test-project";
    config.llm.gemini.vertexAi.credentialsFile = "";
  });

  test.each([
    ["eu", "https://aiplatform.eu.rep.googleapis.com/"],
    ["us", "https://aiplatform.us.rep.googleapis.com/"],
  ])("addresses the %s multi-region at its own host", (location, baseUrl) => {
    createVertexClientForLocation(location, "[GeminiTest]", null, {
      "x-test": "1",
    });

    expect(mockGoogleGenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        location,
        httpOptions: { baseUrl, headers: { "x-test": "1" } },
      }),
    );
  });

  test("leaves the host of a single region to the SDK", () => {
    createVertexClientForLocation("europe-west4", "[GeminiTest]");

    expect(mockGoogleGenAI.mock.calls[0][0]).not.toHaveProperty("httpOptions");
  });
});

describe("a connection's own Vertex AI settings", () => {
  const WORKLOAD_IDENTITY_PROVIDER =
    "projects/123456789/locations/global/workloadIdentityPools/aks-pool/providers/aks-provider";

  beforeEach(() => {
    mockGoogleGenAI.mockClear();
    config.llm.gemini.vertexAi.enabled = true;
    config.llm.gemini.vertexAi.project = "deployment-project";
    config.llm.gemini.vertexAi.location = "us-central1";
    config.llm.gemini.vertexAi.allowGlobalEndpoint = false;
    config.llm.gemini.vertexAi.credentialsFile = "";
    config.llm.gemini.vertexAi.workloadIdentityTokenFile =
      "/var/run/secrets/azure/tokens/azure-identity-token";
  });

  test("uses the deployment's project, location and credentials when it names none", () => {
    config.llm.gemini.vertexAi.credentialsFile = "/secrets/key.json";

    createGoogleGenAIClient(undefined, "[GeminiTest]", null, "gemini-2.5-pro");

    expect(mockGoogleGenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        vertexai: true,
        project: "deployment-project",
        location: "us-central1",
        googleAuthOptions: {
          projectId: "deployment-project",
          keyFilename: "/secrets/key.json",
        },
      }),
    );
  });

  test("runs in the connection's project and location on the deployment's credentials", () => {
    createGoogleGenAIClient(
      undefined,
      "[GeminiTest]",
      null,
      "gemini-2.5-pro",
      undefined,
      undefined,
      { project: "second-project", location: "europe-west4" },
    );

    expect(mockGoogleGenAI).toHaveBeenCalledWith(
      expect.objectContaining({
        project: "second-project",
        location: "europe-west4",
        googleAuthOptions: { projectId: "second-project" },
      }),
    );
  });

  test("resolves global-only models against the connection's location", () => {
    expect(
      resolveVertexLocation("gemini-3.5-flash", { location: "global" }),
    ).toBe("global");
    expect(isVertexModelReachable("gemini-3.5-flash", { location: "eu" })).toBe(
      true,
    );
    // The deployment's own pinned region still leaves it out.
    expect(isVertexModelReachable("gemini-3.5-flash")).toBe(false);
  });

  test("signs in through Workload Identity Federation with the deployment's token file", () => {
    const options = getVertexGoogleAuthOptions({
      project: "second-project",
      workloadIdentityProvider: WORKLOAD_IDENTITY_PROVIDER,
      serviceAccount: "vertex@second-project.iam.gserviceaccount.com",
    });

    expect(options.projectId).toBe("second-project");
    expect(options).not.toHaveProperty("keyFilename");
    const client = options.authClient as IdentityPoolClient;
    expect(client).toBeInstanceOf(IdentityPoolClient);
    expect(client.getServiceAccountEmail()).toBe(
      "vertex@second-project.iam.gserviceaccount.com",
    );
  });

  test("reuses one federated client per provider and service account", () => {
    const first = getVertexGoogleAuthOptions({
      project: "project-a",
      workloadIdentityProvider: WORKLOAD_IDENTITY_PROVIDER,
    }).authClient;
    // A prefixed provider name is the same provider.
    const samePool = getVertexGoogleAuthOptions({
      project: "project-b",
      workloadIdentityProvider: `//iam.googleapis.com/${WORKLOAD_IDENTITY_PROVIDER}`,
    }).authClient;
    const impersonating = getVertexGoogleAuthOptions({
      project: "project-a",
      workloadIdentityProvider: WORKLOAD_IDENTITY_PROVIDER,
      serviceAccount: "vertex@project-a.iam.gserviceaccount.com",
    }).authClient;

    expect(samePool).toBe(first);
    expect(impersonating).not.toBe(first);
  });

  test("refuses federation when the deployment has no workload identity token", () => {
    config.llm.gemini.vertexAi.workloadIdentityTokenFile = "";

    expect(() =>
      getVertexGoogleAuthOptions({
        workloadIdentityProvider: WORKLOAD_IDENTITY_PROVIDER,
      }),
    ).toThrow("ARCHESTRA_GEMINI_VERTEX_AI_WORKLOAD_IDENTITY_TOKEN_FILE");
  });

  test("refuses a client with no project anywhere", () => {
    config.llm.gemini.vertexAi.project = "";

    expect(() =>
      createVertexClientForLocation("us-central1", "[GeminiTest]"),
    ).toThrow("no Google Cloud project is set");
    expect(() =>
      createVertexClientForLocation(
        "us-central1",
        "[GeminiTest]",
        null,
        undefined,
        { project: "second-project" },
      ),
    ).not.toThrow();
  });

  test("exchanges the token file's token with Google only, then impersonates", async () => {
    const tokenFile = join(mkdtempSync(join(tmpdir(), "vertex-wif-")), "token");
    writeFileSync(tokenFile, "projected-subject-token");
    config.llm.gemini.vertexAi.workloadIdentityTokenFile = tokenFile;

    const requests: Array<{ url: string; body: string }> = [];
    const fetchImplementation = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input instanceof Request ? input.url : input);
        requests.push({ url, body: String(init?.body ?? "") });
        const payload = url.startsWith("https://sts.googleapis.com/")
          ? {
              access_token: "federated-token",
              issued_token_type:
                "urn:ietf:params:oauth:token-type:access_token",
              token_type: "Bearer",
              expires_in: 3600,
            }
          : {
              accessToken: "service-account-token",
              expireTime: new Date(Date.now() + 3_600_000).toISOString(),
            };
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    );

    const { authClient } = getVertexGoogleAuthOptions({
      project: "second-project",
      workloadIdentityProvider:
        "projects/42/locations/global/workloadIdentityPools/exchange-pool/providers/exchange-provider",
      serviceAccount: "vertex@second-project.iam.gserviceaccount.com",
    });
    // Answer both hops locally: the impersonation call goes through the
    // client's own transporter, the token exchange through its STS client's.
    const federated = authClient as IdentityPoolClient & {
      stsCredential: IdentityPoolClient;
    };
    for (const transporter of [
      federated.transporter,
      federated.stsCredential.transporter,
    ]) {
      transporter.defaults.fetchImplementation = fetchImplementation as never;
    }
    const { token } = await (authClient as IdentityPoolClient).getAccessToken();

    expect(token).toBe("service-account-token");
    expect(requests.map((request) => request.url)).toEqual([
      "https://sts.googleapis.com/v1/token",
      "https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/vertex@second-project.iam.gserviceaccount.com:generateAccessToken",
    ]);
    const exchange = new URLSearchParams(requests[0].body);
    expect(exchange.get("subject_token")).toBe("projected-subject-token");
    expect(exchange.get("audience")).toBe(
      "//iam.googleapis.com/projects/42/locations/global/workloadIdentityPools/exchange-pool/providers/exchange-provider",
    );
    expect(exchange.get("subject_token_type")).toBe(
      "urn:ietf:params:oauth:token-type:jwt",
    );
  });
});
