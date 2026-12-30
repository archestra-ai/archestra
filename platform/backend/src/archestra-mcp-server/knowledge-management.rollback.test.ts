// oxlint-disable typescript/no-explicit-any -- test
import {
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  QUOTE_CITATION_INSTRUCTION,
  TOOL_GET_KNOWLEDGE_BASES_SHORT_NAME,
  TOOL_GET_KNOWLEDGE_CONNECTORS_SHORT_NAME,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  knowledgeSourceAccessControlService,
  queryService,
} from "@/knowledge-base";
import {
  AgentExcludedConnectorModel,
  AgentConnectorAssignmentModel,
  AgentKnowledgeBaseModel,
  KbChunkModel,
  KbDocumentModel,
  KnowledgeBaseConnectorModel,
  KnowledgeBaseModel,
  TeamModel,
} from "@/models";
import { createEnvironment } from "@/services/environments/environment";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import {
  configureKnowledgeSearch,
  indexKnowledgeFile,
  knowledgeEmbeddingHandler,
} from "@/test/knowledge-search";
import { useMswServer } from "@/test/msw";
import type { Agent, KnowledgeBase, KnowledgeBaseConnector } from "@/types";
import { type ArchestraContext, executeArchestraTool } from ".";
import { archestraMcpBranding } from "./branding";

const t = (name: string) =>
  `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}${name}`;

// === Execution tests ===

