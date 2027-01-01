import { execSync } from "node:child_process";
import {
  AGENT_PLACEMENT,
  AGENT_RUNTIMES,
  AUTO_ROUTER,
  CHANNEL_BINDINGS,
  COLLEAGUES,
  GOOGLE_WORKSPACE_SERVERS,
  CONNECTIONS,
  DESKTOP_DEVICE,
  KNOWLEDGE_BASE_AGENTS,
  KNOWLEDGE_BASES,
  KNOWLEDGE_CONNECTORS,
  KNOWLEDGE_DIRECTORIES,
  KNOWLEDGE_FILES,
  LAUNCH_PLAN_SESSION,
  LOG_SESSION,
  USAGE,
  YELLS,
} from "./dataset";
import { FIXTURE_TIME } from "./determinism";
import type { SeedState } from "./seed";

/**
 * Seeds the few records the public API cannot create, such as messaging channels,
 * which normally appear only when a live Slack, Teams, or Telegram bot discovers
 * them. Runs SQL against the instance's own database, so it works only where
 * that database is reachable: local Tilt, or the e2e-lite stack. Additive and
 * idempotent, like the API seed.
 */
export async function seedDatabaseRows(state: SeedState): Promise<void> {
  const organizationId = state.organization.id;
  const agentId = state.agents[CHANNEL_BINDINGS.agent];
  const values = CHANNEL_BINDINGS.channels
    .map((channel) =>
      [
        sql(channel.id),
        sql(organizationId),
        sql(channel.provider),
        sql(channel.channelId),
        sql(channel.workspaceId),
        sql(channel.channelName),
        sql(channel.workspaceName),
        String(channel.answerAllMessages),
        sql(channel.channelInstructions),
        sql(agentId),
      ].join(", "),
    )
    .map((row) => `(${row})`)
    .join(",\n  ");

  runSql(`INSERT INTO chatops_channel_binding
  (id, organization_id, provider, channel_id, workspace_id, channel_name, workspace_name, answer_all_messages, channel_instructions, agent_id)
VALUES
  ${values}
ON CONFLICT DO NOTHING;`);

  placeAgents(state);
  seedAgentRuntimes(state);
  seedColleagues(state);
  seedUsage(state);
  seedLimitUsage();
  seedKnowledge(state);
  seedYells(state);
  seedLogSession(state);
  seedLaunchPlanSession(state);
  seedDesktopDevice(state);
  seedConnections(state);
  seedAutoRoutingHistory(state);
  seedGoogleWorkspaceTools(state);
}

function seedGoogleWorkspaceTools(state: SeedState): void {
  const ownerId = sql(state.users[COLLEAGUES[0].key] ?? state.users.persona);
  for (const server of GOOGLE_WORKSPACE_SERVERS) {
    const name = sql(server.name);
    const tool = sql(`${server.prefix}__${server.tool}`);
    runSql(`UPDATE mcp_server SET owner_id = ${ownerId} WHERE name = ${name} AND deleted_at IS NULL;
INSERT INTO mcp_server (name, catalog_id, server_type, owner_id, scope)
SELECT name, id, 'remote', ${ownerId}, 'personal'
FROM internal_mcp_catalog
WHERE name = ${name}
  AND NOT EXISTS (
    SELECT 1 FROM mcp_server s WHERE s.catalog_id = internal_mcp_catalog.id AND s.deleted_at IS NULL
  );
INSERT INTO tools (catalog_id, name, raw_name, description, parameters)
SELECT id, ${tool}, ${sql(server.tool)}, ${sql(server.toolDescription)}, '{}'::jsonb
FROM internal_mcp_catalog
WHERE name = ${name}
  AND NOT EXISTS (
    SELECT 1 FROM tools t WHERE t.catalog_id = internal_mcp_catalog.id AND t.name = ${tool} AND t.deleted_at IS NULL
  );`);
  }
}

/** Rebuild only reserved fixture records so session-head triggers and ownership stay current. */
export function seedLogSession(state: SeedState): void {
  const agent = sql(state.agents[LOG_SESSION.agent]);
  const statements = logSessionStatements(state, LOG_SESSION, {
    turnIds: "20",
    toolIds: "21",
    callIds: "toolu_docs_",
    requestAgent: agent,
    toolAgent: agent,
    client: "NULL",
    sessionSource: "header",
    source: "chat",
    authMethod: "internal",
    toolSource: "chat",
  });
  runSql(`BEGIN;\n${statements.join("\n")}\nCOMMIT;`);
}

