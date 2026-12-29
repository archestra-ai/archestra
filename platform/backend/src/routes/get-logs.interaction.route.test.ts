import { SupportedProvidersDiscriminatorSchema } from "@archestra/shared";
import { getEmbeddingDiscriminator } from "@/knowledge-base/embedding-clients";
import {
  buildEmbeddingInteraction,
  withKbObservability,
} from "@/knowledge-base/kb-interaction";
import { beforeEach, describe, expect, test, vi } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import interactionRoutes from "./interaction";

type LogRow = { id: string; type: string; response: unknown };

describe("GET /api/llm-proxy-logs", () => {
  const ctx = useRouteTestApp(interactionRoutes);
  let agentId: string;

  beforeEach(async ({ makeAgent, makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
    agentId = (await makeAgent({ organizationId: ctx.organizationId })).id;
  });

  const get = (path = "") =>
    ctx.app.inject({ method: "GET", url: `/api/llm-proxy-logs${path}` });

  test("lists the embedding calls a Voyage key made", async ({
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const knowledgeBase = await makeKnowledgeBase(ctx.organizationId);
    const connector = await makeKnowledgeBaseConnector(
      knowledgeBase.id,
      ctx.organizationId,
    );
    // The row the knowledge base embedder writes while it indexes a file.
    await withKbObservability({
      operationName: "embedding",
      provider: "voyage",
      model: "voyage-3.5",
      source: "knowledge:embedding",
      connectorId: connector.id,
      type: getEmbeddingDiscriminator("voyage"),
      callback: async () => ({
        object: "list",
        data: [{ object: "embedding", embedding: [0.1, 0.2], index: 0 }],
        model: "voyage-3.5",
        usage: { prompt_tokens: 3, total_tokens: 3 },
      }),
      buildInteraction: (response) =>
        buildEmbeddingInteraction({
          model: "voyage-3.5",
          input: ["hello"],
          dimensions: 1024,
          response,
        }),
    });

    // The row is written in the background.
    const row = await vi.waitFor(async () => {
      const response = await get();
      expect(response.statusCode, response.body).toBe(200);
      const [found] = response.json().data as LogRow[];
      expect(found).toBeDefined();
      return found;
    });

    expect(row).toMatchObject({
      type: "voyage:embeddings",
      response: { data: [{ embedding: [0.1, 0.2] }] },
    });
    expect((await get(`/${row.id}`)).statusCode).toBe(200);
  });

  test("serves a row of every type a call can be logged under", async ({
    makeInteraction,
  }) => {
    const types = SupportedProvidersDiscriminatorSchema.options;
    for (const type of types) {
      await makeInteraction(agentId, {
        type,
        // A stored body no provider schema accepts, as a provider's drift or
        // an aborted stream leaves behind.
        response: { unexpected: "shape" } as never,
      });
    }

    const response = await get(`?limit=${types.length}`);

    expect(response.statusCode, response.body).toBe(200);
    const rows = response.json().data as LogRow[];
    expect(rows.map((row) => row.type).sort()).toEqual([...types].sort());
  });
});
