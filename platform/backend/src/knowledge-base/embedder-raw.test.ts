import { EMBEDDING_BATCH_SIZE } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import db, { schema } from "@/database";
import { OrganizationModel } from "@/models";
import { describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { rawEmbedder } from "./embedder";
import { EmbeddingModelNotConfigured } from "./errors";

const BASE_URL = "https://embed.test/v1";
const SOURCE = "dreamer:embed" as const;
const SECRET = "what the person did in the session";
const DIMENSIONS = 4;
const server = useMswServer();

describe("rawEmbedder", () => {
  test("returns the vectors in input order", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "text-embedding-3-small",
    });
    const provider = serveEmbeddings((text) => vectorOf(text));

    const texts = ["b", "a", "c"];
    const vectors = await embedBatchRaw(org.id, texts, { source: SOURCE });

    expect(vectors).toEqual(texts.map((text) => vectorOf(text)));
    expect(provider.inputs).toEqual([texts]);
  });

  test("an all-zero vector is null at its index, the others keep theirs", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "text-embedding-3-small",
    });
    serveEmbeddings((text) =>
      text === "zero" ? [0, 0, 0, 0] : vectorOf(text),
    );

    const vectors = await embedBatchRaw(org.id, ["one", "zero", "two"], {
      source: SOURCE,
    });

    expect(vectors).toEqual([vectorOf("one"), null, vectorOf("two")]);
  });

  test("a provider failure gives null for the batch and one failed row", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "text-embedding-3-small",
    });
    server.use(
      http.post(`${BASE_URL}/embeddings`, () =>
        HttpResponse.json(
          { error: { message: SECRET } },
          { status: 400, headers: { "x-should-retry": "false" } },
        ),
      ),
    );

    const vectors = await embedBatchRaw(org.id, [SECRET, "x"], {
      source: SOURCE,
    });

    expect(vectors).toEqual([null, null]);
    const rows = await embedRows();
    expect(rows).toHaveLength(1);
    expect(rows[0].response).toHaveProperty("error");
    expect(JSON.stringify(rows)).not.toContain(SECRET);
  });

  test("puts the Nomic document prefix on the text sent to a nomic model", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "nomic-embed-text",
    });
    const provider = serveEmbeddings((text) => vectorOf(text));

    await embedBatchRaw(org.id, ["alpha"], { source: SOURCE });

    expect(provider.inputs).toEqual([["search_document: alpha"]]);
  });

  test("one interaction row per provider attempt, without the input text", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "text-embedding-3-small",
    });
    const provider = serveEmbeddings((text) => vectorOf(text));

    const texts = Array.from({ length: 150 }, (_, i) => `${SECRET} ${i}`);
    const vectors = await embedBatchRaw(org.id, texts, { source: SOURCE });

    expect(vectors.every((vector) => vector !== null)).toBe(true);
    expect(provider.inputs.map((batch) => batch.length)).toEqual([100, 50]);
    const rows = await embedRows();
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.inputTokens)).toEqual([10, 10]);
    expect(JSON.stringify(rows)).not.toContain(SECRET);
    expect(JSON.stringify(rows)).not.toContain("0.5");
  });

  test("one text past a full batch goes in a second call, in input order", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    await configureEmbedding({
      org,
      makeSecret,
      makeLlmProviderApiKey,
      model: "text-embedding-3-small",
    });
    const provider = serveEmbeddings((text) => vectorOf(text));

    const texts = Array.from({ length: 101 }, (_, i) => `entry ${i}`);
    const vectors = await embedBatchRaw(org.id, texts, { source: SOURCE });

    expect(provider.inputs.map((batch) => batch.length)).toEqual([100, 1]);
    expect(vectors).toEqual(texts.map((text) => vectorOf(text)));
  });

  test("a client that sends one request per text takes as many texts at once as it sends", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await makeOrganization();
    const batchSizeOf = async (
      provider: "openai" | "bedrock",
      model: string,
    ) => {
      await configureEmbedding({
        org,
        makeSecret,
        makeLlmProviderApiKey,
        model,
        provider,
      });
      return (await rawEmbedder(org.id, { source: SOURCE })).batchSize;
    };

    // Titan takes one text per InvokeModel call, eight calls at a time.
    expect(await batchSizeOf("bedrock", "amazon.titan-embed-image-v1")).toBe(8);
    expect(await batchSizeOf("bedrock", "amazon.titan-embed-text-v2:0")).toBe(
      8,
    );
    // Cohere Embed on Bedrock, like the OpenAI API, takes a batch per call.
    expect(await batchSizeOf("bedrock", "cohere.embed-v4:0")).toBe(
      EMBEDDING_BATCH_SIZE,
    );
    expect(await batchSizeOf("openai", "text-embedding-3-small")).toBe(
      EMBEDDING_BATCH_SIZE,
    );
  });

  test("throws a typed error when no embedding model is configured", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();

    await expect(
      embedBatchRaw(org.id, ["a"], { source: SOURCE }),
    ).rejects.toBeInstanceOf(EmbeddingModelNotConfigured);
    expect(await embedRows()).toHaveLength(0);
  });
});

// === helpers ===

async function embedBatchRaw(
  organizationId: string,
  texts: string[],
  opts: { source: typeof SOURCE },
) {
  return (await rawEmbedder(organizationId, opts)).embed(texts);
}

async function configureEmbedding(params: {
  org: { id: string };
  makeSecret: (overrides: {
    secret: Record<string, unknown>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string | null,
    overrides: { provider: "openai" | "bedrock"; baseUrl: string },
  ) => Promise<{ id: string }>;
  model: string;
  provider?: "openai" | "bedrock";
}) {
  const secret = await params.makeSecret({
    secret: { apiKey: "test-key" },
  });
  const key = await params.makeLlmProviderApiKey(params.org.id, secret.id, {
    provider: params.provider ?? "openai",
    baseUrl: BASE_URL,
  });
  await OrganizationModel.patch(params.org.id, {
    embeddingChatApiKeyId: key.id,
    embeddingModel: params.model,
    embeddingDimensions: DIMENSIONS,
  });
}

/** A distinct, nonzero vector per text. */
function vectorOf(text: string): number[] {
  const seed = [...text].reduce((sum, char) => sum + char.charCodeAt(0), 1);
  return [seed, seed + 1, seed + 2, seed + 3];
}

/** The OpenAI-compatible embeddings endpoint; records the inputs it received. */
function serveEmbeddings(embed: (text: string) => number[]) {
  const inputs: string[][] = [];
  server.use(
    http.post(`${BASE_URL}/embeddings`, async ({ request }) => {
      const body = (await request.json()) as { input: string[]; model: string };
      inputs.push(body.input);
      return HttpResponse.json({
        object: "list",
        data: body.input.map((text, index) => ({
          object: "embedding",
          embedding: encode(embed(text)),
          index,
        })),
        model: body.model,
        usage: { prompt_tokens: 10, total_tokens: 10 },
      });
    }),
  );
  return { inputs };
}

// The OpenAI client asks for base64 and decodes Float32 bytes.
function encode(values: number[]): string {
  const floats = new Float32Array(values);
  return Buffer.from(
    floats.buffer,
    floats.byteOffset,
    floats.byteLength,
  ).toString("base64");
}

async function embedRows() {
  return db
    .select()
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.source, SOURCE))
    .orderBy(schema.interactionsTable.id);
}