/**
 * The launch plan session, with the checks Guardrails made and the one change
 * of its label. Coding clients reach the model through the LLM Proxy and the
 * tools through an MCP gateway, so the rows carry those.
 */
function seedLaunchPlanSession(state: SeedState): void {
  const organizationId = sql(state.organization.id);
  const { id, root, tools, checks, narrowedBy } = LAUNCH_PLAN_SESSION;
  const caller = `user:${state.users.persona}`;
  const session = sql(`${caller}|${id}`);
  const agentOf = (type: string) =>
    `(SELECT id FROM agents WHERE agent_type = ${sql(type)} AND organization_id = ${organizationId} ORDER BY created_at, id LIMIT 1)`;
  const scope = `${organizationId}, ${sql(root)}, ${session}, ${sql(caller)}`;
  const callId = (index: number) => sql(`call:toolu_launch_${index}`);
  const narrowing = tools[narrowedBy];
  const statements = [
    ...logSessionStatements(state, LAUNCH_PLAN_SESSION, {
      turnIds: "22",
      toolIds: "23",
      callIds: "toolu_launch_",
      requestAgent: agentOf("llm_proxy"),
      toolAgent: agentOf("mcp_gateway"),
      client: sql("anthropic_claude_desktop"),
      sessionSource: "claude_metadata",
      source: "api",
      authMethod: "virtual_key",
      toolSource: "api",
    }),
    `DELETE FROM openappa_external_consults WHERE root = ${sql(root)};`,
    `DELETE FROM openappa_label_changes WHERE root = ${sql(root)};`,
    `DELETE FROM openappa_sessions WHERE root = ${sql(root)};`,
    `INSERT INTO openappa_sessions (organization_id, root, session_id, caller_id, actor, start_decision)
      VALUES (${scope}, ${session}, '{}'::jsonb);`,
    ...checks.map(
      (
        check,
        index,
      ) => `INSERT INTO openappa_external_consults (organization_id, root, session_id, caller_id, id, trajectory, started_at, created_at, duration_ms, role, external_name, backend, request, outcome, answer, call_id)
      VALUES (${scope}, ${sql(fixtureRowId("24", index))}, ${sql(root)}, ${logTime(check.startMs, 0)}, ${logTime(check.startMs, check.durationMs)}, ${check.durationMs}, ${sql(check.role)}, ${sql(check.name)}, 'command',
       ${jsonb({ kind: check.role, name: check.name })}, 'answered', ${jsonb(check.answer)}, ${callId(check.tool)});`,
    ),
    `INSERT INTO openappa_label_changes (organization_id, root, session_id, caller_id, created_at, event, call_id, tool, trust_before, audience_before, trust_after, audience_after)
      VALUES (${scope}, ${logTime(0, 0)}, 'session_start', NULL, NULL, 'trusted', 'public', 'trusted', 'public'),
             (${scope}, ${logTime(narrowing.startMs, narrowing.durationMs)}, 'tool_result', ${callId(narrowedBy)}, NULL, 'trusted', 'public', 'trusted', 'self');`,
  ];
  runSql(`BEGIN;\n${statements.join("\n")}\nCOMMIT;`);
}

