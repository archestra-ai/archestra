import { vi } from "vitest";

// The distributed cache is not started in this suite; no thread is ever muted.
vi.mock("./channel-activation", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./channel-activation")>();
  return {
    ...actual,
    getThreadMuteMarker: async () => null,
    claimThreadMuteHint: async () => false,
  };
});

// A short debounce keeps a burst test fast; the behaviour is the same.
vi.mock("./constants", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./constants")>();
  return { ...actual, CHATOPS_FOLLOW_UP_DEBOUNCE_MS: 60 };
});

import * as a2aExecutor from "@/agents/a2a-executor";
import { AgentTeamModel, ChatOpsChannelBindingModel } from "@/models";
import { describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type {
  ChatOpsProvider,
  ChatReplyOptions,
  ChatThreadMessage,
  IncomingChatMessage,
} from "@/types";
import { ChatOpsManager } from "./chatops-manager";
import { chatOpsRunRegistry } from "./chatops-run-registry";

// The real distributed cache, which holds the shared follow-up marker.
setupTestCacheManager();

const CHANNEL = "C_BURST";
const THREAD = "1796310000.000100";

describe("ChatOpsManager Slack message bursts", () => {
  async function setUp(fx: {
    makeUser: (o: { email: string }) => Promise<{ id: string }>;
    makeOrganization: () => Promise<{ id: string }>;
    makeTeam: (orgId: string, userId: string) => Promise<{ id: string }>;
    makeTeamMember: (teamId: string, userId: string) => Promise<unknown>;
    makeInternalAgent: (o: {
      organizationId: string;
    }) => Promise<{ id: string }>;
  }) {
    const org = await fx.makeOrganization();
    const alice = await fx.makeUser({ email: "alice@example.com" });
    const bob = await fx.makeUser({ email: "bob@example.com" });
    const team = await fx.makeTeam(org.id, alice.id);
    await fx.makeTeamMember(team.id, alice.id);
    await fx.makeTeamMember(team.id, bob.id);
    const agent = await fx.makeInternalAgent({ organizationId: org.id });
    await AgentTeamModel.assignTeamsToAgent(agent.id, [team.id]);
    await ChatOpsChannelBindingModel.create({
      organizationId: org.id,
      provider: "slack",
      channelId: CHANNEL,
      workspaceId: "T_BURST",
      agentId: agent.id,
    });
  }

  /** A Slack-shaped provider whose thread grows as messages are sent. */
  function slackProvider(
    options: { historyGates?: Map<string, Promise<void>> } = {},
  ) {
    const thread: ChatThreadMessage[] = [];
    const replies: ChatReplyOptions[] = [];
    const typing = { set: vi.fn(), cleared: vi.fn() };
    const emails: Record<string, string> = {
      U_ALICE: "alice@example.com",
      U_BOB: "bob@example.com",
    };
    const provider = {
      providerId: "slack",
      displayName: "Slack",
      isConfigured: () => true,
      initialize: async () => {},
      cleanup: async () => {},
      validateWebhookRequest: async () => true,
      handleValidationChallenge: () => null,
      parseWebhookNotification: async () => null,
      sendReply: async (options: ChatReplyOptions) => {
        replies.push(options);
        return "reply-id";
      },
      parseInteractivePayload: () => null,
      sendAgentSelectionCard: async () => {},
      getThreadHistory: async (params: { excludeMessageId?: string }) => {
        await options.historyGates?.get(params.excludeMessageId ?? "");
        return thread.filter((m) => m.messageId !== params.excludeMessageId);
      },
      setTypingStatus: async () => {
        typing.set();
      },
      clearTypingStatus: async () => {
        typing.cleared();
      },
      getUserEmail: async (userId: string) => emails[userId] ?? null,
      getChannelName: async () => null,
      getWorkspaceId: () => null,
      getWorkspaceName: () => null,
      hasMissingScopes: () => false,
      notifyMissingScopes: async () => {},
      downloadFiles: async () => [],
      discoverChannels: async () => null,
      addApprovalRequestForm: async () => {},
      updateApprovalRequest: async () => {},
    } as unknown as ChatOpsProvider;
    const send = (
      text: string,
      ts: string,
      senderId = "U_ALICE",
    ): IncomingChatMessage => {
      thread.push({
        messageId: ts,
        senderId,
        senderName: senderId,
        text,
        timestamp: new Date(Number.parseFloat(ts) * 1000),
        isFromBot: false,
      });
      return {
        messageId: ts,
        channelId: CHANNEL,
        workspaceId: "T_BURST",
        threadId: THREAD,
        senderId,
        senderName: senderId,
        text,
        rawText: text,
        timestamp: new Date(Number.parseFloat(ts) * 1000),
        isThreadReply: true,
        metadata: {
          channelType: "channel",
          conversationType: "channel",
          botMentioned: true,
        },
      };
    };
    return { provider, replies, send, typing, emails };
  }

  function answer(text: string) {
    const id = crypto.randomUUID();
    return {
      text,
      messageId: id,
      finishReason: "stop",
      responseUiMessage: {
        id,
        role: "assistant" as const,
        parts: [{ type: "text" as const, text }],
      },
    };
  }

  /** A model call that runs until its request is cancelled, like a real stream. */
  function untilAborted(signal?: AbortSignal): Promise<never> {
    return new Promise((_resolve, reject) => {
      signal?.addEventListener("abort", () =>
        reject(Object.assign(new Error("aborted"), { name: "AbortError" })),
      );
    });
  }

  test("a burst of three messages gets one reply and the last run sees all three", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    const signals: Array<AbortSignal | undefined> = [];
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async (params) => {
        signals.push(params.abortSignal);
        // Only the first message's run is in flight long enough to be cancelled.
        if (signals.length === 1) return untilAborted(params.abortSignal);
        return answer("Made the badges compact.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("make badges more concise", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const second = manager.processMessage({
      message: send("or like compact i mean", "1796310101.000200"),
      provider,
    });
    const third = manager.processMessage({
      message: send("don't need to take up extra line", "1796310102.000300"),
      provider,
    });
    const results = await Promise.all([first, second, third]);

    expect(results.every((r) => r.success)).toBe(true);
    // The first run's model request was cancelled; the second never started.
    expect(signals[0]?.aborted).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(2);
    // One reply for the burst, from the final run.
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("Made the badges compact.");
    // The final run's context holds every message of the burst.
    const finalMessage = executeSpy.mock.calls[1][0].message;
    expect(finalMessage).toContain("make badges more concise");
    expect(finalMessage).toContain("or like compact i mean");
    expect(finalMessage).toContain("don't need to take up extra line");
    expect(finalMessage).toContain("reply once");
  });

  test("tells the final run which tools a cancelled run had already started", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    let calls = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async (params) => {
        calls += 1;
        if (calls === 1) {
          await params.onUiMessageChunk?.({
            type: "tool-input-available",
            toolCallId: "call-1",
            toolName: "steer_agent_run",
            input: {},
          });
          return untilAborted(params.abortSignal);
        }
        return answer("Done.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("steer the run", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const second = manager.processMessage({
      message: send("also this", "1796310101.000200"),
      provider,
    });
    await Promise.all([first, second]);

    expect(replies).toHaveLength(1);
    expect(executeSpy.mock.calls[1][0].message).toContain("steer_agent_run");
  });

  test("a newer message ends a follow-up's wait for the cancelled run to finish", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    // The first run is slow to tear down: it ignores the cancel until released.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        return answer("Done.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("one", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    let secondSettled = false;
    const second = manager
      .processMessage({
        message: send("two", "1796310101.000200"),
        provider,
      })
      .then((result) => {
        secondSettled = true;
        return result;
      });
    // Past the debounce, the second run now waits on the first one's teardown.
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(secondSettled).toBe(false);
    const third = manager.processMessage({
      message: send("three", "1796310102.000300"),
      provider,
    });

    // The second run gives way at once, long before the settle timeout.
    await vi.waitFor(() => expect(secondSettled).toBe(true), { timeout: 1000 });
    releaseFirst();
    await Promise.all([first, second, third]);

    expect(replies).toHaveLength(1);
    expect(executeSpy).toHaveBeenCalledTimes(2);
  });

  test("a follow-up handled by another replica still gets the only reply", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    // The second message is handled by a replica whose registry has never
    // seen the first run, so nothing is cancelled in process.
    const realRegister = chatOpsRunRegistry.register.bind(chatOpsRunRegistry);
    let registrations = 0;
    const registerSpy = vi
      .spyOn(chatOpsRunRegistry, "register")
      .mockImplementation((key, options) =>
        realRegister(key, ++registrations === 2 ? undefined : options),
      );
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
          return answer("Stale answer to the first message.");
        }
        return answer("Answer to the whole burst.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("make badges more concise", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const second = await manager.processMessage({
      message: send("or like compact i mean", "1796310101.000200"),
      provider,
    });
    // The first replica's model call finishes only now, after the reply.
    releaseFirst();
    const firstResult = await first;
    registerSpy.mockRestore();

    expect(second.success).toBe(true);
    expect(firstResult.success).toBe(true);
    expect(firstResult.agentResponse).toBe("");
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("Answer to the whole burst.");
  });

  test("a message delivered out of order after a newer one was answered gets no reply", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue(answer("Answer to the newest message."));
    const manager = new ChatOpsManager();

    const newest = send("the newest message", "1796310102.000300");
    const older = send("an older message", "1796310100.000100");
    await manager.processMessage({ message: newest, provider });
    // Nothing is in flight any more: only the shared marker remembers it.
    const late = await manager.processMessage({ message: older, provider });

    expect(late.success).toBe(true);
    expect(late.agentResponse).toBe("");
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("Answer to the newest message.");
  });

  test("a late message does no work and leaves the typing indicator alone", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, send, typing } = slackProvider();
    vi.spyOn(a2aExecutor, "executeA2AMessage").mockResolvedValue(
      answer("Answer to the newest message."),
    );
    const manager = new ChatOpsManager();

    await manager.processMessage({
      message: send("newest", "1796310102.000300"),
      provider,
    });
    typing.set.mockClear();
    typing.cleared.mockClear();
    await manager.processMessage({
      message: send("older", "1796310100.000100"),
      provider,
    });

    // A processing status set for the stale message would never be cleared.
    expect(typing.set).not.toHaveBeenCalled();
    expect(typing.cleared).not.toHaveBeenCalled();
  });

  test("a follow-up still preparing its turn already stops an earlier answer from posting", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    // The follow-up is held while it loads the thread history, before it
    // reaches the run registry.
    let releaseHistory!: () => void;
    const historyGate = new Promise<void>((resolve) => {
      releaseHistory = resolve;
    });
    const { provider, replies, send } = slackProvider({
      historyGates: new Map([["1796310101.000200", historyGate]]),
    });
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let calls = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        calls += 1;
        if (calls === 1) {
          await firstGate;
          return answer("Stale answer to the first message.");
        }
        return answer("Answer to the whole burst.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("make badges more concise", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const second = manager.processMessage({
      message: send("or like compact i mean", "1796310101.000200"),
      provider,
    });
    // Let the follow-up be admitted, then finish the first turn while the
    // follow-up is still loading history.
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseFirst();
    const firstResult = await first;
    releaseHistory();
    await second;

    expect(firstResult.agentResponse).toBe("");
    expect(replies).toHaveLength(1);
    expect(replies[0].text).toContain("Answer to the whole burst.");
  });

  test("a follow-up that fails the access check clears the thread's working indicator", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send, typing, emails } = slackProvider();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async () => {
        await firstGate;
        return answer("Answer that must not post.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("first", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    // The sender loses access to the agent before their follow-up arrives: they
    // are now a known user outside the agent's teams.
    const outsider = await makeUser({ email: "outsider@example.com" });
    emails.U_ALICE = outsider.email;
    typing.cleared.mockClear();
    const followUp = await manager.processMessage({
      message: send("second", "1796310101.000200"),
      provider,
    });
    // The follow-up's own clear is what is asserted below, so release the
    // earlier answer only after noting how many clears happened so far.
    const clearsAfterFollowUp = typing.cleared.mock.calls.length;
    releaseFirst();
    await first;

    // The follow-up gets no run, and the earlier answer stands down: nobody
    // is left to clear the indicator, so the follow-up clears it.
    expect(followUp.success).toBe(false);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(
      replies.some((reply) => reply.text.includes("Answer that must not post")),
    ).toBe(false);
    expect(clearsAfterFollowUp).toBeGreaterThan(0);
  });

  test("a denied follow-up leaves the indicator to a newer message's run", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send, typing } = slackProvider();
    const outsider = await makeUser({ email: "outsider@example.com" });
    // The second message's access check stalls, then fails.
    let releaseDenial!: () => void;
    const denialGate = new Promise<void>((resolve) => {
      releaseDenial = resolve;
    });
    const memberEmail = provider.getUserEmail.bind(provider);
    let emailLookups = 0;
    provider.getUserEmail = async (userId) => {
      emailLookups += 1;
      if (emailLookups === 2) {
        await denialGate;
        return outsider.email;
      }
      return memberEmail(userId);
    };
    let releaseThird!: () => void;
    const thirdGate = new Promise<void>((resolve) => {
      releaseThird = resolve;
    });
    let calls = 0;
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async (params) => {
        calls += 1;
        if (calls === 1) return untilAborted(params.abortSignal);
        await thirdGate;
        return answer("Answer to the third message.");
      });
    const manager = new ChatOpsManager();

    const first = manager.processMessage({
      message: send("first", "1796310100.000100"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const second = manager.processMessage({
      message: send("second", "1796310101.000200"),
      provider,
    });
    await vi.waitFor(() => expect(emailLookups).toBe(2));
    // The third message overtakes the second and starts the run that owns the
    // indicator.
    const third = manager.processMessage({
      message: send("third", "1796310102.000300"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(2));
    typing.cleared.mockClear();

    releaseDenial();
    const secondResult = await second;

    expect(secondResult.success).toBe(false);
    // The third run is still working, so its indicator must stay.
    expect(typing.cleared).not.toHaveBeenCalled();

    releaseThird();
    await Promise.all([first, third]);
    // Nobody but the third message's run answered the thread.
    expect(
      replies.filter((reply) => reply.text.includes("Answer to the third")),
    ).toHaveLength(1);
    expect(
      replies.filter(
        (reply) =>
          reply.text.includes("Answer to the third") ||
          reply.text.includes("hasn't been shared with you"),
      ),
    ).toHaveLength(replies.length);
  });

  test("answers each sender: another person's message does not cancel the run", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockImplementation(async (params) => {
        await new Promise((resolve) => setTimeout(resolve, 80));
        if (params.abortSignal?.aborted) throw new Error("aborted");
        return answer("Reply");
      });
    const manager = new ChatOpsManager();

    const alice = manager.processMessage({
      message: send("alice asks", "1796310100.000100", "U_ALICE"),
      provider,
    });
    await vi.waitFor(() => expect(executeSpy).toHaveBeenCalledTimes(1));
    const bob = manager.processMessage({
      message: send("bob asks", "1796310101.000200", "U_BOB"),
      provider,
    });
    await Promise.all([alice, bob]);

    expect(executeSpy).toHaveBeenCalledTimes(2);
    expect(replies).toHaveLength(2);
  });

  test("a single message runs at once with no burst note", async ({
    makeUser,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeInternalAgent,
  }) => {
    await setUp({
      makeUser,
      makeOrganization,
      makeTeam,
      makeTeamMember,
      makeInternalAgent,
    });
    const { provider, replies, send } = slackProvider();
    const executeSpy = vi
      .spyOn(a2aExecutor, "executeA2AMessage")
      .mockResolvedValue(answer("Hello!"));
    const manager = new ChatOpsManager();

    const result = await manager.processMessage({
      message: send("hi", "1796310100.000100"),
      provider,
    });

    expect(result.success).toBe(true);
    expect(executeSpy).toHaveBeenCalledTimes(1);
    expect(replies).toHaveLength(1);
    expect(executeSpy.mock.calls[0][0].message).not.toContain("reply once");
  });
});
