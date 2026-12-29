import type { DocumentSeedEntry } from "@archestra/shared/document-seed";
import { QueryClient } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { chatAgentsQueryKey } from "@/lib/agent-query-keys";
import {
  agentRunQueryKey,
  myAgentRunsQueryKey,
  SIDEBAR_PINNED_RUNS,
  SIDEBAR_RECENT_RUNS,
} from "@/lib/agent-runs-query-keys";
import { authQueryKeys } from "@/lib/auth/auth.query";
import {
  conversationQueryKey,
  conversationsQueryKey,
} from "@/lib/chat/conversations-query-key";
import { connectManifestQueryKey } from "@/lib/connect-program.query";
import { connectedClientKeys } from "@/lib/connected-client.query";
import { connectedDevicesQueryKey } from "@/lib/connected-device.query";
import { applyDocumentSeeds } from "./document-seed";

const CONVERSATION = "0b8f2c1e-5a4d-4c3b-9e2f-1a2b3c4d5e6f";
const COMPOSER = {
  roster: [{ id: "a1", name: "Helper" }],
  apiKeys: [],
  availableApiKeys: [],
  models: [],
  agent: null,
};

function seeded(seeds: DocumentSeedEntry[]): QueryClient {
  const client = new QueryClient();
  applyDocumentSeeds(client, seeds);
  return client;
}

describe("applyDocumentSeeds", () => {
  it("files the sidebar's conversations under the key the sidebar reads", () => {
    const conversations = [{ id: CONVERSATION, title: "Hello" }];

    const client = seeded([
      { id: "sidebarConversations", data: conversations },
    ]);

    expect(client.getQueryData(conversationsQueryKey())).toEqual(conversations);
  });

  it("files a runs page as the first page of its infinite list", () => {
    const recent = { data: [{ id: "r1" }], total: 1 };
    const pinned = { data: [], total: 0 };

    const client = seeded([
      { id: "sidebarRecentRuns", data: recent },
      { id: "sidebarPinnedRuns", data: pinned },
    ]);

    expect(
      client.getQueryData(myAgentRunsQueryKey(SIDEBAR_RECENT_RUNS)),
    ).toEqual({ pages: [recent], pageParams: [0] });
    expect(
      client.getQueryData(myAgentRunsQueryKey(SIDEBAR_PINNED_RUNS)),
    ).toEqual({ pages: [pinned], pageParams: [0] });
  });

  it("keeps only the flag of the default-credentials status", () => {
    const client = seeded([
      { id: "defaultCredentialsStatus", data: { enabled: true } },
    ]);

    expect(client.getQueryData(authQueryKeys.defaultCredentialsEnabled())).toBe(
      true,
    );
  });

  it("files what the Connect page waits for under the keys it reads", () => {
    const clients = { appSignedIn: true, clients: [] };
    const manifest = { programVersion: "1.0.0" };

    const client = seeded([
      { id: "connectedClients", data: clients },
      { id: "connectedDevices", data: [] },
      { id: "connectManifest:windows", data: manifest },
    ]);

    expect(client.getQueryData(connectedClientKeys.mine())).toEqual(clients);
    expect(client.getQueryData(connectedDevicesQueryKey)).toEqual([]);
    expect(client.getQueryData(connectManifestQueryKey("windows"))).toEqual(
      manifest,
    );
    expect(
      client.getQueryData(connectManifestQueryKey("macos")),
    ).toBeUndefined();
  });

  it("files a run under its own id", () => {
    const run = { id: "7c9e6679-7425-40de-944b-e07fc1f90ae7", status: "done" };

    const client = seeded([{ id: "agentRun", data: run }]);

    expect(client.getQueryData(agentRunQueryKey(run.id))).toEqual(run);
  });

  it("fills a conversation and the composer it opens with", () => {
    const conversation = { id: CONVERSATION, messages: [{ id: "m1" }] };

    const client = seeded([
      { id: "conversation", data: { conversation, composer: COMPOSER } },
    ]);

    expect(client.getQueryData(conversationQueryKey(CONVERSATION))).toEqual(
      conversation,
    );
    expect(client.getQueryData(chatAgentsQueryKey)).toEqual(COMPOSER.roster);
  });

  it("fills a new chat's composer", () => {
    const client = seeded([{ id: "newChatComposer", data: COMPOSER }]);

    expect(client.getQueryData(chatAgentsQueryKey)).toEqual(COMPOSER.roster);
  });
});