/** A session's requests and tool calls, replacing the ones seeded before. */
function logSessionStatements(
  state: SeedState,
  data: LogSession,
  as: {
    turnIds: string;
    toolIds: string;
    callIds: string;
    /** SQL for the ids of the agents the requests and the tool calls came through. */
    requestAgent: string;
    toolAgent: string;
    client: string;
    sessionSource: string;
    source: string;
    authMethod: string;
    toolSource: string;
  },
): string[] {
  const user = sql(state.users.persona);
  const session = sql(data.id);
  const fullName = (tool: LogSession["tools"][number]) =>
    `${tool.prefix ?? tool.server}__${tool.name}`;
  const history: unknown[] = [{ role: "user", content: data.prompt }];
  const statements = [
    `DELETE FROM mcp_tool_calls WHERE session_id = ${session} AND id IN (${data.tools.map((_, i) => sql(fixtureRowId(as.toolIds, i))).join(", ")});`,
    `DELETE FROM interactions WHERE session_id = ${session} AND id IN (${data.turns.map((_, i) => sql(fixtureRowId(as.turnIds, i))).join(", ")});`,
  ];
  for (const [index, turn] of data.turns.entries()) {
    const content = [
      { type: "text", text: turn.text },
      ...turn.tools.map((toolIndex) => {
        const tool = data.tools[toolIndex];
        return {
          type: "tool_use",
          id: `${as.callIds}${toolIndex}`,
          name: fullName(tool),
          input: tool.args,
        };
      }),
    ];
    const cost =
      (turn.inputTokens * 3 +
        turn.outputTokens * 15 +
        turn.cacheReadTokens * 0.3) /
      1e6;
    const preview = {
      hasContent: true,
      isTitleGeneration: false,
      isPromptSuggestion: false,
      isOpenCodeSideTurn: false,
      contentNotStored: false,
      lastUserMessagePreview: data.prompt,
      claudeCodeTitle: null,
      responseToolNames: turn.tools
        .map((i) => `mcp__${fullName(data.tools[i])}`)
        .concat(turn.clientTool ?? []),
      responseTextPreview: turn.text,
    };
    statements.push(`INSERT INTO interactions
      (id, profile_id, user_id, external_agent_id, session_id, session_source, source, auth_method, type, model,
       request, response, session_preview, duration_ms, input_tokens, output_tokens, cache_read_tokens, cost, baseline_cost, created_at)
      VALUES (${sql(fixtureRowId(as.turnIds, index))}, ${as.requestAgent}, ${user}, ${as.client}, ${session}, ${sql(as.sessionSource)}, ${sql(as.source)}, ${sql(as.authMethod)}, 'anthropic:messages', ${sql(data.model)},
       ${jsonb({ model: data.model, max_tokens: 2048, messages: history })},
       ${jsonb({ id: `msg_docs_${index}`, type: "message", role: "assistant", model: data.model, content, stop_reason: turn.tools.length ? "tool_use" : "end_turn", stop_sequence: null, usage: { input_tokens: turn.inputTokens, output_tokens: turn.outputTokens, cache_read_input_tokens: turn.cacheReadTokens } })},
       ${jsonb(preview)}, ${turn.durationMs}, ${turn.inputTokens}, ${turn.outputTokens}, ${turn.cacheReadTokens}, ${cost}, ${cost}, ${logTime(turn.startMs, turn.durationMs)});`);
    history.push({ role: "assistant", content });
    if (turn.tools.length)
      history.push({
        role: "user",
        content: turn.tools.map((i) => ({
          type: "tool_result",
          tool_use_id: `${as.callIds}${i}`,
          content: data.tools[i].result,
        })),
      });
  }
  for (const [index, tool] of data.tools.entries()) {
    statements.push(`INSERT INTO mcp_tool_calls
      (id, agent_id, user_id, session_id, llm_tool_call_id, mcp_server_name, method,
       tool_name, is_error, tool_call, tool_result, auth_method, source, duration_ms, created_at)
      VALUES (${sql(fixtureRowId(as.toolIds, index))}, ${as.toolAgent}, ${user}, ${session}, ${sql(`${as.callIds}${index}`)}, ${sql(tool.server)}, 'tools/call',
       ${sql(tool.name)}, false, ${jsonb({ id: `${as.callIds}${index}`, name: fullName(tool), arguments: tool.args })},
       ${jsonb({ content: [{ type: "text", text: tool.result }], isError: false, _meta: { archestraExecutedAs: { kind: "personal", ownerUserId: state.users.persona, ownerName: "Jordan Ellis" } } })},
       'session', ${sql(as.toolSource)}, ${tool.durationMs}, ${logTime(tool.startMs, tool.durationMs)});`);
  }
  return statements;
}

type LogSession = {
  id: string;
  prompt: string;
  model: string;
  turns: readonly {
    startMs: number;
    durationMs: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    text: string;
    tools: readonly number[];
    /** A tool the client runs itself, so no tool call is logged for it. */
    clientTool?: string;
  }[];
  tools: readonly {
    server: string;
    /** The server's name inside tool names, when it differs. */
    prefix?: string;
    name: string;
    startMs: number;
    durationMs: number;
    args: unknown;
    result: string;
  }[];
};

/** When something that began `start` ms into a logged session ended. */
function logTime(start: number, duration: number): string {
  return `${FIXTURE_TIME_SQL} - interval '10 minutes' + interval '${start + duration} milliseconds'`;
}

