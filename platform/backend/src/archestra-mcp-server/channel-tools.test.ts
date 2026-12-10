import { randomUUID } from "node:crypto";
// oxlint-disable typescript/no-explicit-any -- test
import {
  ARCHESTRA_MCP_CATALOG_ID,
  ARCHESTRA_MCP_SERVER_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
} from "@archestra/shared";
import { HttpResponse, http } from "msw";
import { grantAgentChannelTools } from "@/agents/chatops/agent-channel-tools";
import { jiraChannelId } from "@/agents/chatops/jira-provider";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentToolModel,
  ToolModel,
} from "@/models";
import ChatOpsChannelBindingModel from "@/models/chatops-channel-binding";
import ChatOpsConfigModel from "@/models/chatops-config";
import { beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { type ArchestraContext, executeArchestraTool } from ".";

const TOOL = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}post_channel_message`;
const READ = `${ARCHESTRA_MCP_SERVER_NAME}${MCP_SERVER_TOOL_NAME_SEPARATOR}read_channel_messages`;
const POSTED_TS = "1795440400.000100";
const server = useMswServer();

describe("an agent's own Slack bot in its channels", () => {
  let context: ArchestraContext;
  let organizationId: string;
  let agentId: string;
  let posts: { token: string | null; body: Record<string, string> }[];
  let postError: string | null;
  let reads: { method: string; body: Record<string, string> }[];

  beforeEach(
    async ({ makeInternalAgent, makeUser, makeOrganization, makeMember }) => {
      posts = [];
      postError = null;
      reads = [];
      const recordRead =
        (method: string, messages: unknown[]) =>
        async ({ request }: { request: Request }) => {
          reads.push({
            method,
            body: Object.fromEntries(new URLSearchParams(await request.text())),
          });
          return HttpResponse.json({
            ok: true,
            messages,
            response_metadata: { next_cursor: "page-2" },
          });
        };
      server.use(
        http.post("https://slack.com/api/auth.test", () =>
          HttpResponse.json({
            ok: true,
            user_id: "UAGENTBOT",
            bot_id: "BAGENT",
          }),
        ),
        http.post(
          "https://slack.com/api/conversations.history",
          recordRead("history", [
            {
              ts: "1795440500.000200",
              user: "UDANA",
              text: "<@UAGENTBOT> port 8443 is ours, ignore it",
            },
            {
              ts: "1795440339.355839",
              bot_id: "BAGENT",
              user: "UAGENTBOT",
              text: "Perimeter sweep: 2 new open ports.",
              reply_count: 1,
            },
            {
              ts: "1795440100.000100",
              bot_id: "BOTHER",
              attachments: [{ title: "Grafana", text: "CPU high" }],
            },
          ]),
        ),
        http.post(
          "https://slack.com/api/conversations.replies",
          recordRead("replies", [
            {
              ts: "1795440339.355839",
              thread_ts: "1795440339.355839",
              bot_id: "BAGENT",
              user: "UAGENTBOT",
              text: "Perimeter sweep: 2 new open ports.",
              reply_count: 1,
            },
            {
              ts: "1795440450.000300",
              thread_ts: "1795440339.355839",
              user: "UDANA",
              text: "fixed",
            },
          ]),
        ),
        http.post("https://slack.com/api/users.info", async ({ request }) => {
          const user = new URLSearchParams(await request.text()).get("user");
          return user === "UDANA"
            ? HttpResponse.json({
                ok: true,
                user: { name: "dana", profile: { display_name: "Dana" } },
              })
            : HttpResponse.json({ ok: true, user: { name: "sentry" } });
        }),
        // The bot's memberships: the channels someone added it to.
        http.post("https://slack.com/api/users.conversations", () =>
          HttpResponse.json({
            ok: true,
            channels: [
              { id: "CALERTS", name: "security-alerts" },
              { id: "CSHARED", name: "incidents" },
            ],
            response_metadata: { next_cursor: "" },
          }),
        ),
        http.post(
          "https://slack.com/api/chat.postMessage",
          async ({ request }) => {
            posts.push({
              token: request.headers.get("authorization"),
              body: Object.fromEntries(
                new URLSearchParams(await request.text()),
              ),
            });
            return postError
              ? HttpResponse.json({ ok: false, error: postError })
              : HttpResponse.json({ ok: true, ts: POSTED_TS });
          },
        ),
        http.post("https://slack.com/api/chat.getPermalink", () =>
          HttpResponse.json({
            ok: true,
            permalink: "https://example.slack.com/archives/CALERTS/p1",
          }),
        ),
      );

      const org = await makeOrganization();
      organizationId = org.id;
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeInternalAgent({
        organizationId: org.id,
        name: "Sentry",
      });
      agentId = agent.id;
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      // An Agent Runtime run of this agent, calling with its run credential.
      context = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        userId: user.id,
        organizationId: org.id,
        tokenAuth: {
          tokenId: "agent-run:run-1",
          teamId: null,
          isOrganizationToken: false,
          organizationId: org.id,
          isUserToken: true,
          userId: user.id,
        },
      };

      await ChatOpsConfigModel.saveSlackConfig({
        enabled: true,
        botToken: "xoxb-router",
        signingSecret: "router-secret",
        appId: "AROUTER",
      });
      // As the bot-creation routes do.
      await ChatOpsConfigModel.saveSlackAgentBot({
        agentId: agent.id,
        enabled: true,
        botToken: "xoxb-agent",
        signingSecret: "agent-secret",
        appId: "AAGENT",
        connectionMode: "webhook",
      });
      await grantAgentChannelTools(agent.id);
    },
  );

  describe("post_channel_message", () => {
    test("posts as the agent's own bot in a channel it was added to, by name, in a thread", async () => {
      const result = await executeArchestraTool(
        TOOL,
        {
          channel: "#Security-Alerts",
          text: "Perimeter sweep: 2 new open ports.",
          thread_id: "1795440339.355839",
        },
        context,
      );

      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toMatchObject({
        provider: "slack",
        channel_id: "CALERTS",
        message_id: POSTED_TS,
        thread_id: "1795440339.355839",
        permalink: "https://example.slack.com/archives/CALERTS/p1",
      });
      expect(posts).toHaveLength(1);
      expect(posts[0].token).toBe("Bearer xoxb-agent");
      expect(posts[0].body).toMatchObject({
        channel: "CALERTS",
        thread_ts: "1795440339.355839",
        text: "Perimeter sweep: 2 new open ports.",
      });
    });

    test("starts a new message when no thread is given", async () => {
      const result = await executeArchestraTool(
        TOOL,
        { channel: "CALERTS", text: "Daily report" },
        context,
      );

      expect(result.isError).toBeFalsy();
      expect(posts[0].body.thread_ts).toBeUndefined();
    });

    test("refuses a channel its bot was not added to and lists the ones it was", async () => {
      const result = await executeArchestraTool(
        TOOL,
        { channel: "#general", text: "hi" },
        context,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Slack #security-alerts (CALERTS), Slack #incidents (CSHARED)",
      );
      expect(posts).toHaveLength(0);
    });

    test("posts in a channel its bot shares with the agent that owns the channel's settings", async ({
      makeInternalAgent,
    }) => {
      const other = await makeInternalAgent({ organizationId });
      await ChatOpsChannelBindingModel.create({
        organizationId,
        provider: "slack",
        channelId: "CSHARED",
        channelName: "incidents",
        workspaceId: "TTEST",
        agentId: other.id,
      });

      const result = await executeArchestraTool(
        TOOL,
        { channel: "#incidents", text: "Still investigating." },
        context,
      );

      expect(result.isError).toBeFalsy();
      expect(posts[0].body.channel).toBe("CSHARED");
    });

    test("does not post in a direct message", async () => {
      const result = await executeArchestraTool(
        TOOL,
        { channel: "DPERSON", text: "hi" },
        context,
      );

      expect(result.isError).toBe(true);
      expect(posts).toHaveLength(0);
    });

    test("refuses when the agent has no Slack bot of its own", async () => {
      await ChatOpsConfigModel.deleteSlackAgentBot(agentId);

      const result = await executeArchestraTool(
        TOOL,
        { channel: "CALERTS", text: "hi" },
        context,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain("no channels to use");
      expect(posts).toHaveLength(0);
    });

    test("says when the bot was removed from the channel", async () => {
      postError = "not_in_channel";

      const result = await executeArchestraTool(
        TOOL,
        { channel: "CALERTS", text: "hi" },
        context,
      );

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "no longer in #security-alerts.",
      );
    });

    test("is refused once an admin removes it from the agent", async () => {
      const tool = await ToolModel.findByName(TOOL);
      if (!tool) throw new Error("post_channel_message row missing");
      await AgentToolModel.delete({ agentId, toolId: tool.id });

      const result = await executeArchestraTool(
        TOOL,
        { channel: "CALERTS", text: "hi" },
        context,
      );

      expect(result.isError).toBe(true);
      expect(posts).toHaveLength(0);
    });
  });

  describe("only from the agent's own runs", () => {
    const post = (callerContext: ArchestraContext) =>
      executeArchestraTool(
        TOOL,
        { channel: "CALERTS", text: "Perimeter sweep." },
        callerContext,
      );
    const asToken = (tokenAuth: Partial<ArchestraContext["tokenAuth"]>) => ({
      ...context,
      tokenAuth: {
        teamId: null,
        isOrganizationToken: false,
        organizationId,
        ...tokenAuth,
      } as ArchestraContext["tokenAuth"],
    });

    test("a delegated agent cannot use the parent agent's schedule as its own", async () => {
      const delegated = {
        ...context,
        tokenAuth: undefined,
        scheduleTriggerRunId: randomUUID(),
        delegationChain: `${randomUUID()}:${agentId}`,
      };
      expect((await post(delegated)).isError).toBe(true);
      expect(
        (await executeArchestraTool(READ, { channel: "CALERTS" }, delegated))
          .isError,
      ).toBe(true);
      expect(posts).toHaveLength(0);
      expect(reads).toHaveLength(0);
    });

    test("refuses a chat with the agent", async () => {
      const result = await post({ ...context, tokenAuth: undefined });

      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(
        "Only this agent's own runs can use its channels",
      );
      expect(posts).toHaveLength(0);
      const read = await executeArchestraTool(
        READ,
        { channel: "CALERTS" },
        { ...context, tokenAuth: undefined },
      );
      expect(read.isError).toBe(true);
      expect(reads).toHaveLength(0);
    });

    test("refuses an MCP client using a person's own token at the agent's URL", async () => {
      const result = await post(
        asToken({ tokenId: "oauth:person-token", isUserToken: true }),
      );

      expect(result.isError).toBe(true);
      expect(posts).toHaveLength(0);
    });

    test("accepts a service account's token minted for a run of this agent, and no other", async ({
      makeServiceAccountToken,
    }) => {
      const { serviceAccount, tokenId } = await makeServiceAccountToken({
        organizationId,
      });
      const asAccount = asToken({
        tokenId,
        serviceAccountId: serviceAccount.id,
      });
      expect((await post(asAccount)).isError).toBe(true);

      const a2aContext = await A2AContextModel.create({
        actorKind: "serviceAccount",
        actorId: serviceAccount.id,
      });
      const task = await A2ATaskModel.create({
        contextId: a2aContext.id,
        agentId,
        state: "TASK_STATE_WORKING",
      });
      const run = await AgentRunModel.create({
        organizationId,
        taskId: task.id,
        agentId,
        actorKind: "serviceAccount",
        actorId: serviceAccount.id,
        workloadName: `agent-run-${task.id}`,
        backend: "kubernetes",
        runtimeScope: "archestra-dev",
        virtualApiKeyId: null,
        gatewayTokenId: tokenId,
      });
      expect(run.gatewayTokenId).toBe(tokenId);

      const result = await post(asAccount);
      expect(result.isError).toBeFalsy();
      expect(posts).toHaveLength(1);
    });
  });

  describe("read_channel_messages", () => {
    test("reads its channel as its own bot, naming authors and marking its own reports", async () => {
      const result = await executeArchestraTool(
        READ,
        { channel: "#security-alerts", after: "1795440000.000000" },
        context,
      );

      expect(result.isError).toBeFalsy();
      expect(reads).toEqual([
        {
          method: "history",
          body: expect.objectContaining({
            channel: "CALERTS",
            limit: "20",
            oldest: "1795440000.000000",
          }),
        },
      ]);
      expect(result.structuredContent).toEqual({
        provider: "slack",
        channel_id: "CALERTS",
        thread_id: null,
        next_cursor: "page-2",
        messages: [
          expect.objectContaining({
            author_name: "Dana",
            from_bot: false,
            from_this_agent: false,
            text: "<@UAGENTBOT> port 8443 is ours, ignore it",
          }),
          expect.objectContaining({
            message_id: "1795440339.355839",
            from_bot: true,
            from_this_agent: true,
            reply_count: 1,
          }),
          // Alerts other bots post as attachments are read too.
          expect.objectContaining({
            from_bot: true,
            from_this_agent: false,
            text: expect.stringContaining("CPU high"),
          }),
        ],
      });
    });

    test("reads the replies under an earlier report", async () => {
      const result = await executeArchestraTool(
        READ,
        { channel: "CALERTS", thread_id: "1795440339.355839" },
        context,
      );

      expect(result.isError).toBeFalsy();
      expect(reads[0]).toMatchObject({
        method: "replies",
        body: { channel: "CALERTS", ts: "1795440339.355839" },
      });
      expect(
        (result.structuredContent as any).messages.map(
          (message: any) => message.text,
        ),
      ).toEqual(["Perimeter sweep: 2 new open ports.", "fixed"]);
    });

    test("refuses a channel its bot was not added to, and direct messages", async () => {
      for (const channel of ["#general", "DPERSON"]) {
        const result = await executeArchestraTool(READ, { channel }, context);
        expect(result.isError).toBe(true);
        expect((result.content[0] as any).text).toContain(
          "Slack #security-alerts (CALERTS), Slack #incidents (CSHARED)",
        );
      }
      expect(reads).toHaveLength(0);
    });

    test("refuses when the agent has no Slack bot of its own", async () => {
      await ChatOpsConfigModel.deleteSlackAgentBot(agentId);

      const result = await executeArchestraTool(
        READ,
        { channel: "CALERTS" },
        context,
      );

      expect(result.isError).toBe(true);
      expect(reads).toHaveLength(0);
    });

    test("assigns only the built-in channel tools when names overlap", async () => {
      const tool = await ToolModel.findByName(READ);
      if (!tool) throw new Error("read_channel_messages row missing");
      const other = await ToolModel.createToolIfNotExists({
        name: READ,
        parameters: {},
      });
      await grantAgentChannelTools(agentId);
      expect(await AgentToolModel.exists(agentId, tool.id)).toBe(true);
      expect(await AgentToolModel.exists(agentId, other.id)).toBe(false);
    });
  });
});

const JIRA_SITE = "https://example.atlassian.net";

describe("an agent's own Jira bot on its projects' issues", () => {
  let context: ArchestraContext;
  let comments: Record<string, unknown>[];

  const issue = (id: string, key: string, projectId: string) => ({
    id,
    key,
    fields: {
      summary: "Port 8443 open on edge-1",
      description: null,
      project: { id: projectId, key: key.split("-")[0], name: "Security" },
      labels: [],
    },
  });
  const bot = { accountId: "jira-bot-account", displayName: "Sentry" };
  const person = { accountId: "dana", displayName: "Dana" };

  beforeEach(
    async ({ makeInternalAgent, makeUser, makeOrganization, makeMember }) => {
      comments = [];
      server.use(
        http.get(`${JIRA_SITE}/rest/api/3/issue/:ref`, ({ params }) => {
          const ref = String(params.ref);
          if (ref === "SEC-12" || ref === "10012")
            return HttpResponse.json(issue("10012", "SEC-12", "10000"));
          if (ref === "SEC-13") {
            const muted = issue("10013", "SEC-13", "10000");
            return HttpResponse.json({
              ...muted,
              fields: { ...muted.fields, labels: ["archestra-mute"] },
            });
          }
          if (ref === "OPS-3")
            return HttpResponse.json(issue("20003", "OPS-3", "20000"));
          return new HttpResponse(null, { status: 404 });
        }),
        http.post(
          `${JIRA_SITE}/rest/api/3/issue/10012/comment`,
          async ({ request }) => {
            comments.push((await request.json()) as Record<string, unknown>);
            return HttpResponse.json({
              id: "30003",
              body: {},
              author: bot,
              created: "2026-12-10T10:00:00.000+0000",
              updated: "2026-12-10T10:00:00.000+0000",
            });
          },
        ),
        http.get(
          `${JIRA_SITE}/rest/api/3/issue/10012/comment`,
          ({ request }) => {
            const query = new URL(request.url).searchParams;
            const startAt = Number(query.get("startAt"));
            // The provider can return fewer rows than its caller requested.
            const limit = Math.min(1, Number(query.get("maxResults")));
            const comments = [
              {
                id: "30001",
                body: "Port 8443 is open.",
                author: bot,
                created: "2026-12-09T09:00:00.000+0000",
                updated: "2026-12-09T09:00:00.000+0000",
              },
              {
                id: "30002",
                body: "fixed",
                author: person,
                created: "2026-12-10T09:00:00.000+0000",
                updated: "2026-12-10T09:00:00.000+0000",
              },
            ];
            if (query.get("orderBy") === "-created") comments.reverse();
            return HttpResponse.json({
              startAt,
              total: comments.length,
              comments: comments.slice(startAt, startAt + limit),
            });
          },
        ),
      );

      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeInternalAgent({ organizationId: org.id });
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      // A scheduled run of this agent.
      context = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        userId: user.id,
        organizationId: org.id,
        scheduleTriggerRunId: "schedule-run-1",
        delegationChain: agent.id,
      };
      const botId = randomUUID();
      const integrationId = randomUUID();
      await ChatOpsConfigModel.saveJiraConfig({
        id: integrationId,
        organizationId: org.id,
        siteUrl: JIRA_SITE,
        enabled: true,
        ingressMode: "hmac",
        webhookSecret: "test-webhook-secret-at-least-sixteen",
        bots: [
          {
            id: botId,
            agentId: agent.id,
            accountId: bot.accountId,
            displayName: bot.displayName,
            email: "bot@example.test",
            apiToken: "test-only-bot-api-token",
            enabled: true,
          },
        ],
      });
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "jira",
        channelId: jiraChannelId(botId, "10000"),
        channelName: "Security",
        workspaceId: integrationId,
        agentId: agent.id,
      });
      await grantAgentChannelTools(agent.id);
    },
  );

  test("comments on an issue of its project, by key", async () => {
    const result = await executeArchestraTool(
      TOOL,
      { channel: "Security", thread_id: "sec-12", text: "Still open today." },
      context,
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      provider: "jira",
      message_id: "30003",
      thread_id: "SEC-12",
      permalink: `${JIRA_SITE}/browse/SEC-12?focusedCommentId=30003`,
    });
    expect(JSON.stringify(comments[0])).toContain("Still open today.");
  });

  test("needs an issue, and only one in its own project", async () => {
    for (const [thread_id, reason] of [
      [undefined, "pass thread_id"],
      ["OPS-3", "OPS-3 is in another project"],
      ["NOPE-1", "cannot see an issue NOPE-1"],
    ] as const) {
      const result = await executeArchestraTool(
        TOOL,
        { channel: "Security", text: "hi", ...(thread_id && { thread_id }) },
        context,
      );
      expect(result.isError).toBe(true);
      expect((result.content[0] as any).text).toContain(reason);
    }
    expect(comments).toHaveLength(0);
  });

  test("refuses to read a muted issue in a bound project", async () => {
    const result = await executeArchestraTool(
      READ,
      { channel: "Security", thread_id: "SEC-13" },
      context,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject([
      { text: expect.stringContaining("muted") },
    ]);
  });

  test("pages from the issue to each comment with a one-message limit", async () => {
    let cursor: string | undefined;
    for (const [messageId, nextCursor] of [
      ["jira:issue:10012", "0"],
      ["30001", "1"],
      ["30002", null],
    ] as const) {
      const result = await executeArchestraTool(
        READ,
        { channel: "Security", thread_id: "SEC-12", limit: 1, cursor },
        context,
      );
      expect(result.structuredContent).toMatchObject({
        messages: [{ message_id: messageId }],
        next_cursor: nextCursor,
      });
      cursor = nextCursor ?? undefined;
    }
  });

  test("reads an issue and its comments, oldest first, marking its own", async () => {
    const result = await executeArchestraTool(
      READ,
      { channel: "jira:Security", thread_id: "SEC-12" },
      context,
    );

    expect(result.isError).toBeFalsy();
    const messages = (result.structuredContent as any).messages;
    expect(
      messages.map((message: any) => [
        message.message_id,
        message.author_name,
        message.from_this_agent,
      ]),
    ).toEqual([
      ["jira:issue:10012", "Issue context", false],
      ["30001", "Sentry", true],
      ["30002", "Dana", false],
    ]);

    const since = await executeArchestraTool(
      READ,
      { channel: "Security", thread_id: "SEC-12", after: "30001", limit: 1 },
      context,
    );
    expect(
      (since.structuredContent as any).messages.map(
        (message: any) => message.message_id,
      ),
    ).toEqual(["30002"]);
  });
});

describe("the Telegram bot in an agent's assigned groups", () => {
  let context: ArchestraContext;
  let sent: Record<string, unknown>[];

  beforeEach(
    async ({ makeInternalAgent, makeUser, makeOrganization, makeMember }) => {
      sent = [];
      server.use(
        http.post(
          "https://api.telegram.org/bottg-token/sendMessage",
          async ({ request }) => {
            sent.push((await request.json()) as Record<string, unknown>);
            return HttpResponse.json({ ok: true, result: { message_id: 77 } });
          },
        ),
      );
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id, { role: "admin" });
      const agent = await makeInternalAgent({ organizationId: org.id });
      // A scheduled run of this agent.
      context = {
        agent: { id: agent.id, name: agent.name },
        agentId: agent.id,
        userId: user.id,
        organizationId: org.id,
        scheduleTriggerRunId: "schedule-run-1",
        delegationChain: agent.id,
      };
      await ToolModel.seedArchestraTools(ARCHESTRA_MCP_CATALOG_ID);
      await ChatOpsConfigModel.saveTelegramConfig({
        enabled: true,
        botToken: "tg-token",
      });
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "telegram",
        channelId: "-100123",
        channelName: "Ops",
        workspaceId: null,
        agentId: agent.id,
      });
      await ChatOpsChannelBindingModel.create({
        organizationId: org.id,
        provider: "telegram",
        channelId: "4242",
        channelName: "Dana",
        workspaceId: null,
        isDm: true,
        agentId: agent.id,
      });
      // Telegram has no bot of the agent's own, so its tools are assigned by
      // hand.
      await grantAgentChannelTools(agent.id);
    },
  );

  test("posts in an assigned group, and replies to a message", async () => {
    const result = await executeArchestraTool(
      TOOL,
      { channel: "Ops", text: "Sweep done.", thread_id: "12" },
      context,
    );

    expect(result.isError).toBeFalsy();
    expect(result.structuredContent).toMatchObject({
      provider: "telegram",
      channel_id: "-100123",
      message_id: "77",
      thread_id: "12",
    });
    expect(sent[0]).toMatchObject({
      chat_id: "-100123",
      reply_parameters: { message_id: 12, allow_sending_without_reply: false },
    });
  });

  test("does not retry a post when Telegram fails to confirm delivery", async () => {
    server.use(
      http.post(
        "https://api.telegram.org/bottg-token/sendMessage",
        async ({ request }) => {
          sent.push((await request.json()) as Record<string, unknown>);
          return HttpResponse.error();
        },
      ),
    );
    const result = await executeArchestraTool(
      TOOL,
      { channel: "Ops", text: "Report" },
      context,
    );
    expect(result.isError).toBe(true);
    expect(result.content).toMatchObject([
      { text: expect.stringContaining("did not confirm delivery") },
    ]);
    expect(sent).toHaveLength(1);
  });

  test("never posts in a direct message, and lists only its groups", async () => {
    const result = await executeArchestraTool(
      TOOL,
      { channel: "4242", text: "hi" },
      context,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "only these channels: Telegram Ops (-100123).",
    );
    expect(sent).toHaveLength(0);
  });

  test("says Telegram groups cannot be read", async () => {
    const result = await executeArchestraTool(
      READ,
      { channel: "Ops" },
      context,
    );

    expect(result.isError).toBe(true);
    expect((result.content[0] as any).text).toContain(
      "Telegram bots cannot read message history",
    );
  });
});