describe("knowledge-management tool execution", () => {
  let testAgent: Agent;
  let mockContext: ArchestraContext;

  beforeEach(async ({ makeAgent, makeOrganization, makeUser, makeMember }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    testAgent = await makeAgent({
      name: "Test Agent",
      organizationId: org.id,
    });
    mockContext = {
      agent: { id: testAgent.id, name: testAgent.name },
      organizationId: org.id,
      userId: user.id,
    };
    // config is a shared singleton: reset the M-Files gates to their shipped
    // default (both off) so the gate tests below start from a known state and
    // cannot leak into each other.
    config.kb.mfilesConnectorEnabled = false;
    config.kb.mfilesOauthEnabled = false;
  });

  // --- Query Knowledge Sources ---

  describe("query knowledge sources", () => {
    test("returns error when query is missing", async () => {
      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__query_knowledge_sources",
      );
      expect((result.content[0] as any).text).toContain("query:");
    });

    test("returns error when no knowledge base assigned", async () => {
      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "No knowledge base or connector assigned",
      );
    });

    test("queries all user-visible connectors when the agent allows dynamic access", async ({
      makeAgent,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      const connector = await makeKnowledgeBaseConnector(kb.id, org.id);
      // agent has NO assigned knowledge sources — only the dynamic flag
      const dynamicAgent = await makeAgent({
        name: "Dynamic Knowledge Agent",
        organizationId: org.id,
        accessAllTools: true,
      });

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce([] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "anything" },
        {
          agent: { id: dynamicAgent.id, name: dynamicAgent.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy).toHaveBeenCalledOnce();
      expect(querySpy.mock.calls[0][0].connectorIds).toContain(connector.id);

      querySpy.mockRestore();
    });

    test("drops per-agent excluded knowledge sources from the dynamic query", async ({
      makeAgent,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      const searchable = await makeKnowledgeBaseConnector(kb.id, org.id, {
        name: "Runbooks",
      });
      const disabled = await makeKnowledgeBaseConnector(kb.id, org.id, {
        name: "Legacy wiki",
      });
      const dynamicAgent = await makeAgent({
        name: "Dynamic Knowledge Agent",
        organizationId: org.id,
        accessAllTools: true,
      });
      await AgentExcludedConnectorModel.replaceForAgent(dynamicAgent.id, [
        disabled.id,
      ]);

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce([] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "anything" },
        {
          agent: { id: dynamicAgent.id, name: dynamicAgent.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy.mock.calls[0][0].connectorIds).toEqual([searchable.id]);

      querySpy.mockRestore();
    });

    test("says the sources are disabled when exclusions empty the dynamic surface", async ({
      makeAgent,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      const connector = await makeKnowledgeBaseConnector(kb.id, org.id);
      const dynamicAgent = await makeAgent({
        name: "Dynamic Knowledge Agent",
        organizationId: org.id,
        accessAllTools: true,
      });
      await AgentExcludedConnectorModel.replaceForAgent(dynamicAgent.id, [
        connector.id,
      ]);

      const querySpy = vi.spyOn(queryService, "query");

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "anything" },
        {
          agent: { id: dynamicAgent.id, name: dynamicAgent.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBe(true);
      // Distinguished from "you can't reach any source": the caller could,
      // this agent was told not to.
      expect((result.content[0] as any).text).toContain(
        "disabled for this agent",
      );
      expect(querySpy).not.toHaveBeenCalled();

      querySpy.mockRestore();
    });

    test("calls queryService with correct params when KB is assigned", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      const connector = await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithKb = await makeAgent({
        name: "Agent With KB",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const mockResults = [
        {
          chunkId: "chunk-1",
          content: "This is a relevant document",
          score: 0.95,
          metadata: { source: "test.md" },
        },
      ];

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce(mockResults as any);
      const teamIdsSpy = vi.spyOn(TeamModel, "getUserTeamIds");

      const contextWithOrg: ArchestraContext = {
        agent: { id: agentWithKb.id, name: agentWithKb.name },
        organizationId: org.id,
        userId: user.id,
      };

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "relevant document" },
        contextWithOrg,
      );

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        results: mockResults,
        totalChunks: 1,
        citationInstruction: QUOTE_CITATION_INSTRUCTION,
      });
      const parsed = JSON.parse((result.content[0] as any).text);
      expect(parsed.totalChunks).toBe(1);
      expect(parsed.results).toEqual(mockResults);

      expect(querySpy).toHaveBeenCalledOnce();
      const callArgs = querySpy.mock.calls[0][0];
      expect(callArgs.connectorIds).toContain(connector.id);
      expect(callArgs.organizationId).toBe(org.id);
      expect(callArgs.queryText).toBe("relevant document");
      expect(callArgs.limit).toBe(10);
      // Team membership is read a fixed number of times per call: the access
      // context, the organization-wide check, and the grant lookup. It must not
      // grow with the number of knowledge sources.
      expect(teamIdsSpy.mock.calls.length).toBeLessThanOrEqual(3);

      querySpy.mockRestore();
    });

    test("hands a media chunk to a raw MCP caller inline, as the stored data URL", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithKb = await makeAgent({
        name: "Agent With KB (raw caller)",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const payload = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4H";
      const querySpy = vi.spyOn(queryService, "query").mockResolvedValueOnce([
        {
          chunkId: "chunk-media",
          content: "[image: lobsters.webp (image/webp)]",
          score: 0.9,
          media: { kind: "image", mimeType: "image/webp", data: payload },
        },
      ] as any);

      // The gateway's context (routes/mcp-gateway/utils.ts) sets no
      // `deliversMediaAsImageParts` — an external MCP client gets the payload
      // where this tool has always put it, not as an image part it never
      // asked for.
      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "lobsters" },
        {
          agent: { id: agentWithKb.id, name: agentWithKb.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(1);
      expect(result.content.every((part: any) => part.type === "text")).toBe(
        true,
      );

      const parsed = JSON.parse((result.content[0] as any).text);
      expect(parsed.results[0].content).toBe(
        `data:image/webp;base64,${payload}`,
      );
      expect(parsed.results[0].media).toBeUndefined();
      expect((result.structuredContent as any).results[0].content).toBe(
        `data:image/webp;base64,${payload}`,
      );
      // The media escape hatch belongs to the image-part path only.
      expect(parsed.citationInstruction).toBe(QUOTE_CITATION_INSTRUCTION);

      querySpy.mockRestore();
    });

    test("hands a media chunk to the chat pipeline as an image part with a descriptor", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithKb = await makeAgent({
        name: "Agent With KB (chat caller)",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const payload = "UklGRhoAAABXRUJQVlA4TA0AAAAvAAAAEAcQERGIiP4H";
      const querySpy = vi.spyOn(queryService, "query").mockResolvedValueOnce([
        {
          chunkId: "chunk-media",
          content: "[image: lobsters.webp (image/webp)]",
          score: 0.9,
          media: { kind: "image", mimeType: "image/webp", data: payload },
        },
      ] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "lobsters" },
        {
          agent: { id: agentWithKb.id, name: agentWithKb.name },
          organizationId: org.id,
          userId: user.id,
          deliversMediaAsImageParts: true,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(result.content).toHaveLength(2);
      expect(result.content[1]).toEqual({
        type: "image",
        data: payload,
        mimeType: "image/webp",
      });

      const parsed = JSON.parse((result.content[0] as any).text);
      expect(parsed.results[0].content).toBe(
        "[image: lobsters.webp (image/webp)]",
      );
      expect((result.content[0] as any).text).not.toContain(payload);
      expect(parsed.results[0].media).toBeUndefined();
      expect(parsed.citationInstruction).toContain(QUOTE_CITATION_INSTRUCTION);
      expect(parsed.citationInstruction).not.toBe(QUOTE_CITATION_INSTRUCTION);

      querySpy.mockRestore();
    });

    test("returns every hit to a caller that sets no size limit", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id);
      const agentWithKb = await makeAgent({
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const hits = Array.from({ length: 10 }, (_, index) => ({
        content: `Passage ${index}. ${"word ".repeat(1_200)}`,
        ref: `document-${index}#0`,
      }));
      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce(hits as any);

      // The gateway hands the text to an external client whole.
      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "passages" },
        {
          agent: { id: agentWithKb.id, name: agentWithKb.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      const parsed = JSON.parse((result.content[0] as any).text);
      expect(parsed.results).toEqual(hits);
      expect(parsed).not.toHaveProperty("omittedResults");

      querySpy.mockRestore();
    });

    describe("results over the caller's size limit", () => {
      const hits = Array.from({ length: 10 }, (_, index) => ({
        content: `Passage ${index}. ${"word ".repeat(1_200)}`,
        ref: `document-${index}#0`,
      }));

      async function searchWithin(
        saveLeftOutResult: (text: string) => Promise<string | null>,
        fixtures: {
          makeAgent: any;
          makeOrganization: any;
          makeUser: any;
          makeMember: any;
          makeKnowledgeBase: any;
          makeKnowledgeBaseConnector: any;
        },
      ) {
        const org = await fixtures.makeOrganization();
        const user = await fixtures.makeUser();
        await fixtures.makeMember(user.id, org.id, { role: "admin" });
        const kb = await fixtures.makeKnowledgeBase(org.id);
        await fixtures.makeKnowledgeBaseConnector(kb.id, org.id);
        const agentWithKb = await fixtures.makeAgent({
          organizationId: org.id,
          knowledgeBaseIds: [kb.id],
        });
        const querySpy = vi
          .spyOn(queryService, "query")
          .mockResolvedValueOnce(hits as any);
        const result = await executeArchestraTool(
          t("query_knowledge_sources"),
          { query: "passages" },
          {
            agent: { id: agentWithKb.id, name: agentWithKb.name },
            organizationId: org.id,
            userId: user.id,
            maxResultTextBytes: 20_000,
            saveLeftOutResult,
          },
        );
        querySpy.mockRestore();
        return {
          ...JSON.parse((result.content[0] as any).text),
          structured: result.structuredContent as any,
          meta: result._meta as any,
        };
      }

      test("saves every hit and tells the model where the left-out ones are", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        const saved: string[] = [];
        const path = "/home/sandbox/tool-results/abc.json";

        const text = await searchWithin(
          async (full) => {
            saved.push(full);
            return path;
          },
          {
            makeAgent,
            makeOrganization,
            makeUser,
            makeMember,
            makeKnowledgeBase,
            makeKnowledgeBaseConnector,
          },
        );

        const kept = text.results.length;
        expect(kept).toBeGreaterThan(0);
        expect(kept).toBeLessThan(hits.length);
        expect(saved).toHaveLength(1);
        expect(JSON.parse(saved[0])).toEqual({
          totalChunks: hits.length,
          results: hits,
        });
        expect(text.omittedResults).toContain(`${hits.length - kept} `);
        expect(text.omittedResults).toContain(
          `jq '.results[${kept}:]' ${path}`,
        );
        expect(text.omittedResults).toContain(
          archestraMcpBranding.getToolName("run_command"),
        );
        // The page and the quote check get every hit, the model's text does not.
        expect(text.structured.results).toEqual(hits);
        expect(text.structured.totalChunks).toBe(hits.length);
        expect(text.meta["archestra/cappedToolResult"]).toMatchObject({
          path,
          sentItems: kept,
          totalItems: hits.length,
        });
      });

      test("asks for a narrower search when the hits could not be saved", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        const text = await searchWithin(async () => null, {
          makeAgent,
          makeOrganization,
          makeUser,
          makeMember,
          makeKnowledgeBase,
          makeKnowledgeBaseConnector,
        });

        expect(text.results.length).toBeLessThan(hits.length);
        expect(text.omittedResults).toContain("narrower query");
        expect(text.omittedResults).not.toContain("sandbox");
        expect(text.structured.results).toHaveLength(text.results.length);
        expect(text.meta).toBeUndefined();
      });
    });

    describe("number of results", () => {
      const shipped = { ...config.kb.searchResultCount };
      afterEach(() => {
        config.kb.searchResultCount = { ...shipped };
      });

      async function search(
        args: Record<string, unknown>,
        fixtures: {
          makeAgent: any;
          makeOrganization: any;
          makeUser: any;
          makeMember: any;
          makeKnowledgeBase: any;
          makeKnowledgeBaseConnector: any;
        },
      ) {
        const org = await fixtures.makeOrganization();
        const user = await fixtures.makeUser();
        await fixtures.makeMember(user.id, org.id, { role: "admin" });
        const kb = await fixtures.makeKnowledgeBase(org.id);
        await fixtures.makeKnowledgeBaseConnector(kb.id, org.id);
        const agentWithKb = await fixtures.makeAgent({
          organizationId: org.id,
          knowledgeBaseIds: [kb.id],
        });
        const querySpy = vi
          .spyOn(queryService, "query")
          .mockResolvedValueOnce([{ content: "Passage", ref: "doc#0" }] as any);
        const result = await executeArchestraTool(
          t("query_knowledge_sources"),
          { query: "passages", ...args },
          {
            agent: { id: agentWithKb.id, name: agentWithKb.name },
            organizationId: org.id,
            userId: user.id,
          },
        );
        const limit = querySpy.mock.calls[0]?.[0].limit;
        querySpy.mockRestore();
        return {
          limit,
          result,
          text: result.isError
            ? null
            : JSON.parse((result.content[0] as any).text),
        };
      }

      test("searches for the configured default when the caller names none", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        config.kb.searchResultCount = { default: 25, max: 40 };

        const { limit, text } = await search(
          {},
          {
            makeAgent,
            makeOrganization,
            makeUser,
            makeMember,
            makeKnowledgeBase,
            makeKnowledgeBaseConnector,
          },
        );

        expect(limit).toBe(25);
        expect(text).not.toHaveProperty("limitNote");
      });

      test("searches for the number the caller asks for, up to the maximum", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        config.kb.searchResultCount = { default: 10, max: 40 };

        const { limit, text } = await search(
          { limit: 30 },
          {
            makeAgent,
            makeOrganization,
            makeUser,
            makeMember,
            makeKnowledgeBase,
            makeKnowledgeBaseConnector,
          },
        );

        expect(limit).toBe(30);
        expect(text).not.toHaveProperty("limitNote");
      });

      test("lowers a number above the maximum and tells the model", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        config.kb.searchResultCount = { default: 10, max: 40 };

        const { limit, text, result } = await search(
          { limit: 500 },
          {
            makeAgent,
            makeOrganization,
            makeUser,
            makeMember,
            makeKnowledgeBase,
            makeKnowledgeBaseConnector,
          },
        );

        expect(limit).toBe(40);
        expect(text.limitNote).toContain("lowered to 40");
        // The note is for the model: the structured result does not carry it.
        expect(result.structuredContent).not.toHaveProperty("limitNote");
      });

      test("refuses a number that is not a positive integer", async ({
        makeAgent,
        makeOrganization,
        makeUser,
        makeMember,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
      }) => {
        const { result, limit } = await search(
          { limit: 0 },
          {
            makeAgent,
            makeOrganization,
            makeUser,
            makeMember,
            makeKnowledgeBase,
            makeKnowledgeBaseConnector,
          },
        );

        expect(result.isError).toBe(true);
        expect(limit).toBeUndefined();
      });
    });

    test("omits the citation instruction when quote verification is disabled", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithKb = await makeAgent({
        name: "Agent With KB (verification off)",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const querySpy = vi.spyOn(queryService, "query").mockResolvedValueOnce([
        {
          chunkId: "chunk-1",
          content: "This is a relevant document",
          score: 0.95,
          metadata: { source: "test.md" },
        },
      ] as any);

      // Disabling the feature must stop asking the model to quote, not just
      // skip the check — otherwise the flag can't turn the behaviour off.
      const original = config.kb.quoteVerificationEnabled;
      config.kb.quoteVerificationEnabled = false;
      try {
        const result = await executeArchestraTool(
          t("query_knowledge_sources"),
          { query: "relevant document" },
          {
            agent: { id: agentWithKb.id, name: agentWithKb.name },
            organizationId: org.id,
            userId: user.id,
          },
        );

        expect(result.isError).toBeFalsy();
        expect(result.structuredContent).not.toHaveProperty(
          "citationInstruction",
        );
        expect((result.content[0] as any).text).not.toContain(
          QUOTE_CITATION_INSTRUCTION,
        );
      } finally {
        config.kb.quoteVerificationEnabled = original;
      }

      querySpy.mockRestore();
    });

    test("returns error when no connectors found for KB", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);

      const agentWithEmptyKb = await makeAgent({
        name: "Agent With Empty KB",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const contextWithOrg: ArchestraContext = {
        agent: { id: agentWithEmptyKb.id, name: agentWithEmptyKb.name },
        organizationId: org.id,
        userId: user.id,
      };

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        contextWithOrg,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "No connectors found for the assigned knowledge bases",
      );
    });

    test("calls queryService with correct params for direct connector assignment", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const kb = await makeKnowledgeBase(org.id);
      const connector = await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithConnector = await makeAgent({
        name: "Agent With Direct Connector",
        organizationId: org.id,
        connectorIds: [connector.id],
      });

      const mockResults = [
        {
          chunkId: "chunk-1",
          content: "Direct connector result",
          score: 0.9,
          metadata: { source: "jira" },
        },
      ];

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce(mockResults as any);

      const contextWithOrg: ArchestraContext = {
        agent: {
          id: agentWithConnector.id,
          name: agentWithConnector.name,
        },
        organizationId: org.id,
        userId: user.id,
      };

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "jira tickets" },
        contextWithOrg,
      );

      expect(result.isError).toBeFalsy();
      const parsed = JSON.parse((result.content[0] as any).text);
      expect(parsed.totalChunks).toBe(1);
      expect(parsed.results).toEqual(mockResults);

      expect(querySpy).toHaveBeenCalledOnce();
      const callArgs = querySpy.mock.calls[0][0];
      expect(callArgs.connectorIds).toContain(connector.id);
      expect(callArgs.organizationId).toBe(org.id);
      expect(callArgs.queryText).toBe("jira tickets");

      querySpy.mockRestore();
    });

    test("filters out hidden knowledge sources before querying", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeTeam,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "member" });

      const restrictedTeamOwner = await makeUser();
      const restrictedTeam = await makeTeam(org.id, restrictedTeamOwner.id);

      const visibleKb = await makeKnowledgeBase(org.id, { access: "org" });
      const visibleConnector = await makeKnowledgeBaseConnector(
        visibleKb.id,
        org.id,
      );
      const hiddenKb = await makeKnowledgeBase(org.id, {
        access: { teams: [restrictedTeam.id] },
      });
      await makeKnowledgeBaseConnector(hiddenKb.id, org.id, {
        access: { teams: [restrictedTeam.id] },
      });

      const agentWithMixedSources = await makeAgent({
        name: "Agent With Mixed Sources",
        organizationId: org.id,
        knowledgeBaseIds: [visibleKb.id, hiddenKb.id],
      });

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce([] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        {
          agent: {
            id: agentWithMixedSources.id,
            name: agentWithMixedSources.name,
          },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy).toHaveBeenCalledOnce();
      expect(querySpy.mock.calls[0][0].connectorIds).toEqual([
        visibleConnector.id,
      ]);

      querySpy.mockRestore();
    });

    test("returns only results from knowledge sources visible to the caller", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeTeam,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "member" });

      const restrictedTeamOwner = await makeUser();
      const restrictedTeam = await makeTeam(org.id, restrictedTeamOwner.id);

      const visibleKb = await makeKnowledgeBase(org.id, { access: "org" });
      const visibleConnector = await makeKnowledgeBaseConnector(
        visibleKb.id,
        org.id,
        {
          name: "Visible Connector",
        },
      );
      const hiddenKb = await makeKnowledgeBase(org.id, {
        access: { teams: [restrictedTeam.id] },
      });
      const hiddenConnector = await makeKnowledgeBaseConnector(
        hiddenKb.id,
        org.id,
        {
          name: "Hidden Connector",
          access: { teams: [restrictedTeam.id] },
        },
      );

      const agentWithMixedSources = await makeAgent({
        name: "Agent With Mixed Sources",
        organizationId: org.id,
        knowledgeBaseIds: [visibleKb.id, hiddenKb.id],
      });

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockImplementation(async ({ connectorIds }) => {
          const results = [];
          if (connectorIds.includes(visibleConnector.id)) {
            results.push({
              content: "Visible connector result",
              score: 0.95,
              chunkIndex: 0,
              metadata: { connector: "visible" },
              citation: {
                title: "Visible Doc",
                sourceUrl: "https://example.com/visible",
                documentId: "visible-doc",
                connectorType: "confluence" as const,
              },
            });
          }
          if (connectorIds.includes(hiddenConnector.id)) {
            results.push({
              content: "Hidden connector result",
              score: 0.99,
              chunkIndex: 0,
              metadata: { connector: "hidden" },
              citation: {
                title: "Hidden Doc",
                sourceUrl: "https://example.com/hidden",
                documentId: "hidden-doc",
                connectorType: "confluence" as const,
              },
            });
          }
          return results as any;
        });

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        {
          agent: {
            id: agentWithMixedSources.id,
            name: agentWithMixedSources.name,
          },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy).toHaveBeenCalledOnce();
      expect(querySpy.mock.calls[0][0].connectorIds).toEqual([
        visibleConnector.id,
      ]);
      expect(result.structuredContent).toEqual({
        results: [
          expect.objectContaining({
            content: "Visible connector result",
          }),
        ],
        totalChunks: 1,
        citationInstruction: QUOTE_CITATION_INSTRUCTION,
      });
      expect((result.content[0] as any).text).toContain(
        "Visible connector result",
      );
      expect((result.content[0] as any).text).not.toContain(
        "Hidden connector result",
      );

      querySpy.mockRestore();
    });

    test("passes ACL bypass to queryService for admin callers", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });

      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id, {
        legacy: { visibility: "team-scoped", teamIds: [crypto.randomUUID()] },
      });

      const agentWithKb = await makeAgent({
        name: "Admin Agent",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce([] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        {
          agent: { id: agentWithKb.id, name: agentWithKb.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy).toHaveBeenCalledOnce();
      expect(querySpy.mock.calls[0][0].bypassAcl).toBe(true);

      querySpy.mockRestore();
    });

    for (const visibility of ["team-scoped", "private"] as const) {
      test(`a ${visibility} KB blocks curated retrieval even when its connector is org-wide`, async ({
        makeOrganization,
        makeUser,
        makeMember,
        makeTeam,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
        makeAgent,
      }) => {
        const org = await makeOrganization();
        const user = await makeUser();
        await makeMember(user.id, org.id, { role: "member" });
        const team = await makeTeam(org.id, (await makeUser()).id);
        const kb = await makeKnowledgeBase(org.id, {
          access:
            visibility === "team-scoped" ? { teams: [team.id] } : "personal",
        });
        await makeKnowledgeBaseConnector(kb.id, org.id);
        const agent = await makeAgent({
          organizationId: org.id,
          knowledgeBaseIds: [kb.id],
        });
        const result = await executeArchestraTool(
          t("query_knowledge_sources"),
          { query: "test" },
          {
            agent: { id: agent.id, name: agent.name },
            organizationId: org.id,
            userId: user.id,
          },
        );
        expect(result.isError).toBe(true);
        expect((result.content[0] as { text: string }).text).toContain(
          "No visible knowledge sources",
        );
      });
    }

    test("returns error when no assigned knowledge source is visible to the caller", async ({
      makeAgent,
      makeOrganization,
      makeUser,
      makeMember,
      makeTeam,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "member" });

      const restrictedTeamOwner = await makeUser();
      const restrictedTeam = await makeTeam(org.id, restrictedTeamOwner.id);
      const hiddenKb = await makeKnowledgeBase(org.id, {
        access: { teams: [restrictedTeam.id] },
      });
      await makeKnowledgeBaseConnector(hiddenKb.id, org.id, {
        access: { teams: [restrictedTeam.id] },
      });

      const agentWithHiddenKb = await makeAgent({
        name: "Agent With Hidden Sources",
        organizationId: org.id,
        knowledgeBaseIds: [hiddenKb.id],
      });

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        {
          agent: { id: agentWithHiddenKb.id, name: agentWithHiddenKb.name },
          organizationId: org.id,
          userId: user.id,
        },
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "No visible knowledge sources found for the current user.",
      );
    });

    test("returns error when organizationId is missing", async ({
      makeAgent,
      makeOrganization,
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = await makeOrganization();
      const kb = await makeKnowledgeBase(org.id);
      await makeKnowledgeBaseConnector(kb.id, org.id);

      const agentWithKb = await makeAgent({
        name: "Agent No OrgCtx",
        organizationId: org.id,
        knowledgeBaseIds: [kb.id],
      });

      const contextNoOrg: ArchestraContext = {
        agent: { id: agentWithKb.id, name: agentWithKb.name },
      };

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "test query" },
        contextNoOrg,
      );
      expect(result.isError).toBe(true);
      // Centralized RBAC check catches missing org context before the handler
      expect((result.content[0] as any).text).toContain(
        "Organization context not available",
      );
    });
  });

  // --- Knowledge Base CRUD ---

  describe("knowledge base CRUD", () => {
    test("create_knowledge_base returns error when name missing", async () => {
      const result = await executeArchestraTool(
        t("create_knowledge_base"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__create_knowledge_base",
      );
      expect((result.content[0] as any).text).toContain("name:");
    });

    test("create_knowledge_base succeeds", async () => {
      const result = await executeArchestraTool(
        t("create_knowledge_base"),
        { name: "Test KB" },
        mockContext,
      );
      expect(result.isError).toBe(false);
      expect((result.content[0] as any).text).toContain(
        "Knowledge base created successfully",
      );
      expect((result.content[0] as any).text).toContain("Test KB");
    });

    test("personal knowledge bases created through MCP retain their owner and reject other members", async ({
      makeUser,
      makeMember,
    }) => {
      const created = await executeArchestraTool(
        t("create_knowledge_base"),
        { name: "Personal notes" },
        mockContext,
      );
      expect(created.isError).toBe(false);
      const kb = (created.structuredContent as { knowledgeBase: KnowledgeBase })
        .knowledgeBase;
      expect((await KnowledgeBaseModel.findById(kb.id))?.createdBy).toBe(
        mockContext.userId,
      );
      const member = await makeUser();
      await makeMember(member.id, mockContext.organizationId!, {
        role: "member",
      });
      const context = { ...mockContext, userId: member.id };
      const list = await executeArchestraTool(
        t("get_knowledge_bases"),
        {},
        context,
      );
      expect(list.structuredContent).toEqual({ knowledgeBases: [] });
      const denied = await executeArchestraTool(
        t("get_knowledge_base"),
        { id: kb.id },
        context,
      );
      expect(denied.isError).toBe(true);
      const own = await executeArchestraTool(
        t("get_knowledge_base"),
        { id: kb.id },
        mockContext,
      );
      expect(own.isError).toBe(false);
    });

    test("get_knowledge_bases returns empty list", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_bases"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(false);
      expect(result.structuredContent).toEqual({ knowledgeBases: [] });
      expect((result.content[0] as any).text).toContain(
        "No knowledge bases found",
      );
    });

    test("get_knowledge_base returns error when id missing", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_base"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__get_knowledge_base",
      );
      expect((result.content[0] as any).text).toContain("id:");
    });

    test("get_knowledge_base returns error for nonexistent id", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_base"),
        { id: "00000000-0000-4000-8000-000000000001" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("not found");
      expect((result.content[0] as any).text).toContain(
        archestraMcpBranding.getToolName(TOOL_GET_KNOWLEDGE_BASES_SHORT_NAME),
      );
      expect((result._meta as any)?.archestraError?.code).toBe(
        "unknown_knowledge_base",
      );
    });

    test("update_knowledge_base refuses the retired visibility and teamIds arguments", async ({
      makeKnowledgeBase,
    }) => {
      const kb = await makeKnowledgeBase(mockContext.organizationId!);
      const result = await executeArchestraTool(
        t("update_knowledge_base"),
        {
          id: kb.id,
          visibility: "team-scoped",
          teamIds: [crypto.randomUUID()],
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__update_knowledge_base",
      );
    });

    test("update_knowledge_base returns error when no fields provided", async () => {
      const result = await executeArchestraTool(
        t("update_knowledge_base"),
        { id: "00000000-0000-4000-8000-000000000002" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("At least one field");
    });

    test("updates and reads the uploaded files environment through MCP", async ({
      makeKnowledgeBase,
      makeOrganization,
    }) => {
      const organizationId = mockContext.organizationId!;
      const userId = mockContext.userId!;
      const kb = await makeKnowledgeBase(organizationId, {
        access: { users: [userId], preset: "manage" },
      });
      await indexKnowledgeFile({
        organizationId,
        knowledgeBaseId: kb.id,
        uploadedBy: userId,
        content: "A synthetic policy document.",
        published: false,
      });
      const environment = await createEnvironment({
        organizationId,
        userId,
        data: { name: "Support" },
      });
      for (const uploadedFilesEnvironmentId of [environment.id, null]) {
        const result = await executeArchestraTool(
          t("update_knowledge_base"),
          { id: kb.id, uploadedFilesEnvironmentId },
          mockContext,
        );
        expect(result.isError).toBe(false);
        const fetched = await executeArchestraTool(
          t("get_knowledge_base"),
          { id: kb.id },
          mockContext,
        );
        expect(JSON.parse((fetched.content[0] as any).text)).toMatchObject({
          uploadedFilesEnvironmentId,
        });
      }
      const foreign = await createEnvironment({
        organizationId: (await makeOrganization()).id,
        data: { name: "Foreign" },
      });
      const rejected = await executeArchestraTool(
        t("update_knowledge_base"),
        { id: kb.id, uploadedFilesEnvironmentId: foreign.id },
        mockContext,
      );
      expect(rejected.isError).toBe(true);
      expect(
        await KnowledgeBaseModel.findUploadedFilesEnvironment(kb.id),
      ).toEqual({
        uploadedFilesEnvironmentId: null,
      });
    });

    test("full knowledge base lifecycle", async () => {
      // Create
      const createResult = await executeArchestraTool(
        t("create_knowledge_base"),
        { name: "Lifecycle KB", description: "test desc" },
        mockContext,
      );
      expect(createResult.isError).toBe(false);
      const created = JSON.parse(
        (createResult.content[0] as any).text.split("\n\n")[1],
      );

      // Get
      const getResult = await executeArchestraTool(
        t("get_knowledge_base"),
        { id: created.id },
        mockContext,
      );
      expect(getResult.isError).toBe(false);
      const fetched = JSON.parse((getResult.content[0] as any).text);
      expect(fetched.name).toBe("Lifecycle KB");

      // List
      const listResult = await executeArchestraTool(
        t("get_knowledge_bases"),
        {},
        mockContext,
      );
      expect(listResult.isError).toBe(false);
      const list = JSON.parse((listResult.content[0] as any).text);
      expect(list.some((kb: any) => kb.id === created.id)).toBe(true);

      // Update
      const updateResult = await executeArchestraTool(
        t("update_knowledge_base"),
        { id: created.id, name: "Updated KB" },
        mockContext,
      );
      expect(updateResult.isError).toBe(false);
      expect((updateResult.content[0] as any).text).toContain("Updated KB");

      // Delete
      const deleteResult = await executeArchestraTool(
        t("delete_knowledge_base"),
        { id: created.id },
        mockContext,
      );
      expect(deleteResult.isError).toBe(false);
      expect((deleteResult.content[0] as any).text).toContain("deleted");

      // Verify deleted
      const verifyResult = await executeArchestraTool(
        t("get_knowledge_base"),
        { id: created.id },
        mockContext,
      );
      expect(verifyResult.isError).toBe(true);
      expect((verifyResult.content[0] as any).text).toContain("not found");
    });
  });

  describe("uploaded files environment retrieval", () => {
    useMswServer(knowledgeEmbeddingHandler);

    test("moves an existing uploaded document between Default and Support search results without reindexing", async ({
      makeKnowledgeBase,
      makeAgent,
      makeLlmProviderApiKey,
    }) => {
      const organizationId = mockContext.organizationId!;
      const userId = mockContext.userId!;
      await configureKnowledgeSearch(organizationId, makeLlmProviderApiKey);
      const kb = await makeKnowledgeBase(organizationId, {
        access: { users: [userId], preset: "manage" },
      });
      const { document } = await indexKnowledgeFile({
        organizationId,
        knowledgeBaseId: kb.id,
        uploadedBy: userId,
        content: "The quokka retention policy is seven days.",
        published: false,
      });
      const support = await createEnvironment({
        organizationId,
        userId,
        data: { name: "Support" },
      });
      const engineering = await createEnvironment({
        organizationId,
        userId,
        data: { name: "Engineering" },
      });
      const agents = await Promise.all(
        [null, support.id, engineering.id].map((environmentId) =>
          makeAgent({
            organizationId,
            environmentId,
            knowledgeBaseIds: [kb.id],
            accessAllTools: false,
          }),
        ),
      );
      const query = (agent: Agent) =>
        executeArchestraTool(
          t("query_knowledge_sources"),
          { query: "quokka retention" },
          {
            ...mockContext,
            agent: { id: agent.id, name: agent.name },
          },
        );
      const expectDocument = async (agent: Agent, present: boolean) => {
        const result = await query(agent);
        if (present) {
          expect(result.isError).toBe(false);
          expect(JSON.stringify(result)).toContain(document.id);
        } else {
          expect(result.isError).toBe(true);
          expect(JSON.stringify(result)).toContain(
            "No connectors found for the assigned knowledge bases or agent",
          );
          expect(JSON.stringify(result)).not.toContain(document.id);
        }
      };
      await expectDocument(agents[0], true);
      await expectDocument(agents[1], false);
      await expectDocument(agents[2], false);

      const updated = await executeArchestraTool(
        t("update_knowledge_base"),
        {
          id: kb.id,
          uploadedFilesEnvironmentId: support.id,
        },
        mockContext,
      );
      expect(updated.isError).toBe(false);
      const supportResults = await query(agents[1]);
      expect(supportResults.isError).toBe(false);
      expect(JSON.stringify(supportResults)).toContain(document.id);
      expect(JSON.stringify(supportResults)).toContain(
        "The quokka retention policy is seven days.",
      );
      await expectDocument(agents[0], false);
      await expectDocument(agents[2], false);

      const cleared = await executeArchestraTool(
        t("update_knowledge_base"),
        {
          id: kb.id,
          uploadedFilesEnvironmentId: null,
        },
        mockContext,
      );
      expect(cleared.isError).toBe(false);
      await expectDocument(agents[0], true);
      await expectDocument(agents[1], false);
    });
  });

  // --- Knowledge Connector CRUD ---

  describe("knowledge connector CRUD", () => {
    test("create_knowledge_connector returns error when fields missing", async () => {
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        { name: "test" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__create_knowledge_connector",
      );
      expect((result.content[0] as any).text).toContain("connector_type:");
      expect((result.content[0] as any).text).toContain("config:");
    });

    test.each([{}, { authMethod: "soap_legacy" }])(
      "rejects creating Salesforce password connectors through MCP: %j",
      async (config) => {
        const result = await executeArchestraTool(
          t("create_knowledge_connector"),
          { name: "Salesforce", connector_type: "salesforce", config },
          mockContext,
        );
        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain(
          "New Salesforce connectors require OAuth client credentials",
        );
      },
    );
    test("validates Salesforce OAuth configuration through MCP", async () => {
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Salesforce",
          connector_type: "salesforce",
          config: {
            authMethod: "oauth_client_credentials",
            clientId: "consumer-key",
            loginUrl: "https://login.salesforce.com",
          },
        },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("My Domain");
    });
    test("update_knowledge_connector restarts the sync of a non-GitHub connector whose config changed, as the route does", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = mockContext.organizationId!;
      const kb = await makeKnowledgeBase(org);
      const jiraConfig = {
        type: "jira" as const,
        jiraBaseUrl: "https://test.atlassian.net",
        isCloud: true,
        projectKey: "OLD",
      };
      const connector = await makeKnowledgeBaseConnector(kb.id, org, {
        connectorType: "jira",
        config: jiraConfig,
      });
      await db
        .update(schema.knowledgeBaseConnectorsTable)
        .set({ checkpoint: { type: "jira" } as never })
        .where(eq(schema.knowledgeBaseConnectorsTable.id, connector.id));
      expect(
        (await KnowledgeBaseConnectorModel.findById(connector.id))?.checkpoint,
      ).not.toBeNull();

      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: connector.id, config: { ...jiraConfig, projectKey: "NEW" } },
        mockContext,
      );

      expect(result.isError, JSON.stringify(result.content)).toBe(false);
      expect(
        (await KnowledgeBaseConnectorModel.findById(connector.id))?.checkpoint,
      ).toBeNull();
    });

    test("preserves legacy MCP edits, requires a new secret for migration, and blocks OAuth downgrade", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const org = mockContext.organizationId!;
      const kb = await makeKnowledgeBase(org);
      const legacyConfig = {
        type: "salesforce" as const,
        loginUrl: "https://login.salesforce.com",
      };
      const connector = await makeKnowledgeBaseConnector(kb.id, org, {
        connectorType: "salesforce",
        config: legacyConfig,
      });
      const legacyEdit = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          config: { ...legacyConfig, authMethod: "soap_legacy" },
        },
        mockContext,
      );
      expect(legacyEdit.isError).toBe(false);
      const oauthConfig = {
        type: "salesforce" as const,
        authMethod: "oauth_client_credentials" as const,
        clientId: "consumer-key",
        loginUrl: "https://example.my.salesforce.com",
      };
      const migration = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: connector.id, config: oauthConfig },
        mockContext,
      );
      expect(migration.isError).toBe(true);
      expect((migration.content[0] as any).text).toContain(
        "new consumer secret",
      );
      const oauthConnector = await makeKnowledgeBaseConnector(kb.id, org, {
        connectorType: "salesforce",
        config: oauthConfig,
      });
      const downgrade = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: oauthConnector.id, config: legacyConfig },
        mockContext,
      );
      expect(downgrade.isError).toBe(true);
      expect((downgrade.content[0] as any).text).toContain(
        "cannot switch back",
      );
    });

    test("GitHub MCP filters reject unsupported create and update patterns", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const config = {
        type: "github" as const,
        githubUrl: "https://api.github.com",
        owner: "example-org",
        fileTypes: ["*.md"],
      };
      const invalid = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Invalid filter",
          connector_type: "github",
          config: { ...config, fileTypes: ["docs/*.md"] },
        },
        mockContext,
      );
      expect(invalid.isError).toBe(true);
      expect(JSON.stringify(invalid.content)).toContain(
        "Paths and glob patterns are not supported",
      );
      const kb = await makeKnowledgeBase(mockContext.organizationId!);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
        { connectorType: "github", config, enabled: false },
      );
      const update = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: connector.id, config: { ...config, fileTypes: ["Dockerfile*"] } },
        mockContext,
      );
      expect(update.isError).toBe(true);
      expect(JSON.stringify(update.content)).toContain(
        "Paths and glob patterns are not supported",
      );
      expect(
        (await KnowledgeBaseConnectorModel.findById(connector.id))?.config,
      ).toEqual(config);
    });

    test("create_knowledge_connector succeeds", async () => {
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Test Connector",
          connector_type: "jira",
          config: {
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        mockContext,
      );
      expect(result.isError).toBe(false);
      expect((result.content[0] as any).text).toContain(
        "Knowledge connector created successfully",
      );
      // Tools take no secret: the connector waits for credentials, unsynced.
      expect((result.content[0] as any).text).toContain(
        "It has no credentials yet",
      );
      const { id } = (result.structuredContent as any).knowledgeConnector;
      const stored = await KnowledgeBaseConnectorModel.findById(id);
      expect(stored?.secretId).toBeNull();
      expect(stored?.lastSyncStatus).not.toBe("queued");
    });

    test("create_knowledge_connector refuses a restricted environment the caller may not assign, as the route does", async ({
      makeAgent,
      makeCustomRole,
      makeMember,
      makeUser,
    }) => {
      const restricted = await createRestrictedEnvironment({
        organizationId: mockContext.organizationId as string,
        data: { name: "Restricted" },
      });
      const envAgent = await makeAgent({
        organizationId: mockContext.organizationId,
        environmentId: restricted.id,
      });
      // may create connectors, but not deploy to a restricted environment
      const role = await makeCustomRole(mockContext.organizationId as string, {
        permission: { knowledgeSource: ["create", "read"] },
      });
      const member = await makeUser();
      await makeMember(member.id, mockContext.organizationId as string, {
        role: role.role,
      });

      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Restricted Connector",
          connector_type: "jira",
          config: {
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        {
          ...mockContext,
          userId: member.id,
          agent: { id: envAgent.id, name: envAgent.name },
        },
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("to this environment");
    });

    test("create_knowledge_connector refuses the retired visibility and team_ids arguments", async () => {
      // Who can reach a new connector is its initial grants alone.
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Invalid Scoped Connector",
          connector_type: "jira",
          visibility: "team-scoped",
          team_ids: [crypto.randomUUID()],
          config: {
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__create_knowledge_connector",
      );
    });

    test("create_knowledge_connector rejects M-Files while its beta gate is off", async () => {
      config.kb.mfilesConnectorEnabled = false;
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "M-Files Vault",
          connector_type: "mfiles",
          config: {
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
          },
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "The M-Files connector is not enabled",
      );
    });

    test("create_knowledge_connector rejects the Application Account method while its gate is off", async () => {
      config.kb.mfilesConnectorEnabled = true;
      config.kb.mfilesOauthEnabled = false;
      const result = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "M-Files Vault",
          connector_type: "mfiles",
          config: {
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "oauth_client_credentials",
            oauthTokenEndpoint: "https://login.example.com/oauth2/v2.0/token",
            oauthAuthConfig: "Entra ID",
          },
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Application Account authentication method is not enabled",
      );
    });

    test("update_knowledge_connector rejects switching to the Application Account method while its gate is off", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      config.kb.mfilesConnectorEnabled = true;
      config.kb.mfilesOauthEnabled = false;
      const organizationId = mockContext.organizationId!;
      const kb = await makeKnowledgeBase(organizationId);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "mfiles",
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "mfiles_password_token",
          },
        },
      );

      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          config: {
            type: "mfiles",
            baseUrl: "https://mfiles.example.com/m-files",
            vaultGuid: "{11111111-2222-3333-4444-555555555555}",
            authMethod: "oauth_client_credentials",
            oauthTokenEndpoint: "https://login.example.com/oauth2/v2.0/token",
            oauthAuthConfig: "Entra ID",
          },
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Application Account authentication method is not enabled",
      );
    });

    test("get_knowledge_connectors returns empty list", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_connectors"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(false);
      expect((result.content[0] as any).text).toContain(
        "No knowledge connectors found",
      );
    });

    test("get_knowledge_connector returns error when id missing", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_connector"),
        {},
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__get_knowledge_connector",
      );
      expect((result.content[0] as any).text).toContain("id:");
    });

    test("get_knowledge_connector returns error for nonexistent id", async () => {
      const result = await executeArchestraTool(
        t("get_knowledge_connector"),
        { id: "00000000-0000-4000-8000-000000000003" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("not found");
      expect((result.content[0] as any).text).toContain(
        archestraMcpBranding.getToolName(
          TOOL_GET_KNOWLEDGE_CONNECTORS_SHORT_NAME,
        ),
      );
      expect((result._meta as any)?.archestraError?.code).toBe(
        "unknown_knowledge_connector",
      );
    });

    test("update_knowledge_connector returns error when no fields", async () => {
      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: "00000000-0000-4000-8000-000000000004" },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("At least one field");
    });

    test("full knowledge connector lifecycle", async () => {
      // Create
      const createResult = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Lifecycle Connector",
          connector_type: "jira",
          config: {
            jiraBaseUrl: "https://test.atlassian.net",
            isCloud: true,
            projectKey: "TEST",
          },
          description: "test connector",
        },
        mockContext,
      );
      expect(createResult.isError).toBe(false);
      const created = JSON.parse(
        (createResult.content[0] as any).text.split("\n\n")[1],
      );

      // Get
      const getResult = await executeArchestraTool(
        t("get_knowledge_connector"),
        { id: created.id },
        mockContext,
      );
      expect(getResult.isError).toBe(false);
      const fetched = JSON.parse((getResult.content[0] as any).text);
      expect(fetched.name).toBe("Lifecycle Connector");

      // List
      const listResult = await executeArchestraTool(
        t("get_knowledge_connectors"),
        {},
        mockContext,
      );
      expect(listResult.isError).toBe(false);
      const list = JSON.parse((listResult.content[0] as any).text);
      expect(list.some((c: any) => c.id === created.id)).toBe(true);

      // Update name
      const updateResult = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: created.id, name: "Updated Connector" },
        mockContext,
      );
      expect(updateResult.isError).toBe(false);
      expect((updateResult.content[0] as any).text).toContain(
        "Updated Connector",
      );

      // Update config
      const configUpdateResult = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: created.id,
          config: {
            type: "jira",
            jiraBaseUrl: "https://updated.atlassian.net",
            isCloud: true,
            projectKey: "UPDATED",
          },
        },
        mockContext,
      );
      expect(configUpdateResult.isError).toBe(false);

      // Delete
      const deleteResult = await executeArchestraTool(
        t("delete_knowledge_connector"),
        { id: created.id },
        mockContext,
      );
      expect(deleteResult.isError).toBe(false);
      expect((deleteResult.content[0] as any).text).toContain("deleted");

      // Verify deleted
      const verifyResult = await executeArchestraTool(
        t("get_knowledge_connector"),
        { id: created.id },
        mockContext,
      );
      expect(verifyResult.isError).toBe(true);
      expect((verifyResult.content[0] as any).text).toContain("not found");
    });

    test("GitHub MCP edits protect repository settings and preserve no-op checkpoints", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const organizationId = mockContext.organizationId!;
      const kb = await makeKnowledgeBase(organizationId);
      const defaults = {
        type: "github" as const,
        githubUrl: "https://api.github.com",
        owner: "example-org",
        repos: ["legacy-bare-repo"],
        includeIssues: true,
      };
      const config = {
        ...defaults,
        repositoryOverrides: [
          {
            repository: "example-org/legacy-bare-repo",
            includePullRequests: false,
          },
        ],
      };
      const checkpoint = {
        type: "github" as const,
        lastSyncedAt: "2026-01-15T12:00:00.000Z",
      };
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        organizationId,
        {
          connectorType: "github",
          config,
          enabled: false,
        },
      );
      await KnowledgeBaseConnectorModel.update(connector.id, { checkpoint });
      const legacyWriter = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: connector.id, config: defaults },
        mockContext,
      );
      expect(legacyWriter.isError).toBe(true);
      expect((legacyWriter.content[0] as any).text).toContain(
        "repository overrides",
      );
      const unchanged = await KnowledgeBaseConnectorModel.findById(
        connector.id,
      );
      expect(unchanged?.config).toEqual(config);
      expect(unchanged?.checkpoint).toEqual(checkpoint);

      const noOp = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          config: { ...config, fileTypes: [], excludePaths: [] },
        },
        mockContext,
      );
      expect(noOp.isError).toBe(false);
      const retained = await KnowledgeBaseConnectorModel.findById(connector.id);
      expect(retained?.checkpoint).toEqual(checkpoint);
      expect(retained?.secretId).toBe(connector.secretId);
      expect(retained?.id).toBe(connector.id);

      const changed = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: connector.id, config: { ...config, includeIssues: false } },
        mockContext,
      );
      expect(changed.isError).toBe(false);
      const resync = await KnowledgeBaseConnectorModel.findById(connector.id);
      expect(resync?.config).toMatchObject({ includeIssues: false });
      expect(resync?.checkpoint).toBeNull();
      expect(resync?.secretId).toBe(connector.secretId);
    });

    test("update_knowledge_connector refreshes document ACL when visibility changes", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeTeam,
    }) => {
      const kb = await makeKnowledgeBase(mockContext.organizationId!);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
      );
      const team = await makeTeam(
        mockContext.organizationId!,
        mockContext.userId!,
        {
          name: "Scoped Team",
        },
      );
      const document = await KbDocumentModel.create({
        organizationId: mockContext.organizationId!,
        sourceId: "ext-1",
        connectorId: connector.id,
        title: "Doc 1",
        content: "content",
        contentHash: "hash-1",
        acl: ["org:*"],
      });
      await KbChunkModel.insertMany([
        {
          documentId: document.id,
          content: "chunk 1",
          chunkIndex: 0,
          acl: ["org:*"],
        },
      ]);

      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          visibility: "team-scoped",
          team_ids: [team.id],
        },
        mockContext,
      );

      expect(result.isError).toBe(false);
      const refreshedDocument = await KbDocumentModel.findById(document.id);
      const refreshedChunks = await KbChunkModel.findByDocument(document.id);
      expect(refreshedDocument?.acl).toEqual([`team:${team.id}`]);
      expect(refreshedChunks[0]?.acl).toEqual([`team:${team.id}`]);
    });

    test("update_knowledge_connector skips ACL refresh when visibility inputs are unchanged", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(mockContext.organizationId!);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
        { legacy: { visibility: "team-scoped", teamIds: ["team-a"] } },
      );

      const refreshSpy = vi.spyOn(
        knowledgeSourceAccessControlService,
        "refreshConnectorDocumentAccessControlLists",
      );

      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          visibility: "team-scoped",
          team_ids: ["team-a"],
        },
        mockContext,
      );

      expect(result.isError).toBe(false);
      expect(refreshSpy).not.toHaveBeenCalled();
    });

    test("update_knowledge_connector rejects team-scoped connectors without team_ids", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
    }) => {
      const kb = await makeKnowledgeBase(mockContext.organizationId!);
      const connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
      );

      const result = await executeArchestraTool(
        t("update_knowledge_connector"),
        {
          id: connector.id,
          visibility: "team-scoped",
          team_ids: [],
        },
        mockContext,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "At least one team must be selected for team-scoped connectors",
      );
    });
  });

  // --- Connector <-> KB Assignment ---

  describe("knowledge connector to knowledge base assignments", () => {
    let kb: KnowledgeBase;
    let connector: KnowledgeBaseConnector;

    beforeEach(async ({ makeKnowledgeBase, makeKnowledgeBaseConnector }) => {
      kb = await makeKnowledgeBase(mockContext.organizationId!);
      connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
      );
    });

    test("assign returns error when fields missing", async () => {
      const result = await executeArchestraTool(
        t("assign_knowledge_connector_to_knowledge_base"),
        { connector_id: connector.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__assign_knowledge_connector_to_knowledge_base",
      );
      expect((result.content[0] as any).text).toContain("knowledge_base_id:");
    });

    test("unassign succeeds", async () => {
      // connector was assigned to kb by makeKnowledgeBaseConnector
      const result = await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );
      expect(result.isError).toBe(false);
      expect((result.content[0] as any).text).toContain("unassigned");
    });

    test("unassign leaves a knowledge base the caller cannot reach alone", async ({
      makeKnowledgeBase,
      makeUser,
      makeMember,
    }) => {
      // An editor may change knowledge sources, but holds no grant that
      // reaches every knowledge base.
      const editor = await makeUser();
      await makeMember(editor.id, mockContext.organizationId!, {
        role: "editor",
      });
      const stranger = await makeUser();
      const hidden = await makeKnowledgeBase(mockContext.organizationId!, {
        createdBy: stranger.id,
        access: "personal",
      });
      await AgentKnowledgeBaseModel.assign(testAgent.id, hidden.id);

      const result = await executeArchestraTool(
        t("unassign_knowledge_base_from_agent"),
        { knowledge_base_id: hidden.id, agent_id: testAgent.id },
        { ...mockContext, userId: editor.id },
      );

      expect(result.isError).toBe(true);
      expect(
        await AgentKnowledgeBaseModel.getKnowledgeBaseIds(testAgent.id),
      ).toContain(hidden.id);
    });

    test("unassign of a connector leaves a knowledge base the caller cannot reach linked, as the route does", async ({
      makeKnowledgeBase,
      makeKnowledgeBaseConnector,
      makeUser,
      makeMember,
    }) => {
      const editor = await makeUser();
      await makeMember(editor.id, mockContext.organizationId!, {
        role: "editor",
      });
      const stranger = await makeUser();
      const hidden = await makeKnowledgeBase(mockContext.organizationId!, {
        createdBy: stranger.id,
        access: "personal",
      });
      const linked = await makeKnowledgeBaseConnector(
        hidden.id,
        mockContext.organizationId!,
      );

      const result = await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: linked.id, knowledge_base_id: hidden.id },
        { ...mockContext, userId: editor.id },
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(hidden.id);
      expect(
        await KnowledgeBaseConnectorModel.getKnowledgeBaseIds(linked.id),
      ).toContain(hidden.id);
    });

    test("unassign returns error for nonexistent assignment", async () => {
      // Unassign first
      await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );
      // Try again
      const result = await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("not assigned");
    });

    test("assign and unassign lifecycle", async () => {
      // Unassign existing
      await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );

      // Reassign
      const assignResult = await executeArchestraTool(
        t("assign_knowledge_connector_to_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );
      expect(assignResult.isError).toBe(false);
      expect((assignResult.content[0] as any).text).toContain("assigned");

      // Unassign
      const unassignResult = await executeArchestraTool(
        t("unassign_knowledge_connector_from_knowledge_base"),
        { connector_id: connector.id, knowledge_base_id: kb.id },
        mockContext,
      );
      expect(unassignResult.isError).toBe(false);
      expect((unassignResult.content[0] as any).text).toContain("unassigned");
    });
  });

  // --- Agent access on the assignment tools ---

  describe("agent assignments check the target agent", () => {
    const assignmentTools = [
      { tool: "assign_knowledge_base_to_agent", argument: "knowledge_base_id" },
      {
        tool: "unassign_knowledge_base_from_agent",
        argument: "knowledge_base_id",
      },
      { tool: "assign_knowledge_connector_to_agent", argument: "connector_id" },
      {
        tool: "unassign_knowledge_connector_from_agent",
        argument: "connector_id",
      },
    ] as const;
    let kb: KnowledgeBase;
    let connector: KnowledgeBaseConnector;

    beforeEach(async ({ makeKnowledgeBase, makeKnowledgeBaseConnector }) => {
      kb = await makeKnowledgeBase(mockContext.organizationId!);
      connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
      );
    });

    const sourceId = (argument: "knowledge_base_id" | "connector_id") =>
      argument === "knowledge_base_id" ? kb.id : connector.id;

    test.for(assignmentTools)(
      "$tool treats an agent of another organization as not found",
      async ({ tool, argument }, { makeAgent, makeOrganization }) => {
        const otherOrg = await makeOrganization();
        const foreignAgent = await makeAgent({ organizationId: otherOrg.id });

        const result = await executeArchestraTool(
          t(tool),
          { [argument]: sourceId(argument), agent_id: foreignAgent.id },
          mockContext,
        );

        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain("Agent not found");
        expect(
          await AgentKnowledgeBaseModel.getKnowledgeBaseIds(foreignAgent.id),
        ).toEqual([]);
        expect(
          await AgentConnectorAssignmentModel.getConnectorIds(foreignAgent.id),
        ).toEqual([]);
      },
    );

    test.for(assignmentTools)(
      "$tool refuses a caller who may change knowledge sources but not the agent",
      async ({ tool, argument }, { makeUser, makeMember, makeCustomRole }) => {
        const organizationId = mockContext.organizationId!;
        const user = await makeUser();
        const role = await makeCustomRole(organizationId, {
          permission: { knowledgeSource: ["read", "update"] },
        });
        await makeMember(user.id, organizationId, { role: role.role });

        const result = await executeArchestraTool(
          t(tool),
          { [argument]: sourceId(argument), agent_id: testAgent.id },
          { ...mockContext, userId: user.id },
        );

        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain("permission");
        expect(
          await AgentKnowledgeBaseModel.getKnowledgeBaseIds(testAgent.id),
        ).toEqual([]);
        expect(
          await AgentConnectorAssignmentModel.getConnectorIds(testAgent.id),
        ).toEqual([]);
      },
    );
  });

  // --- KB <-> Agent Assignment ---

  describe("knowledge base to agent assignments", () => {
    let kb: KnowledgeBase;

    beforeEach(async ({ makeKnowledgeBase }) => {
      kb = await makeKnowledgeBase(mockContext.organizationId!);
    });

    test("assign returns error when fields missing", async () => {
      const result = await executeArchestraTool(
        t("assign_knowledge_base_to_agent"),
        { knowledge_base_id: kb.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__assign_knowledge_base_to_agent",
      );
      expect((result.content[0] as any).text).toContain("agent_id:");
    });

    test("assign and unassign lifecycle", async () => {
      // Assign
      const assignResult = await executeArchestraTool(
        t("assign_knowledge_base_to_agent"),
        { knowledge_base_id: kb.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(assignResult.isError).toBe(false);
      expect((assignResult.content[0] as any).text).toContain("assigned");

      // Unassign
      const unassignResult = await executeArchestraTool(
        t("unassign_knowledge_base_from_agent"),
        { knowledge_base_id: kb.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(unassignResult.isError).toBe(false);
      expect((unassignResult.content[0] as any).text).toContain("unassigned");
    });

    test("unassign returns error for nonexistent assignment", async () => {
      const result = await executeArchestraTool(
        t("unassign_knowledge_base_from_agent"),
        { knowledge_base_id: kb.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("not assigned");
    });
  });

  // --- Connector <-> Agent Assignment ---

  describe("knowledge connector to agent assignments", () => {
    let kb: KnowledgeBase;
    let connector: KnowledgeBaseConnector;

    beforeEach(async ({ makeKnowledgeBase, makeKnowledgeBaseConnector }) => {
      kb = await makeKnowledgeBase(mockContext.organizationId!);
      connector = await makeKnowledgeBaseConnector(
        kb.id,
        mockContext.organizationId!,
      );
    });

    test("assign returns error when fields missing", async () => {
      const result = await executeArchestraTool(
        t("assign_knowledge_connector_to_agent"),
        { connector_id: connector.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Validation error in archestra__assign_knowledge_connector_to_agent",
      );
      expect((result.content[0] as any).text).toContain("agent_id:");
    });

    test("assign and unassign lifecycle", async () => {
      // Assign
      const assignResult = await executeArchestraTool(
        t("assign_knowledge_connector_to_agent"),
        { connector_id: connector.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(assignResult.isError).toBe(false);
      expect((assignResult.content[0] as any).text).toContain("assigned");

      // Unassign
      const unassignResult = await executeArchestraTool(
        t("unassign_knowledge_connector_from_agent"),
        { connector_id: connector.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(unassignResult.isError).toBe(false);
      expect((unassignResult.content[0] as any).text).toContain("unassigned");
    });

    test("unassign returns error for nonexistent assignment", async () => {
      const result = await executeArchestraTool(
        t("unassign_knowledge_connector_from_agent"),
        { connector_id: connector.id, agent_id: testAgent.id },
        mockContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("not assigned");
    });
  });

  // --- Permission-sync connector grants ---

  describe("permission-sync connector grants", () => {
    let org: { id: string };
    let memberContext: ArchestraContext;
    let kb: KnowledgeBase;
    let autoSyncConnector: KnowledgeBaseConnector;

    beforeEach(
      async ({
        makeAgent,
        makeCustomRole,
        makeKnowledgeBase,
        makeKnowledgeBaseConnector,
        makeMember,
        makeOrganization,
        makeUser,
      }) => {
        org = await makeOrganization();
        const member = await makeUser();
        // Role actions permit connector CRUD; object grants decide which
        // existing connectors the member can reach.
        const role = await makeCustomRole(org.id, {
          permission: {
            knowledgeSource: ["read", "create", "update", "delete", "query"],
          },
        });
        await makeMember(member.id, org.id, { role: role.role });
        const agent = await makeAgent({
          name: "Member Agent",
          organizationId: org.id,
        });
        memberContext = {
          agent: { id: agent.id, name: agent.name },
          organizationId: org.id,
          userId: member.id,
        };
        kb = await makeKnowledgeBase(org.id);
        autoSyncConnector = await makeKnowledgeBaseConnector(kb.id, org.id, {
          connectorType: "github",
          syncPermissionsFromSource: true,
          access: "personal",
        });
      },
    );

    test("members cannot see a permission-sync connector without its grant", async () => {
      const listResult = await executeArchestraTool(
        t("get_knowledge_connectors"),
        {},
        memberContext,
      );
      expect(listResult.isError).toBeFalsy();
      expect((listResult.content[0] as any).text).not.toContain(
        autoSyncConnector.id,
      );

      const getResult = await executeArchestraTool(
        t("get_knowledge_connector"),
        { id: autoSyncConnector.id },
        memberContext,
      );
      expect(getResult.isError).toBe(true);
      expect((getResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );
    });

    test("members cannot update, delete, or assign a connector without its grant", async () => {
      const updateResult = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: autoSyncConnector.id, name: "renamed" },
        memberContext,
      );
      expect(updateResult.isError).toBe(true);
      expect((updateResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );

      const assignResult = await executeArchestraTool(
        t("assign_knowledge_connector_to_knowledge_base"),
        { connector_id: autoSyncConnector.id, knowledge_base_id: kb.id },
        memberContext,
      );
      expect(assignResult.isError).toBe(true);
      expect((assignResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );

      const deleteResult = await executeArchestraTool(
        t("delete_knowledge_connector"),
        { id: autoSyncConnector.id },
        memberContext,
      );
      expect(deleteResult.isError).toBe(true);
      expect((deleteResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );
    });

    test("a connector reader cannot update or delete it through MCP tools", async ({
      makeKnowledgeBaseConnector,
    }) => {
      const sharedConnector = await makeKnowledgeBaseConnector(kb.id, org.id, {
        connectorType: "github",
        access: { users: [memberContext.userId ?? ""], preset: "view" },
      });

      const readResult = await executeArchestraTool(
        t("get_knowledge_connector"),
        { id: sharedConnector.id },
        memberContext,
      );
      expect(readResult.isError).toBe(false);

      const updateResult = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: sharedConnector.id, name: "Changed Connector" },
        memberContext,
      );
      expect(updateResult.isError).toBe(true);
      expect((updateResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );
      expect(
        (await KnowledgeBaseConnectorModel.findById(sharedConnector.id))?.name,
      ).toBe(sharedConnector.name);

      const deleteResult = await executeArchestraTool(
        t("delete_knowledge_connector"),
        { id: sharedConnector.id },
        memberContext,
      );
      expect(deleteResult.isError).toBe(true);
      expect((deleteResult.content[0] as any).text).toContain(
        "Knowledge connector not found",
      );
      expect(
        await KnowledgeBaseConnectorModel.findById(sharedConnector.id),
      ).not.toBeNull();
    });

    test("connector creators and editors can enable permission sync", async ({
      makeKnowledgeBaseConnector,
    }) => {
      const createResult = await executeArchestraTool(
        t("create_knowledge_connector"),
        {
          name: "Member Auto-sync",
          connector_type: "github",
          sync_permissions_from_source: true,
          config: {
            githubUrl: "https://api.github.com",
            owner: "test-org",
            authMethod: "pat",
          },
        },
        memberContext,
      );
      expect(createResult.isError).toBe(false);
      expect((createResult.content[0] as any).text).toContain(
        "Knowledge connector created successfully",
      );

      // The member can edit this connector through its object grant.
      const orgWide = await makeKnowledgeBaseConnector(kb.id, org.id, {
        connectorType: "github",
        access: { users: [memberContext.userId ?? ""], preset: "edit" },
      });
      const updateResult = await executeArchestraTool(
        t("update_knowledge_connector"),
        { id: orgWide.id, visibility: "auto-sync-permissions" },
        memberContext,
      );
      expect(updateResult.isError).toBe(false);
      expect((updateResult.content[0] as any).text).toContain(
        "Knowledge connector updated",
      );
    });

    test("members still query auto-sync connectors via dynamic access", async ({
      makeAgent,
    }) => {
      const dynamicAgent = await makeAgent({
        name: "Dynamic Member Agent",
        organizationId: org.id,
        accessAllTools: true,
      });
      const querySpy = vi
        .spyOn(queryService, "query")
        .mockResolvedValueOnce([] as any);

      const result = await executeArchestraTool(
        t("query_knowledge_sources"),
        { query: "anything" },
        { ...memberContext, agent: { id: dynamicAgent.id, name: "d" } },
      );

      expect(result.isError).toBeFalsy();
      expect(querySpy).toHaveBeenCalledOnce();
      expect(querySpy.mock.calls[0][0].connectorIds).toContain(
        autoSyncConnector.id,
      );
      // The per-chunk ACL — not admin bypass — is what filters the results.
      expect(querySpy.mock.calls[0][0].bypassAcl).toBe(false);

      querySpy.mockRestore();
    });
  });

  // --- RBAC enforcement ---

  describe("RBAC enforcement", () => {
    let memberContext: ArchestraContext;

    beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
      const org = await makeOrganization();
      const member = await makeUser();
      await makeMember(member.id, org.id, { role: "member" });
      memberContext = {
        agent: { id: testAgent.id, name: testAgent.name },
        organizationId: org.id,
        userId: member.id,
      };
    });

    const mutationTools = [
      { tool: "create_knowledge_base", args: { name: "Test KB" } },
      { tool: "update_knowledge_base", args: { id: "x", name: "new" } },
      { tool: "delete_knowledge_base", args: { id: "x" } },
      {
        tool: "create_knowledge_connector",
        args: { name: "c", connector_type: "jira", config: {} },
      },
      { tool: "update_knowledge_connector", args: { id: "x", name: "new" } },
      { tool: "delete_knowledge_connector", args: { id: "x" } },
      {
        tool: "assign_knowledge_connector_to_knowledge_base",
        args: { connector_id: "x", knowledge_base_id: "y" },
      },
      {
        tool: "unassign_knowledge_connector_from_knowledge_base",
        args: { connector_id: "x", knowledge_base_id: "y" },
      },
    ];

    // Linking a knowledge source to an agent is an agent update, as on the
    // agent routes: no role gate, and the handler refuses an agent the caller
    // cannot update.
    for (const { tool, sourceArg } of [
      {
        tool: "assign_knowledge_base_to_agent",
        sourceArg: "knowledge_base_id",
      },
      {
        tool: "unassign_knowledge_base_from_agent",
        sourceArg: "knowledge_base_id",
      },
      {
        tool: "assign_knowledge_connector_to_agent",
        sourceArg: "connector_id",
      },
      {
        tool: "unassign_knowledge_connector_from_agent",
        sourceArg: "connector_id",
      },
    ]) {
      test(`${tool} refuses an agent the member cannot update`, async () => {
        const result = await executeArchestraTool(
          t(tool),
          { [sourceArg]: crypto.randomUUID(), agent_id: testAgent.id },
          memberContext,
        );
        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain("Agent not found");
      });
    }

    for (const { tool, args } of mutationTools) {
      test(`${tool} is denied for member without knowledgeSources permission`, async () => {
        const result = await executeArchestraTool(t(tool), args, memberContext);
        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain(
          "do not have permission",
        );
      });
    }

    test("mutation without userId returns error", async () => {
      const noUserContext: ArchestraContext = {
        agent: { id: testAgent.id, name: testAgent.name },
        organizationId: memberContext.organizationId,
      };
      const result = await executeArchestraTool(
        t("create_knowledge_base"),
        { name: "Test KB" },
        noUserContext,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "requires an acting user",
      );
    });
  });
});

describe("query_knowledge_sources documentFilter", () => {
  async function setup(ctxFixtures: {
    org: { id: string };
    user: { id: string };
    kbId: string;
    agentId: string;
    agentName: string;
  }) {
    return {
      agent: { id: ctxFixtures.agentId, name: ctxFixtures.agentName },
      organizationId: ctxFixtures.org.id,
      userId: ctxFixtures.user.id,
    } satisfies ArchestraContext;
  }

  test("passes the filter through to the query service", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const kb = await makeKnowledgeBase(org.id);
    await makeKnowledgeBaseConnector(kb.id, org.id);
    const agent = await makeAgent({
      name: "Filtering Agent",
      organizationId: org.id,
      knowledgeBaseIds: [kb.id],
    });

    const querySpy = vi
      .spyOn(queryService, "query")
      .mockResolvedValueOnce([
        { chunkId: "c1", content: "hit", score: 0.9, metadata: {} },
      ] as any);

    const context = await setup({
      org,
      user,
      kbId: kb.id,
      agentId: agent.id,
      agentName: agent.name,
    });

    const result = await executeArchestraTool(
      t("query_knowledge_sources"),
      {
        query: "rollback steps",
        documentFilter: { spaceKey: "DEV", labels: ["release-2.0"] },
      },
      context,
    );

    expect(result.isError).toBeFalsy();
    expect(querySpy.mock.calls[0][0].metadataFilter).toEqual({
      spaceKey: "DEV",
      labels: ["release-2.0"],
    });
    // A filter that matched something must not carry a diagnostic.
    expect(
      (result.structuredContent as { filterDiagnostic?: string })
        .filterDiagnostic,
    ).toBeUndefined();
  });

  test("an unmatched filter reports the values that do exist", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const kb = await makeKnowledgeBase(org.id);
    const connector = await makeKnowledgeBaseConnector(kb.id, org.id);
    const agent = await makeAgent({
      name: "Filtering Agent",
      organizationId: org.id,
      knowledgeBaseIds: [kb.id],
    });

    const doc = await KbDocumentModel.create({
      connectorId: connector.id,
      organizationId: org.id,
      title: "Runbook",
      content: "body",
      contentHash: "hash-diag",
      metadata: { spaceKey: "DEV" },
    });
    await KbChunkModel.insertMany([
      { documentId: doc.id, content: "body", chunkIndex: 0, acl: ["org:*"] },
    ]);

    vi.spyOn(queryService, "query").mockResolvedValueOnce([] as any);

    const context = await setup({
      org,
      user,
      kbId: kb.id,
      agentId: agent.id,
      agentName: agent.name,
    });

    const result = await executeArchestraTool(
      t("query_knowledge_sources"),
      { query: "rollback steps", documentFilter: { spaceKey: "Dev Space" } },
      context,
    );

    const diagnostic = (
      result.structuredContent as { filterDiagnostic?: string }
    ).filterDiagnostic;
    expect(diagnostic).toBeDefined();
    // The real value is named, so the model can retry with it instead of
    // concluding the knowledge base has no answer.
    expect(diagnostic).toContain("DEV");
    expect(diagnostic).toContain("spaceKey");
  });

  test("no diagnostic when an unfiltered query simply finds nothing", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const kb = await makeKnowledgeBase(org.id);
    await makeKnowledgeBaseConnector(kb.id, org.id);
    const agent = await makeAgent({
      name: "Plain Agent",
      organizationId: org.id,
      knowledgeBaseIds: [kb.id],
    });

    vi.spyOn(queryService, "query").mockResolvedValueOnce([] as any);

    const context = await setup({
      org,
      user,
      kbId: kb.id,
      agentId: agent.id,
      agentName: agent.name,
    });

    const result = await executeArchestraTool(
      t("query_knowledge_sources"),
      { query: "rollback steps" },
      context,
    );

    expect(
      (result.structuredContent as { filterDiagnostic?: string })
        .filterDiagnostic,
    ).toBeUndefined();
  });

  test("rejects a malformed filter rather than ignoring it", async ({
    makeAgent,
    makeOrganization,
    makeUser,
    makeMember,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "admin" });
    const kb = await makeKnowledgeBase(org.id);
    await makeKnowledgeBaseConnector(kb.id, org.id);
    const agent = await makeAgent({
      name: "Filtering Agent",
      organizationId: org.id,
      knowledgeBaseIds: [kb.id],
    });

    const context = await setup({
      org,
      user,
      kbId: kb.id,
      agentId: agent.id,
      agentName: agent.name,
    });

    const result = await executeArchestraTool(
      t("query_knowledge_sources"),
      { query: "rollback steps", documentFilter: { spaceKey: 42 } },
      context,
    );

    expect(result.isError).toBe(true);
  });
});