function fixtureRowId(kind: string, index: number): string {
  return `6f1c2a${kind}-0000-4000-8000-${String(index + 1).padStart(12, "0")}`;
}

function jsonb(value: unknown): string {
  return `${sql(JSON.stringify(value))}::jsonb`;
}

/**
 * Spreads the upload times of the seeded Knowledge Files over the last weeks,
 * so the Files page does not show every file as added just now.
 */
export function backdateKnowledgeFiles(state: SeedState): void {
  runSql(
    [
      `UPDATE kb_directories SET created_at = now() - interval '45 days' WHERE organization_id = ${sql(state.organization.id)} AND name IN (${KNOWLEDGE_DIRECTORIES.map(sql).join(", ")});`,
      ...KNOWLEDGE_FILES.map(
        (file, index) =>
          `UPDATE kb_files SET created_at = now() - make_interval(hours => ${3 + index * 29}) WHERE organization_id = ${sql(state.organization.id)} AND filename = ${sql(file.filename)};`,
      ),
    ].join("\n"),
  );
}

/**
 * Members the persona works with. Better Auth owns sign-up, so these accounts
 * have no password and exist only to give usage a spread of people.
 */
function seedColleagues(state: SeedState): void {
  const organizationId = state.organization.id;
  runSql(
    COLLEAGUES.map((colleague) => {
      const userId = `docs-user-${colleague.key}`;
      state.users[colleague.key] = userId;
      return `INSERT INTO "user" (id, name, email, email_verified) VALUES (${sql(userId)}, ${sql(colleague.name)}, ${sql(colleague.email)}, true) ON CONFLICT DO NOTHING;
INSERT INTO member (id, organization_id, user_id, role, created_at) VALUES (${sql(`docs-member-${colleague.key}`)}, ${sql(organizationId)}, ${sql(userId)}, 'member', now()) ON CONFLICT DO NOTHING;`;
    }).join("\n"),
  );
}

/** Agent reports on Guardrails → Yells, filed by the colleagues. Agents file them through a tool call; no API creates one. Dated from now, since the Logs page reads the last three days. */
/**
 * The persona's device, linked and online. A device is online while its MCP
 * bridge polls; no bridge runs here, so the last poll is set far ahead and the
 * row stays online for every capture.
 */
function seedDesktopDevice(state: SeedState): void {
  runSql(`INSERT INTO desktop_devices (id, organization_id, user_id, name, platform, key_hash, last_polled_at, client_version, created_at)
VALUES (${sql(DESKTOP_DEVICE.id)}, ${sql(state.organization.id)}, ${sql(state.users.persona)}, ${sql(DESKTOP_DEVICE.name)}, ${sql(DESKTOP_DEVICE.platform)}, encode(sha256(${sql(`docs-device-${DESKTOP_DEVICE.id}`)}::bytea), 'hex'), now() + interval '10 years', ${sql(DESKTOP_DEVICE.version)}, ${FIXTURE_TIME_SQL} - make_interval(days => ${DESKTOP_DEVICE.daysAgo}))
ON CONFLICT (user_id) DO UPDATE SET name = EXCLUDED.name, platform = EXCLUDED.platform, last_polled_at = EXCLUDED.last_polled_at, client_version = EXCLUDED.client_version, created_at = EXCLUDED.created_at;`);
}

/**
 * Redeemed Connect-page setups: what Usage counts as connected. Coding clients reach the model through the
 * organization's LLM Proxy, so each setup points at it. Dated from now, since
 * the Logs page reads the last three days. A rerun resets them.
 */
