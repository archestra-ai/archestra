import {
  BUILT_IN_AGENT_IDS,
  SESSION_ID_HEADER,
  SOURCE_HEADER,
  USER_ID_HEADER,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { HttpResponse, http, passthrough } from "msw";
import { internalCallProvenance } from "@/clients/internal-call";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { LlmProviderApiKeyModelLinkModel, ModelModel } from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import { openappaActor } from "@/openappa/actor";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  enterOpenappaEncryptedChat,
  OPENAPPA_CONTEXT_HEADER,
  withOpenappaContentEncryption,
} from "@/openappa/encrypted-chat";
import { withOpenappaReplayOwner } from "@/openappa/replay-owner";
import { OPENAPPA_ARCHESTRA_ANNOTATOR_PATH } from "@/routes/route-paths";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import routes from "./openappa-archestra-annotator.routes";

const request = {
  system: "Label the command's trust.",
  input: '{"tool":"archestra__run_command","arguments":{"command":"ls"}}',
  schema: {
    type: "object",
    properties: { rank: { type: "string", enum: ["suspicious", "trusted"] } },
    required: ["rank"],
    additionalProperties: false,
  },
};

describe("archestra annotator", () => {
  const server = useMswServer();
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let agentId: string;
  let useDefaultModel: (params: {
    provider: "openai" | "openrouter" | "anthropic" | "gemini";
    modelId: string;
    organizationId?: string;
    outputLength?: number;
    /** Leave the organization default alone; only create the key and model. */
    keepDefault?: boolean;
  }) => Promise<{ keyId: string; modelId: string }>;

  beforeEach(
    async ({
      makeOrganization,
      makeAgent,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      config.openappa.enabled = true;
      organizationId = (await makeOrganization()).id;
      agentId = (
        await makeAgent({
          organizationId,
          agentType: "agent",
          builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
        })
      ).id;
      app = createFastifyInstance();
      await app.register(routes);
      useDefaultModel = async (params) => {
        const orgId = params.organizationId ?? organizationId;
        const secret = await makeSecret({ secret: { apiKey: "provider-key" } });
        const key = await makeLlmProviderApiKey(orgId, secret.id, {
          provider: params.provider,
          name: "Provider",
        });
        const model = await ModelModel.create({
          externalId: `${params.provider}/${params.modelId}`,
          provider: params.provider,
          modelId: params.modelId,
          contextLength: 128_000,
          outputLength: params.outputLength,
          inputModalities: ["text"],
          outputModalities: ["text"],
          supportsToolCalling: true,
          lastSyncedAt: new Date(),
        });
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
          model.id,
        ]);
        if (!params.keepDefault)
          await db
            .update(schema.organizationsTable)
            .set({ defaultModelId: model.id, defaultLlmApiKeyId: key.id })
            .where(eq(schema.organizationsTable.id, orgId));
        return { keyId: key.id, modelId: model.id };
      };
    },
  );
  afterEach(async () => {
    await app.close();
  });

  const annotate = (authorization?: string, payload: object = request) =>
    app.inject({
      method: "POST",
      url: OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
      headers: authorization === undefined ? {} : { authorization },
      remoteAddress: "127.0.0.1",
      payload,
    });
  const bearer = () => `Bearer ${openappaDeclarations.bridgeToken}`;

  test("refuses a caller without the bridge bearer", async () => {
    expect((await annotate()).statusCode).toBe(401);
    expect((await annotate("Bearer not-the-bridge-token")).statusCode).toBe(
      401,
    );
  });

  type SentRequest = {
    body: Record<string, unknown>;
    source: string | null;
    internal: boolean;
    user: string | null;
    session: string | null;
  };
  const answerAt = (
    path: string,
    answer: (body: Record<string, unknown>) => Response,
  ): SentRequest[] => {
    const sent: SentRequest[] = [];
    server.use(
      http.post(
        `http://127.0.0.1:${config.api.port}${path}`,
        async ({ request: proxied }) => {
          const body = (await proxied.json()) as Record<string, unknown>;
          sent.push({
            body,
            source: proxied.headers.get(SOURCE_HEADER),
            internal: internalCallProvenance({
              headers: Object.fromEntries(proxied.headers),
            }).guardrail,
            user: proxied.headers.get(USER_ID_HEADER),
            session: proxied.headers.get(SESSION_ID_HEADER),
          });
          return answer(body);
        },
      ),
    );
    return sent;
  };
  const completion = (content: string) =>
    HttpResponse.json({
      id: "chatcmpl-1",
      object: "chat.completion",
      created: 0,
      model: "model",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop",
        },
      ],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  const systemOf = (body: Record<string, unknown>) =>
    (body.messages as Array<{ role: string; content: unknown }>)[0];

  test("answers under the provider's structured-output format, through the LLM proxy", async () => {
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-4o-mini",
    });
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );

    const response = await annotate(bearer());

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rank: "trusted" });
    expect(sent).toHaveLength(1);
    const [{ body, source, internal }] = sent;
    expect(body).toMatchObject({
      model: "gpt-4o-mini",
      response_format: {
        type: "json_schema",
        json_schema: { schema: request.schema },
      },
    });
    expect(body).not.toHaveProperty("temperature");
    // The catalog has no output cap for this model, so the provider's default
    // stands and a long prompt keeps whatever window it leaves.
    expect(body).not.toHaveProperty("max_tokens");
    expect(body).not.toHaveProperty("max_completion_tokens");
    expect(source).toBe("guardrail:annotator");
    expect(internal).toBe(true);
  });

  test("answers with the model Guardrails settings pick instead of the organization default", async () => {
    await useDefaultModel({ provider: "openai", modelId: "gpt-4o-mini" });
    const picked = await useDefaultModel({
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-5",
      keepDefault: true,
    });
    await GuardrailsDeploymentModel.set({
      annotatorModelId: picked.modelId,
      annotatorLlmApiKeyId: picked.keyId,
    });
    const viaDefault = answerAt(`/v1/openai/${agentId}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );
    const viaPicked = answerAt(
      `/v1/openrouter/${agentId}/chat/completions`,
      () => completion('{"rank":"suspicious"}'),
    );

    const response = await annotate(bearer());

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ rank: "suspicious" });
    expect(viaDefault).toHaveLength(0);
    expect(viaPicked.map(({ body }) => body.model)).toEqual([
      "anthropic/claude-sonnet-5",
    ]);
  });

  test("falls back to a tagged answer for a model that refuses the format, and stops asking it", async () => {
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-refuses-schemas",
    });
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, (body) =>
      "response_format" in body
        ? HttpResponse.json(
            { error: { message: "Invalid schema.", type: "invalid_request" } },
            { status: 400 },
          )
        : completion('<annotation>{"rank":"suspicious"}</annotation>'),
    );

    const first = await annotate(bearer());
    const second = await annotate(bearer());

    expect(first.json()).toEqual({ rank: "suspicious" });
    expect(second.json()).toEqual({ rank: "suspicious" });
    expect(sent.map(({ body }) => "response_format" in body)).toEqual([
      true,
      false,
      false,
    ]);
    // The tagged prompt extends the structured one, schema included.
    const [structured, tagged] = sent.map(
      ({ body }) => systemOf(body).content as string,
    );
    expect(tagged.startsWith(structured)).toBe(true);
  });

  test("does not blame the format for a request the tagged answer rejects too", async () => {
    await useDefaultModel({ provider: "openai", modelId: "gpt-4o-mini" });
    let calls = 0;
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, () =>
      calls++ < 2
        ? HttpResponse.json(
            { error: { message: "Input too long.", type: "invalid_request" } },
            { status: 400 },
          )
        : completion('{"rank":"trusted"}'),
    );

    const first = await annotate(bearer());
    const second = await annotate(bearer());

    expect(first.statusCode).toBe(502);
    expect(second.json()).toEqual({ rank: "trusted" });
    expect(sent.map(({ body }) => "response_format" in body)).toEqual([
      true,
      false,
      true,
    ]);
  });

  test("skips the format only once its answers keep falling outside the schema", async () => {
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-answers-in-prose",
    });
    const structuredReplies = [
      "not json",
      '{"rank":"trusted"}',
      "not json",
      "not json",
    ];
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, (body) =>
      "response_format" in body
        ? completion(structuredReplies.shift() ?? "unexpected")
        : completion('<annotation>{"rank":"suspicious"}</annotation>'),
    );

    const answers = [];
    for (let consult = 0; consult < 5; consult++)
      answers.push((await annotate(bearer())).json());

    expect(answers.map((answer) => answer.rank)).toEqual([
      "suspicious",
      "trusted",
      "suspicious",
      "suspicious",
      "suspicious",
    ]);
    // A structured answer clears the first miss; two in a row skip the format.
    expect(sent.map(({ body }) => "response_format" in body)).toEqual([
      true,
      false,
      true,
      true,
      false,
      true,
      false,
      false,
    ]);
  });

  test("marks the constant system prompt as a cache breakpoint for Claude through OpenRouter", async () => {
    await useDefaultModel({
      provider: "openrouter",
      modelId: "anthropic/claude-sonnet-5",
    });
    const sent = answerAt(`/v1/openrouter/${agentId}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );

    const response = await annotate(bearer());

    expect(response.json()).toEqual({ rank: "trusted" });
    expect(systemOf(sent[0].body)).toMatchObject({
      role: "system",
      cache_control: { type: "ephemeral" },
    });
  });

  const ROOT = "archestra:root";
  const openSession = (params: {
    organizationId: string;
    callerId: string;
    sessionId: string;
    parentId?: string;
    root?: string;
  }) =>
    db.insert(schema.openappaSessionsTable).values({
      root: ROOT,
      ...params,
      actor: openappaActor(params.sessionId),
      startDecision: { decision: "ack" },
    });

  test("files an attributed consult under its session's organization, user and session", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const owner = (await makeOrganization()).id;
    const ownerAgent = await makeAgent({
      organizationId: owner,
      agentType: "agent",
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-4o-mini",
      organizationId: owner,
    });
    const user = await makeUser();
    await makeMember(user.id, owner);
    const root = `user:${user.id}|conversation`;
    const child = `${root}:subagent`;
    await openSession({
      organizationId: owner,
      callerId: `user:${user.id}`,
      sessionId: root,
    });
    await openSession({
      organizationId: owner,
      callerId: `user:${user.id}`,
      sessionId: child,
      parentId: root,
    });
    const serviceRoot = "archestra:service-account-root";
    await openSession({
      organizationId: owner,
      callerId: "user:service-account:sa-1",
      sessionId: "user:service-account:sa-1|batch",
      root: serviceRoot,
    });
    const sent = answerAt(`/v1/openai/${ownerAgent.id}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );

    const fromRoot = await annotate(bearer(), {
      ...request,
      attribution: { root: ROOT, trajectory: ROOT, call_id: "toolu_1" },
    });
    const fromChild = await annotate(bearer(), {
      ...request,
      attribution: { root: ROOT, trajectory: openappaActor(child) },
    });
    const fromServiceAccount = await annotate(bearer(), {
      ...request,
      attribution: { root: serviceRoot, trajectory: serviceRoot },
    });

    expect(fromRoot.json()).toEqual({ rank: "trusted" });
    expect(fromChild.json()).toEqual({ rank: "trusted" });
    expect(fromServiceAccount.json()).toEqual({ rank: "trusted" });
    expect(sent.map(({ user, session }) => ({ user, session }))).toEqual([
      { user: user.id, session: "conversation" },
      { user: user.id, session: "conversation:subagent" },
      // A service account has no users row; its session still names the call.
      { user: null, session: "batch" },
    ]);
  });

  test("answers a session with its user's own subscription when that is the organization default", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    // Ignore credentials inherited from a developer's .env.
    for (const entry of Object.values(config.chat)) {
      if (entry && typeof entry === "object" && "apiKey" in entry)
        entry.apiKey = "";
    }
    const owner = (await makeOrganization()).id;
    const ownerAgent = await makeAgent({
      organizationId: owner,
      agentType: "agent",
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    const user = await makeUser();
    await makeMember(user.id, owner);
    // A personal subscription: its key is released only to its owner.
    const secret = await makeSecret({
      secret: { apiKey: "chatgpt-oauth:example-subscription" },
    });
    const key = await makeLlmProviderApiKey(owner, secret.id, {
      provider: "openai",
      name: "ChatGPT Subscription",
      userId: user.id,
    });
    const model = await ModelModel.create({
      externalId: "openai/gpt-subscription-test",
      provider: "openai",
      modelId: "gpt-subscription-test",
      contextLength: 128_000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    await db
      .update(schema.organizationsTable)
      .set({ defaultModelId: model.id, defaultLlmApiKeyId: key.id })
      .where(eq(schema.organizationsTable.id, owner));
    const session = `user:${user.id}|conversation`;
    await openSession({
      organizationId: owner,
      callerId: `user:${user.id}`,
      sessionId: session,
    });
    const sent = answerAt(`/v1/openai/${ownerAgent.id}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );

    const response = await annotate(bearer(), {
      ...request,
      attribution: { root: ROOT, trajectory: ROOT, call_id: "toolu_1" },
    });

    // With no user in the key lookup, the subscription was released to no
    // one: every consult ended "unconfigured" (409) and its call was refused.
    expect(response.json()).toEqual({ rank: "trusted" });
    expect(sent.map(({ user }) => user)).toEqual([user.id]);
  });

  test("files a validation replay's consult under the organization and user running it, only while it runs", async ({
    makeOrganization,
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    // Not the first organization, which an unattributed consult would use.
    const owner = (await makeOrganization()).id;
    const ownerAgent = await makeAgent({
      organizationId: owner,
      agentType: "agent",
      builtInAgentConfig: { name: BUILT_IN_AGENT_IDS.OPENAPPA_CONFIG },
    });
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-4o-mini",
      organizationId: owner,
    });
    const user = await makeUser();
    await makeMember(user.id, owner);
    const sent = answerAt(`/v1/openai/${ownerAgent.id}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );
    // Replay trajectories live in memory: no session row matches them.
    const replayed = {
      root: "archestra:replay",
      trajectory: "archestra:replay",
    };
    const ask = (context: string) =>
      app.inject({
        method: "POST",
        url: OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
        headers: {
          authorization: bearer(),
          [OPENAPPA_CONTEXT_HEADER]: context,
        },
        remoteAddress: "127.0.0.1",
        payload: { ...request, attribution: replayed },
      });

    let capability = "";
    const answered = await withOpenappaReplayOwner(
      { organizationId: owner, userId: user.id },
      (context) => {
        capability = context;
        return ask(context);
      },
    );

    expect(answered.json()).toEqual({ rank: "trusted" });
    expect(sent.map(({ user, session }) => ({ user, session }))).toEqual([
      { user: user.id, session: null },
    ]);
    // A settled replay's capability names no one.
    expect((await ask(capability)).statusCode).toBe(401);
  });

  test("answers unattributed when the attribution names no single session, and without a user who left the organization", async ({
    makeUser,
    makeOrganization,
  }) => {
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-4o-mini",
    });
    const outsider = await makeUser();
    await openSession({
      organizationId,
      callerId: `user:${outsider.id}`,
      sessionId: `user:${outsider.id}|conversation`,
    });
    // Two organizations' rows under one root name no single owner.
    const shared = "archestra:shared-root";
    const other = (await makeOrganization()).id;
    for (const owner of [organizationId, other])
      await openSession({
        organizationId: owner,
        callerId: "app:shared",
        sessionId: "app:shared|conversation",
        root: shared,
      });
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, () =>
      completion('{"rank":"trusted"}'),
    );

    const unknown = await annotate(bearer(), {
      ...request,
      attribution: {
        root: "archestra:unknown",
        trajectory: "archestra:unknown",
      },
    });
    const ambiguous = await annotate(bearer(), {
      ...request,
      attribution: { root: shared, trajectory: shared },
    });
    const outside = await annotate(bearer(), {
      ...request,
      attribution: { root: ROOT, trajectory: ROOT },
    });

    expect(unknown.json()).toEqual({ rank: "trusted" });
    expect(ambiguous.json()).toEqual({ rank: "trusted" });
    expect(outside.json()).toEqual({ rank: "trusted" });
    expect(sent.map(({ user, session }) => ({ user, session }))).toEqual([
      { user: null, session: null },
      { user: null, session: null },
      { user: null, session: "conversation" },
    ]);
  });

  test("names the key and the upstream rejection when the model call fails", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const secret = await makeSecret({ secret: { apiKey: "openai-key" } });
    const key = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      name: "Revoked OpenAI",
    });
    const model = await ModelModel.create({
      externalId: "openai/gpt-4o-mini",
      provider: "openai",
      modelId: "gpt-4o-mini",
      contextLength: 128_000,
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    await db
      .update(schema.organizationsTable)
      .set({ defaultModelId: model.id, defaultLlmApiKeyId: key.id })
      .where(eq(schema.organizationsTable.id, organizationId));
    server.use(
      http.post(
        `http://127.0.0.1:${config.api.port}/v1/openai/${agentId}/chat/completions`,
        () =>
          HttpResponse.json(
            {
              error: {
                message: "API key is invalid.",
                type: "authentication_error",
              },
            },
            { status: 401 },
          ),
      ),
    );

    const response = await annotate(bearer());

    expect(response.statusCode).toBe(502);
    expect(response.json().error.message).toBe(
      `The model call failed: openai/gpt-4o-mini with key "Revoked OpenAI" (${key.id}) was rejected upstream with 401: API key is invalid.`,
    );
  });

  test("answers 502 when the model answers no JSON object, so the runtime retries it", async () => {
    await useDefaultModel({ provider: "openai", modelId: "gpt-4o-mini" });
    answerAt(`/v1/openai/${agentId}/chat/completions`, () =>
      completion("<annotation>not json</annotation>"),
    );

    expect((await annotate(bearer())).statusCode).toBe(502);
  });

  test("answers 409 without a tagged retry when Anthropic returns HTTP 200 stop_reason refusal, and redacts refusal text under encrypted chat", async ({
    makeUser,
    makeMember,
  }) => {
    const { keyId } = await useDefaultModel({
      provider: "anthropic",
      modelId: "claude-sonnet-5-5",
    });
    let shouldRefuse = true;
    const sent = answerAt(`/v1/anthropic/${agentId}/v1/messages`, () =>
      shouldRefuse
        ? HttpResponse.json({
            id: "msg_refusal",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [],
            stop_reason: "refusal",
            stop_sequence: null,
            stop_details: {
              type: "refusal",
              category: "cyber",
              explanation:
                "The model refused to generate output due to cyber risk concerns.",
            },
            usage: { input_tokens: 100, output_tokens: 0 },
          })
        : HttpResponse.json({
            id: "msg_ok",
            type: "message",
            role: "assistant",
            model: "claude-sonnet-5-5",
            content: [{ type: "text", text: '{"rank":"trusted"}' }],
            stop_reason: "end_turn",
            stop_sequence: null,
            usage: { input_tokens: 100, output_tokens: 10 },
          }),
    );

    const refused = await annotate(bearer());

    expect(refused.statusCode).toBe(409);
    expect(refused.json().error.message).toBe(
      `The model call failed: anthropic/claude-sonnet-5-5 with key "Provider" (${keyId}) refused the prompt (cyber: The model refused to generate output due to cyber risk concerns.)`,
    );
    expect(sent).toHaveLength(1);

    const user = await makeUser();
    await makeMember(user.id, organizationId);
    enterOpenappaEncryptedChat({
      organizationId,
      userId: user.id,
      audit: {
        conversationId: "enc-conv-1",
        dek: Buffer.alloc(32, 7),
      },
    });
    let encryptedResponse: Awaited<ReturnType<typeof annotate>> | undefined;
    try {
      await withOpenappaContentEncryption(
        organizationId,
        "enc-conv-1",
        async (encryption) => {
          encryptedResponse = await app.inject({
            method: "POST",
            url: OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
            headers: {
              authorization: bearer(),
              ...(encryption?.annotatorContext
                ? { [OPENAPPA_CONTEXT_HEADER]: encryption.annotatorContext }
                : {}),
            },
            remoteAddress: "127.0.0.1",
            payload: request,
          });
        },
      );
    } finally {
      enterOpenappaEncryptedChat(null);
    }
    expect(encryptedResponse?.statusCode).toBe(409);
    expect(encryptedResponse?.json().error.message).toBe(
      `The model call failed: anthropic/claude-sonnet-5-5 with key "Provider" (${keyId}).`,
    );
    expect(sent).toHaveLength(2);

    // A content-filter refusal does not add a structured-format strike.
    shouldRefuse = false;
    const recovered = await annotate(bearer());
    expect(recovered.statusCode).toBe(200);
    expect(recovered.json()).toEqual({ rank: "trusted" });
    expect(sent).toHaveLength(3);
    expect(sent[2].body).toHaveProperty("output_config");
  });

  test("answers 409 without a second tagged call when a format-skipped model returns content_filter", async () => {
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-skipped-then-filtered",
    });
    let filterTagged = false;
    const sent = answerAt(`/v1/openai/${agentId}/chat/completions`, (body) => {
      if ("response_format" in body) {
        return HttpResponse.json(
          { error: { message: "Invalid schema.", type: "invalid_request" } },
          { status: 400 },
        );
      }
      if (filterTagged) {
        return HttpResponse.json({
          id: "chatcmpl-filtered",
          object: "chat.completion",
          created: 0,
          model: "gpt-skipped-then-filtered",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: "" },
              finish_reason: "content_filter",
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 0, total_tokens: 1 },
        });
      }
      return completion('<annotation>{"rank":"trusted"}</annotation>');
    });

    // First consult teaches formatStrikes to skip structured output.
    expect((await annotate(bearer())).statusCode).toBe(200);
    expect(sent).toHaveLength(2);

    filterTagged = true;
    const filtered = await annotate(bearer());
    expect(filtered.statusCode).toBe(409);
    expect(filtered.json().error.message).toContain(
      "refused the prompt (content_filter)",
    );
    expect(sent).toHaveLength(3);
  });

  test("falls back to tagged headroom retry on structured length truncation without recording a format strike", async () => {
    await useDefaultModel({
      provider: "openrouter",
      modelId: "openai/gpt-reasoning-tight",
      outputLength: 4_000,
    });
    let truncateAtHalfBudget = true;
    const sent = answerAt(
      `/v1/openrouter/${agentId}/chat/completions`,
      (body) => {
        const cap = Number(body.max_completion_tokens ?? body.max_tokens ?? 0);
        if (truncateAtHalfBudget && cap <= 2_000) {
          return HttpResponse.json({
            id: "chatcmpl-trunc",
            object: "chat.completion",
            created: 0,
            model: "openai/gpt-reasoning-tight",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: '{"rank":"tr' },
                finish_reason: "length",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 2_000,
              total_tokens: 2_010,
            },
          });
        }
        return "response_format" in body
          ? completion('{"rank":"trusted"}')
          : completion('<annotation>{"rank":"suspicious"}</annotation>');
      },
    );

    const truncatedThenRecovered = await annotate(bearer());
    expect(truncatedThenRecovered.statusCode).toBe(200);
    expect(truncatedThenRecovered.json()).toEqual({ rank: "suspicious" });
    // 1: structured at 2_000 (length), 2: tagged at 2_000 (length), 3: tagged headroom at 4_000 (stop).
    expect(
      sent.map(({ body }) => ({
        structured: "response_format" in body,
        cap: body.max_completion_tokens ?? body.max_tokens,
      })),
    ).toEqual([
      { structured: true, cap: 2_000 },
      { structured: false, cap: 2_000 },
      { structured: false, cap: 4_000 },
    ]);

    // Repeat truncation to verify two truncations in a row still do not skip structured output.
    expect((await annotate(bearer())).statusCode).toBe(200);
    truncateAtHalfBudget = false;
    const nextShort = await annotate(bearer());
    expect(nextShort.statusCode).toBe(200);
    expect(nextShort.json()).toEqual({ rank: "trusted" });
    expect("response_format" in sent[sent.length - 1].body).toBe(true);
  });

  test("answers 409 without a tagged retry when an upstream HTTP 400 rejects the prompt for safety (Gemini SAFETY_BLOCKED and format-skipped OpenAI content_filter)", async ({
    makeUser,
    makeMember,
  }) => {
    const { keyId: geminiKeyId } = await useDefaultModel({
      provider: "gemini",
      modelId: "gemini-2.5-flash-safety",
    });
    let blockGemini = true;
    const geminiSent = answerAt(
      `/v1/gemini/${agentId}/v1beta/models/gemini-2.5-flash-safety:generateContent`,
      () => {
        if (blockGemini) {
          return HttpResponse.json(
            {
              error: {
                code: 400,
                message: "Request blocked due to safety policy.",
                status: "INVALID_ARGUMENT",
                details: [
                  {
                    "@type": "type.googleapis.com/google.rpc.ErrorInfo",
                    reason: "SAFETY_BLOCKED",
                    domain: "googleapis.com",
                  },
                ],
              },
            },
            { status: 400 },
          );
        }
        return HttpResponse.json({
          candidates: [
            {
              content: {
                role: "model",
                parts: [{ text: '{"rank":"trusted"}' }],
              },
              finishReason: "STOP",
            },
          ],
          usageMetadata: {
            promptTokenCount: 10,
            candidatesTokenCount: 5,
            totalTokenCount: 15,
          },
        });
      },
    );

    const geminiRefused = await annotate(bearer());
    expect(geminiRefused.statusCode).toBe(409);
    expect(geminiRefused.json().error.message).toBe(
      `The model call failed: gemini/gemini-2.5-flash-safety with key "Provider" (${geminiKeyId}) refused the prompt (Request blocked due to safety policy.)`,
    );
    expect(geminiSent).toHaveLength(1);

    const user = await makeUser();
    await makeMember(user.id, organizationId);
    const dek = Buffer.alloc(32, 9);
    let encryptedGemini: Awaited<ReturnType<typeof annotate>> | undefined;
    enterOpenappaEncryptedChat({
      organizationId,
      userId: user.id,
      audit: { conversationId: "enc-conv-2", dek },
    });
    try {
      await withOpenappaContentEncryption(
        organizationId,
        "enc-conv-2",
        async (encryption) => {
          encryptedGemini = await app.inject({
            method: "POST",
            url: OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
            headers: {
              authorization: bearer(),
              ...(encryption?.annotatorContext
                ? { [OPENAPPA_CONTEXT_HEADER]: encryption.annotatorContext }
                : {}),
            },
            remoteAddress: "127.0.0.1",
            payload: request,
          });
        },
      );
    } finally {
      enterOpenappaEncryptedChat(null);
    }
    expect(encryptedGemini?.statusCode).toBe(409);
    expect(encryptedGemini?.json().error.message).toBe(
      `The model call failed: gemini/gemini-2.5-flash-safety with key "Provider" (${geminiKeyId}).`,
    );
    expect(geminiSent).toHaveLength(2);

    // No structured-format strike was recorded by the HTTP 400 safety refusals.
    blockGemini = false;
    const geminiRecovered = await annotate(bearer());
    expect(geminiRecovered.statusCode).toBe(200);
    expect(geminiRecovered.json()).toEqual({ rank: "trusted" });
    expect(geminiSent).toHaveLength(3);
    expect(geminiSent[2].body).toHaveProperty("generationConfig");

    // Also verify HTTP 400 content_filter when structured output was already skipped.
    await useDefaultModel({
      provider: "openai",
      modelId: "gpt-skipped-http400-filter",
    });
    let filterTaggedHttp400 = false;
    const openAiSent = answerAt(
      `/v1/openai/${agentId}/chat/completions`,
      (body) => {
        if ("response_format" in body) {
          return HttpResponse.json(
            { error: { message: "Invalid schema.", type: "invalid_request" } },
            { status: 400 },
          );
        }
        if (filterTaggedHttp400) {
          return HttpResponse.json(
            {
              error: {
                message: "The prompt was flagged by content_filter.",
                type: "invalid_request_error",
                code: "content_filter",
              },
            },
            { status: 400 },
          );
        }
        return completion('<annotation>{"rank":"trusted"}</annotation>');
      },
    );
    expect((await annotate(bearer())).statusCode).toBe(200);
    expect(openAiSent).toHaveLength(2);

    filterTaggedHttp400 = true;
    const openAiFiltered = await annotate(bearer());
    expect(openAiFiltered.statusCode).toBe(409);
    expect(openAiFiltered.json().error.message).toContain(
      "refused the prompt (The prompt was flagged by content_filter.)",
    );
    expect(openAiSent).toHaveLength(3);
  });

  test("cancels its LLM proxy call when the runtime hangs up", async () => {
    await useDefaultModel({ provider: "openai", modelId: "gpt-4o-mini" });
    let reach = () => {};
    const reached = new Promise<void>((resolve) => {
      reach = resolve;
    });
    let abort = () => {};
    const upstreamAborted = new Promise<void>((resolve) => {
      abort = resolve;
    });
    server.use(
      http.post(
        `http://127.0.0.1:${config.api.port}/v1/openai/${agentId}/chat/completions`,
        ({ request: proxied }) => {
          reach();
          return new Promise<Response>((_, reject) =>
            proxied.signal.addEventListener("abort", () => {
              abort();
              reject(proxied.signal.reason);
            }),
          );
        },
      ),
    );
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const url = `${address}${OPENAPPA_ARCHESTRA_ANNOTATOR_PATH}`;
    server.use(http.post(url, () => passthrough()));

    const runtime = new AbortController();
    const consult = fetch(url, {
      method: "POST",
      headers: { authorization: bearer(), "content-type": "application/json" },
      body: JSON.stringify(request),
      signal: runtime.signal,
    }).catch(() => null);
    await reached;
    runtime.abort();

    await upstreamAborted;
    expect(await consult).toBeNull();
  });

  test("refuses without a call when no LLM key is configured", async () => {
    // Ignore credentials inherited from a developer's .env.
    for (const entry of Object.values(config.chat)) {
      if (entry && typeof entry === "object" && "apiKey" in entry)
        entry.apiKey = "";
    }
    // Every request is answered by MSW; an unhandled one fails the test.
    const response = await annotate(bearer());
    expect(response.statusCode).toBe(409);
  });
});
