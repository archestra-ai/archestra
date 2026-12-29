import { HttpResponse, http } from "msw";
import { describe, expect, test } from "vitest";
import { useMswServer } from "@/test/msw";
import {
  BatchResultsIncompleteError,
  OpenRouterBatchClient,
} from "./openrouter-batch";

const BASE_URL = "https://openrouter.test/api/v1";
const server = useMswServer();

/** Result pages of batch `b`, by the cursor that reads each. */
function resultPages(
  pages: Record<string, { ids: string[]; next?: string | null; more: boolean }>,
) {
  server.use(
    http.get(`${BASE_URL}/batches/b/results`, ({ request }) => {
      const cursor = new URL(request.url).searchParams.get("cursor") ?? "";
      const page = pages[cursor];
      return HttpResponse.json({
        data: page.ids.map((custom_id) => ({ custom_id })),
        has_more: page.more,
        next_cursor: page.next ?? null,
      });
    }),
  );
}

describe("OpenRouterBatchClient.results", () => {
  const client = new OpenRouterBatchClient({ baseUrl: BASE_URL, apiKey: "k" });

  test("reads every page by its cursor", async () => {
    resultPages({
      "": { ids: ["a"], next: "c1", more: true },
      c1: { ids: ["b"], more: false },
    });

    const results = await client.results("b");

    expect(results).toEqual([{ custom_id: "a" }, { custom_id: "b" }]);
  });

  test("a page that says there is more but gives no cursor is a read to try again, not the end", async () => {
    resultPages({ "": { ids: ["a"], next: null, more: true } });

    await expect(client.results("b")).rejects.toBeInstanceOf(
      BatchResultsIncompleteError,
    );
  });

  test("a cursor that comes back is a read to try again, not an endless one", async () => {
    resultPages({
      "": { ids: ["a"], next: "c1", more: true },
      c1: { ids: ["b"], next: "c1", more: true },
    });

    await expect(client.results("b")).rejects.toBeInstanceOf(
      BatchResultsIncompleteError,
    );
  });
});