function seedConnections(state: SeedState): void {
  const organizationId = sql(state.organization.id);
  runSql(
    CONNECTIONS.map((connection) => {
      const disconnected =
        "disconnectedHoursAgo" in connection
          ? `now() - make_interval(hours => ${connection.disconnectedHoursAgo})`
          : "NULL";
      const redeemedAt = `now() - make_interval(hours => ${connection.hoursAgo})`;
      return `INSERT INTO connection_setups (id, organization_id, user_id, client_id, platform, base_url, llm_proxy_id, proxy_auth, token_hash, token_start, expires_at, consumed_at, revoked_at, revoked_by_user_id, device_name, created_at)
VALUES (${sql(connection.id)}, ${organizationId}, ${sql(state.users[connection.user])}, ${sql(connection.client)}, ${sql(connection.platform)}, 'http://localhost:9000/v1',
  (SELECT id FROM agents WHERE agent_type = 'llm_proxy' AND organization_id = ${organizationId} LIMIT 1), 'provider-key',
  encode(sha256(${sql(`docs-connection-${connection.id}`)}::bytea), 'hex'), ${sql(`docs-${connection.id.slice(-6)}`)},
  ${redeemedAt} + interval '10 minutes', ${redeemedAt}, ${disconnected}, ${disconnected === "NULL" ? "NULL" : sql(state.users[connection.user])}, ${sql(connection.device)}, ${redeemedAt} - interval '1 minute')
ON CONFLICT (id) DO UPDATE SET consumed_at = EXCLUDED.consumed_at, revoked_at = EXCLUDED.revoked_at, revoked_by_user_id = EXCLUDED.revoked_by_user_id, device_name = EXCLUDED.device_name, created_at = EXCLUDED.created_at;`;
    }).join("\n"),
  );
}

function seedYells(state: SeedState): void {
  const organizationId = state.organization.id;
  runSql(
    YELLS.map(
      (
        yell,
      ) => `INSERT INTO openappa_yells (id, organization_id, caller_id, session_id, tool_call_id, message, with_trajectory, superyell, created_at)
VALUES (${sql(yell.id)}, ${sql(organizationId)}, ${sql(`user:${state.users[yell.user]}`)}, ${sql(`docs-yell-session-${yell.id}`)}, ${sql(`docs-yell-call-${yell.id}`)}, ${sql(yell.message)}, false, ${yell.superyell}, now() - make_interval(mins => ${yell.minutesAgo}))
ON CONFLICT (id) DO UPDATE SET caller_id = EXCLUDED.caller_id, message = EXCLUDED.message, created_at = EXCLUDED.created_at;`,
    ).join("\n"),
  );
}

/**
 * Thirty fixed calendar days of model requests give Costs and My Usage
 * numbers to show. Each stream belongs to one person and one agent or coding client.
 * The rows are tagged with a session prefix, and a rerun replaces them.
 */
function seedUsage(state: SeedState): void {
  const streams = USAGE.map((stream, index) =>
    [
      String(index),
      sql(state.users[stream.user]),
      // Coding clients reach the model through the LLM Proxy, so their rows carry its id.
      stream.agent
        ? sql(state.agents[stream.agent])
        : `(SELECT id::text FROM agents WHERE agent_type = 'llm_proxy' AND organization_id = ${sql(state.organization.id)} LIMIT 1)`,
      stream.client
        ? sql(stream.client)
        : stream.agent
          ? sql(state.agents[stream.agent])
          : "NULL",
      sql(stream.type),
      sql(stream.model),
      sql(stream.billingMode),
      sql(stream.authMethod),
      sql(stream.source),
      String(stream.perDay),
      String(stream.inputTokens),
      String(stream.outputTokens),
      String(stream.inputPrice),
      String(stream.outputPrice),
      String(stream.cacheShare),
    ].join(", "),
  )
    .map((row) => `(${row})`)
    .join(",\n    ");

  runSql(`DELETE FROM interactions WHERE session_id LIKE '${USAGE_SESSION_PREFIX}%';
SELECT setseed(0.42);
INSERT INTO interactions
  (profile_id, user_id, external_agent_id, type, model, billing_mode, auth_method, source, session_id,
   request, response, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost, cache_savings, created_at)
SELECT
  s.agent_id::uuid, s.user_id, s.client, s.type, s.model, s.billing_mode, s.auth_method, s.source,
  '${USAGE_SESSION_PREFIX}' || s.stream || '-' || d || '-' || (n / 12),
  jsonb_build_object('model', s.model, 'messages', '[]'::jsonb), '{}'::jsonb,
  t.input_tokens, t.output_tokens, (t.input_tokens * s.cache_share)::int,
  CASE WHEN s.type = 'anthropic:messages' THEN (t.input_tokens * 0.06)::int END,
  t.input_tokens * (1 - 0.9 * s.cache_share) * s.input_price / 1e6 + t.output_tokens * s.output_price / 1e6,
  t.input_tokens * s.cache_share * 0.9 * s.input_price / 1e6,
  ${FIXTURE_TIME_SQL} - make_interval(days => d, mins => (random() * 1400)::int)
FROM (VALUES
    ${streams}
  ) AS s(stream, user_id, agent_id, client, type, model, billing_mode, auth_method, source, per_day, input_tokens, output_tokens, input_price, output_price, cache_share)
CROSS JOIN generate_series(0, 29) AS d
CROSS JOIN LATERAL generate_series(1, greatest(1, (s.per_day * (0.6 + random() * 0.8) * (CASE WHEN extract(isodow FROM ${FIXTURE_TIME_SQL} - make_interval(days => d)) > 5 THEN 0.35 ELSE 1 END))::int)) AS n
CROSS JOIN LATERAL (SELECT
  (s.input_tokens * (0.4 + random() * 1.2))::int AS input_tokens,
  (s.output_tokens * (0.4 + random() * 1.2))::int AS output_tokens) AS t;
UPDATE interactions SET baseline_model = model, baseline_cost = cost WHERE session_id LIKE '${USAGE_SESSION_PREFIX}%';`);
}

