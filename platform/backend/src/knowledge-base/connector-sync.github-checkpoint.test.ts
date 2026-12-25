import { vi } from "vitest";

// The real sync loop, database and GitHub connector run here; only the GitHub
// API (Octokit), the secret store, the task queue and the chunker are faked.

const listForRepo = vi.hoisted(() => vi.fn());
vi.mock("@octokit/rest", () => ({
  Octokit: class {
    rest = {
      repos: {
        get: async () => ({ data: { default_branch: "main" } }),
      },
      issues: {
        listForRepo,
        listComments: async () => ({ data: [] }),
      },
    };
  },
}));

vi.mock("@/cache-manager");

const mockGetConnector = vi.hoisted(() => vi.fn());
vi.mock("./connectors/registry", () => ({
  getConnector: mockGetConnector,
}));

vi.mock("@/secrets-manager", () => ({
  secretManager: () => ({
    getSecret: async () => ({
      id: "secret-1",
      secret: { apiToken: "ghp_test" },
    }),
    deleteSecret: async () => true,
  }),
}));

vi.mock("@/task-queue", () => ({
  taskQueueService: { enqueue: vi.fn().mockResolvedValue("task-id") },
}));

vi.mock("./chunker", () => ({
  chunkDocument: vi.fn().mockResolvedValue([
    {
      content: "chunk",
      chunkIndex: 0,
      metadataSuffixSemantic: null,
      metadataSuffixKeyword: null,
    },
  ]),
}));

import db, { schema } from "@/database";
import { KbDocumentModel, KnowledgeBaseConnectorModel } from "@/models";
import { describe, expect, test } from "@/test";
import { connectorSyncService } from "./connector-sync";
import { GithubConnector } from "./connectors/github/github-connector";

type Item = { repo: string; number: number; updatedAt: string };

/** GitHub's listing: `since` lower-bounds `updated_at`, ascending, paged. */
function serveIssues(items: Item[]) {
  listForRepo.mockImplementation(
    async (params: { repo: string; since?: string; page: number }) => ({
      data:
        params.page > 1
          ? []
          : items
              .filter((i) => i.repo === params.repo)
              .filter(
                (i) =>
                  !params.since ||
                  new Date(i.updatedAt) >= new Date(params.since),
              )
              .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
              .map((i) => ({
                number: i.number,
                title: `${i.repo} #${i.number}`,
                body: "body",
                state: "open",
                html_url: `https://github.com/test-org/${i.repo}/issues/${i.number}`,
                user: { login: "author" },
                labels: [],
                updated_at: i.updatedAt,
              })),
    }),
  );
}

describe("GitHub connector checkpoint through the sync loop", () => {
  test("a continuation after a time-boxed run ingests every repository and commits the pass", async ({
    makeOrganization,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    mockGetConnector.mockReturnValue(new GithubConnector(0));
    serveIssues([
      { repo: "repo-a", number: 1, updatedAt: "2026-06-01T00:00:00Z" },
      // Changed after the committed cursor, but before repo-a's newest issue.
      { repo: "repo-b", number: 7, updatedAt: "2026-03-01T00:00:00Z" },
    ]);

    const org = await makeOrganization();
    const kb = await makeKnowledgeBase(org.id);
    const connector = await makeKnowledgeBaseConnector(kb.id, org.id, {
      connectorType: "github",
      config: {
        type: "github",
        githubUrl: "https://api.github.com",
        owner: "test-org",
        repos: ["repo-a", "repo-b"],
        includePullRequests: false,
      },
    });
    const [secret] = await db
      .insert(schema.secretsTable)
      .values({ secret: { apiToken: "ghp_test" } })
      .returning();
    await KnowledgeBaseConnectorModel.update(connector.id, {
      secretId: secret.id,
      checkpoint: { type: "github", lastSyncedAt: "2026-01-01T00:00:00Z" },
    });

    // Run 1 stops after its first batch, as a run out of time budget does.
    const first = await connectorSyncService.executeSync(connector.id, {
      maxDurationMs: 1,
    });
    expect(first.status).toBe("partial");

    const partialCheckpoint = (
      await KnowledgeBaseConnectorModel.findById(connector.id)
    )?.checkpoint as { passStartedAt?: string } | null;

    // The continuation finishes the pass.
    const continuation = await connectorSyncService.executeSync(connector.id);
    expect(continuation.status).not.toBe("failed");

    for (const sourceId of ["repo-a#1", "repo-b#7"]) {
      expect(
        await KbDocumentModel.findBySourceId({
          connectorId: connector.id,
          sourceId,
        }),
        sourceId,
      ).toBeTruthy();
    }
    // The pass commits the time it began, recorded by the partial run.
    expect(partialCheckpoint?.passStartedAt).toEqual(expect.any(String));
    expect(
      (await KnowledgeBaseConnectorModel.findById(connector.id))?.checkpoint,
    ).toEqual({
      type: "github",
      lastSyncedAt: partialCheckpoint?.passStartedAt,
    });
  });
});