/**
 * The embedding model, connectors, and indexed documents behind the Knowledge
 * pages. The connectors point at fictional hosts, so their rows carry a
 * finished sync and documents instead of a sync that would fail. A rerun
 * replaces the documents and their stored count.
 */
function seedKnowledge(state: SeedState): void {
  const organizationId = sql(state.organization.id);
  const persona = sql(state.users.persona);
  // Knowledge pages show a placeholder until an embedding model is set. Set
  // one only where none is, so an instance's own choice is never replaced.
  const embedding = `UPDATE organization SET
  embedding_chat_api_key_id = (SELECT id FROM chat_api_keys WHERE organization_id = ${organizationId} ORDER BY (provider = 'openai') DESC, created_at LIMIT 1),
  embedding_model = 'text-embedding-3-small'
WHERE id = ${organizationId} AND embedding_chat_api_key_id IS NULL;`;
  const descriptions = KNOWLEDGE_BASES.map(
    (base) =>
      `UPDATE knowledge_bases SET description = ${sql(base.description)} WHERE id = ${sql(state.knowledgeBases[base.name])};`,
  );
  const connectors = KNOWLEDGE_CONNECTORS.map((connector) => {
    const id = sql(connector.id);
    const syncedAt = `now() - make_interval(mins => ${connector.syncedMinutesAgo})`;
    return `INSERT INTO knowledge_base_connectors
  (id, organization_id, name, description, connector_type, config, schedule, enabled, last_sync_at, last_sync_status, created_by, created_at)
VALUES (${id}, ${organizationId}, ${sql(connector.name)}, ${sql(connector.description)}, ${sql(connector.config.type)}, ${sql(JSON.stringify(connector.config))}::jsonb,
  ${sql(connector.schedule)}, true, ${syncedAt}, ${sql(connector.status)}, ${persona}, now() - interval '60 days')
ON CONFLICT (id) DO UPDATE SET last_sync_at = EXCLUDED.last_sync_at, last_sync_status = EXCLUDED.last_sync_status, deleted_at = NULL;
DELETE FROM tasks WHERE task_type = 'connector_sync' AND payload->>'connectorId' = ${id} AND status = 'pending';
${connector.knowledgeBases
  .map(
    (base) =>
      // The table has no unique key, so ON CONFLICT cannot keep a rerun from duplicating the row.
      `INSERT INTO knowledge_base_connector_assignment (knowledge_base_id, connector_id) SELECT ${sql(state.knowledgeBases[base])}, ${id} WHERE NOT EXISTS (SELECT 1 FROM knowledge_base_connector_assignment WHERE knowledge_base_id = ${sql(state.knowledgeBases[base])} AND connector_id = ${id});`,
  )
  .join("\n")}
DELETE FROM kb_documents WHERE connector_id = ${id};
INSERT INTO kb_documents (organization_id, connector_id, source_id, title, content, content_hash, embedding_status, chunk_count, created_at, updated_at)
SELECT ${organizationId}, ${id}, 'docs-' || n, ${sql(connector.name)} || ' document ' || n, 'Seeded document', encode(sha256(convert_to(${id} || n, 'UTF8')), 'hex'), 'completed', 4,
  now() - make_interval(days => n % 300), ${syncedAt}
FROM generate_series(1, ${connector.documents}) AS n;
INSERT INTO kb_connector_document_counts (connector_id, document_count)
SELECT ${id}, count(*) FROM kb_documents WHERE connector_id = ${id}
ON CONFLICT (connector_id) DO UPDATE SET document_count = EXCLUDED.document_count;`;
  });
  const agents = KNOWLEDGE_BASE_AGENTS.map(
    (link) =>
      `INSERT INTO agent_knowledge_base (agent_id, knowledge_base_id) VALUES (${sql(state.agents[link.agent])}, ${sql(state.knowledgeBases[link.knowledgeBase])}) ON CONFLICT DO NOTHING;`,
  );
  runSql([embedding, ...descriptions, ...connectors, ...agents].join("\n"));
}

function placeAgents(state: SeedState): void {
  const statements = AGENT_PLACEMENT.map((placement) => {
    const agentId = sql(state.agents[placement.agent]);
    return `INSERT INTO agent_team (agent_id, team_id) VALUES (${agentId}, ${sql(state.teams[placement.team])}) ON CONFLICT DO NOTHING;
UPDATE agents SET environment_id = ${sql(state.environments[placement.environment])} WHERE id = ${agentId};`;
  });
  runSql(statements.join("\n"));
}

function seedAgentRuntimes(state: SeedState): void {
  const statements = AGENT_RUNTIMES.map((entry) => {
    const agentId = sql(state.agents[entry.agent]);
    return `UPDATE agents SET runtime = ${sql(JSON.stringify(entry.runtime))}::jsonb WHERE id = ${agentId};`;
  });
  runSql(statements.join("\n"));
}

/**
 * Month-to-date token use for every token-cost limit, from the seeded requests.
 * The proxy keeps these totals as requests arrive; seeded rows skip the proxy.
 */
function seedLimitUsage(): void {
  runSql(`DELETE FROM limit_model_usage WHERE limit_id IN (SELECT id FROM limits WHERE limit_type = 'token_cost');
INSERT INTO limit_model_usage (limit_id, model, current_usage_tokens_in, current_usage_tokens_out)
SELECT l.id, i.model, sum(i.input_tokens), sum(i.output_tokens)
FROM limits l
JOIN interactions i ON i.session_id LIKE '${USAGE_SESSION_PREFIX}%'
  AND i.billing_mode = 'metered'
  AND i.created_at >= date_trunc('month', ${FIXTURE_TIME_SQL})
LEFT JOIN agents a ON a.id = i.profile_id
WHERE l.limit_type = 'token_cost' AND (
  l.entity_type = 'organization'
  OR (l.entity_type = 'team' AND EXISTS (SELECT 1 FROM agent_team t WHERE t.agent_id = a.id AND t.team_id::text = l.entity_id))
  OR (l.entity_type = 'environment' AND a.environment_id::text = l.entity_id))
GROUP BY l.id, i.model;`);
}

/**
 * The sessions the auto router learned from, as the proxy records them before
 * a first plan: Jev's reading of each session, routed to the normal tier, and
 * the usage of its requests. Only live traffic and a live Jev create them.
 * Dated from now, since a fit reads sessions idle for a day within the last
 * 35 days. A rerun replaces them.
 */
function seedAutoRoutingHistory(state: SeedState): void {
  const { history } = AUTO_ROUTER;
  if (!state.autoRouters?.[AUTO_ROUTER.name]) return;
  const routerId = sql(state.autoRouters[AUTO_ROUTER.name]);
  const scorerVersionId = sql(state.autoRouterScorers[AUTO_ROUTER.name]);
  let lower = 0;
  const kinds = history.kinds
    .map((kind) => {
      const row = [
        lower,
        lower + kind.share,
        ...kind.tierNeeded,
        ...kind.requests,
      ];
      lower += kind.share;
      return `(${row.join(", ")})`;
    })
    .join(",\n    ");
  const between = ([min, max]: readonly [number, number]) =>
    `(${min} + random() * ${max - min})::int`;
  const { request } = history;
  const total = "(k.p0 * s.a + k.p1 * s.b + k.p2 * s.c)";
  runSql(`BEGIN;
DELETE FROM routing_usage WHERE decision_id IN (SELECT id FROM routing_decisions WHERE router_id = ${routerId} AND session_key LIKE '${ROUTING_SESSION_PREFIX}%');
DELETE FROM routing_decisions WHERE router_id = ${routerId} AND session_key LIKE '${ROUTING_SESSION_PREFIX}%';
SELECT setseed(0.17);
CREATE TEMP TABLE docs_routing_sessions ON COMMIT DROP AS
SELECT '${ROUTING_SESSION_PREFIX}' || s.n AS session_key, s.created_at,
  (ARRAY[${history.clients.map(sql).join(", ")}])[1 + s.n % ${history.clients.length}] AS client,
  k.p0 * s.a / ${total} AS q0, k.p1 * s.b / ${total} AS q1, k.p2 * s.c / ${total} AS q2,
  (k.min_requests + random() * (k.max_requests - k.min_requests))::int AS requests
FROM (
  SELECT n, now() - make_interval(days => 2 + n % ${history.days - 1}, mins => (random() * 1300)::int) AS created_at,
    random() AS pick, 0.75 + random() * 0.5 AS a, 0.75 + random() * 0.5 AS b, 0.75 + random() * 0.5 AS c
  FROM generate_series(1, ${history.sessions}) AS n
) AS s
JOIN (VALUES
    ${kinds}
  ) AS k(lower, upper, p0, p1, p2, min_requests, max_requests) ON s.pick >= k.lower AND s.pick < k.upper;
INSERT INTO routing_decisions
  (organization_id, router_id, session_key, tier_index, model_id, propensity, u, reason, scorer_version_id, features, features_schema_version, core_version, created_at)
SELECT ${sql(state.organization.id)}, ${routerId}, s.session_key, 1,
  (SELECT model_id FROM auto_routing_tiers WHERE router_id = ${routerId} AND tier = 'normal'), 1, random(), 'cold_start', ${scorerVersionId},
  jsonb_build_object('client', s.client, 'signals', jsonb_build_object('jev-session',
    jsonb_build_object('version', ${scorerVersionId}, 'tier_needed', jsonb_build_array(s.q0, s.q1, s.q2), 'p_long', 0.02))),
  1, (SELECT core_version FROM routing_plans WHERE router_id = ${routerId} ORDER BY created_at DESC LIMIT 1), s.created_at
FROM docs_routing_sessions AS s;
INSERT INTO routing_usage (interaction_id, decision_id, created_at, input, cache_read, cache_write, cache_write_1h, output, estimated)
SELECT gen_random_uuid(), d.id, d.created_at + make_interval(mins => r * 3),
  ${between(request.input)}, ${between(request.cacheRead)}, 0, 0, ${between(request.output)}, false
FROM docs_routing_sessions AS s
JOIN routing_decisions AS d ON d.router_id = ${routerId} AND d.session_key = s.session_key
CROSS JOIN LATERAL generate_series(1, s.requests) AS r;
COMMIT;`);
}

const FIXTURE_TIME_SQL = `TIMESTAMPTZ '${FIXTURE_TIME}'`;

const USAGE_SESSION_PREFIX = "docs-usage-";

const ROUTING_SESSION_PREFIX = "docs-routing-";

// ===

/**
 * The psql command for the target instance. Override it with
 * DOCS_SCREENSHOTS_PSQL; otherwise the e2e-lite container is used when it runs,
 * and local Tilt's PostgreSQL pod when it does not.
 */
function psqlCommand(): string {
  if (process.env.DOCS_SCREENSHOTS_PSQL)
    return process.env.DOCS_SCREENSHOTS_PSQL;
  const liteRunning = (() => {
    try {
      return (
        execSync(
          "docker ps --filter name=^archestra-lite$ --format '{{.Names}}'",
          {
            stdio: ["ignore", "pipe", "ignore"],
          },
        )
          .toString()
          .trim() === "archestra-lite"
      );
    } catch {
      return false;
    }
  })();
  return liteRunning
    ? "docker exec -i -u postgres archestra-lite psql -v ON_ERROR_STOP=1 -q -d archestra_dev"
    : "kubectl exec -i -n archestra-dev postgresql-0 -- env PGPASSWORD=archestra_dev_password psql -v ON_ERROR_STOP=1 -q -U archestra -d archestra_dev";
}

function runSql(statement: string): void {
  execSync(psqlCommand(), {
    input: statement,
    stdio: ["pipe", "inherit", "inherit"],
  });
}

function sql(value: string | null): string {
  return value === null ? "NULL" : `'${value.replaceAll("'", "''")}'`;
}
