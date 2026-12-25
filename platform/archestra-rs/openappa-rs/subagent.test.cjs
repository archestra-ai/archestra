/**
 * The runtime contract Archestra's in-process subagents rely on: a delegation
 * call carries the return it declares for its child, the runtime applies it
 * within that call's own hook, the child hears its contract at its start, and
 * its return crosses only through the declared route.
 */
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { Client } = require('../../backend/node_modules/pg');
const { test } = require('node:test');
const native = require('./index.cjs');
const { databaseUrl } = require('./test-database.cjs');

test('deferred return reads measure native checkout and host query execution separately', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const count = (component) => native.collectOpenappaMetrics().split('\n')
    .filter((line) => line.startsWith('appa_host_postgres_duration_seconds_count{') && line.includes(`component="${component}"`))
    .reduce((total, line) => total + Number(line.split(' ').at(-1)), 0);
  const before = { checkout: count('checkout'), query: count('query') };
  const readCount = 8;
  const results = await Promise.all(Array.from({ length: readCount }, (_, index) => native.loadDeferredReturn({
    organizationId: run.organization,
    sessionId: run.parent.session_id,
    presenter: 'attended',
    spawnCallId: `synthetic-${index}`,
    controlTool: 'execute_remedy_plan',
    supportsDelegation: true,
  }, policy)));
  assert.deepEqual(results, Array(readCount).fill(null));
  assert.equal(count('checkout') - before.checkout, readCount * 2, 'each lookup measures both its preliminary checkout and its explicit lease');
  assert.equal(count('query') - before.query, readCount * 2, 'each lookup measures both its preliminary query and its leased query');
  assert.ok(!native.collectOpenappaMetrics().includes(run.organization), 'metrics never label session or organization identity');
});

const policy = {
  content: `[policy]
version = 2
[[policy.tool]]
name = "agent__reader"
delta = {}
[[policy.tool]]
name = "agent__scout"
delta = { trust = "suspicious" }
[[policy.tool]]
name = "read_inbox"
delta = { trust = "suspicious" }
[[policy.tool]]
name = "publish"
delta = {}
requires = { trust = "trusted" }
[[policy.tool]]
name = "read_salaries"
delta = { audience = ["hr"] }
[[policy.tool]]
name = "post_public"
delta = {}
requires = { audience = { contains = ["public"] } }
[[policy.sanitizer]]
name = "attest-schema"
on = ["tool_output"]
[policy.sanitizer.permits]
trust = { from = "suspicious", to = "trusted" }
[policy.deployment]
context_control = true
`,
  credentials: {},
};
const presentation = { control_tool: 'archestra__execute_remedy_plan', supports_delegation: true };
const schema = {
  type: 'object',
  properties: { days: { type: 'integer', minimum: 0, maximum: 365 } },
  required: ['days'],
};

function family() {
  const organization = `subagent-${randomUUID()}`;
  const parent = { organization_id: organization, presenter: 'attended', caller_id: 'user:test', session_id: `user:test|${randomUUID()}` };
  const hook = async (session, event) =>
    JSON.parse(await native.dispatchHook(JSON.stringify({ ...session, ...event }), policy));
  const remedy = async (session, toolCallId, args) =>
    JSON.parse(
      await native.executeRemedyByOffer(
        JSON.stringify({
          organization_id: organization,
          presenter: 'attended',
          caller_id: session.caller_id,
          trajectory: {
            v: 1,
            session_id: session.session_id,
            ...(session.parent_id ? { parent_id: session.parent_id } : {}),
          },
          ...(toolCallId === undefined
            ? { execution_mode: 'untracked' }
            : { execution_mode: 'tracked', tool_call_id: toolCallId }),
          arguments: args,
          original_arguments: JSON.stringify(args),
          presentation,
        }),
        policy,
      ),
    );
  const call = (callId, tool, extra = {}) => ({
    event: 'tool_call',
    operation_id: `call:${callId}`,
    tool,
    arguments: {},
    presentation,
    ...extra,
  });
  const spawnCall = (callId, extra = {}) =>
    call(callId, 'agent__reader', { arguments: { message: 'count the days' }, spawn: true, ...extra });
  const child = { ...parent, session_id: `${parent.session_id}:agent:s1`, parent_id: parent.session_id };
  return { organization, parent, child, hook, remedy, call, spawnCall };
}

/** The return a delegation call declares: as spoken, or attested against a schema. */
function declaring(returnSchema) {
  return { declares: { label: {}, ...(returnSchema ? { return_schema: returnSchema } : {}) } };
}

/** Dispatches the spawn once, carrying the return it declares. */
async function startSpawn({ parent, hook, spawnCall }, returnSchema) {
  return { call: await hook(parent, spawnCall('s1', declaring(returnSchema))) };
}

async function crossedReturns(run) {
  return native.loadChildReturns(run.organization, run.parent.session_id, {
    childSessionId: run.child.session_id,
    operationPrefix: 'runtime-return:s1:',
  });
}

test('a spawn that declares its return starts its child from that one call', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const { call } = await startSpawn(run, schema);
  assert.equal(call.decision, 'allow_call', JSON.stringify(call));
  assert.ok(call.spawn_binding, 'the real call carries the prepared fork');

  const start = await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  assert.equal(start.decision, 'context', 'the child hears its return contract first');

  const prose = await run.hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r1', output: 'about three days' });
  assert.equal(prose.decision, 'block', 'free text cannot cross an attested return');
  const matching = await run.hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r2', output: '{"days":3}' });
  assert.equal(matching.decision, 'ack');

  const records = await crossedReturns(run);
  assert.deepEqual(records.map((record) => record.value), ['{"days":3}']);
  const result = await run.hook(run.parent, {
    event: 'tool_result',
    tool_call_id: 's1',
    spawned_id: run.child.session_id,
    output: records[0].value,
    outcome: 'success',
  });
  assert.equal(result.decision, 'ack', "the crossed value is the spawn's result");
});

// A narrowing that stands at the spawn's block is applied after the declaration. The spawn's
// approval is spent and its fork prepared only by the call proposed again after it, so no
// withheld call is cancelled and its child's return reaches the parent.
test('a spawn that also narrows releases once, on the call proposed again after its narrowing', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const scout = (callId) =>
    run.call(callId, 'agent__scout', { arguments: { message: 'look around' }, spawn: true, ...declaring() });
  const blocked = await run.hook(run.parent, scout('s1'));
  assert.equal(blocked.decision, 'deny_call', 'the narrowing still blocks the spawn');
  assert.ok(blocked.offers.length > 0, 'the narrowing is offered');
  assert.ok(!blocked.offers.some((offer) => offer.returns), 'the declared return stands, so no plan declares one');
  const narrowed = await run.remedy(run.parent, 's1:narrow', { offer_id: blocked.offers[0].offer_id });
  assert.equal(narrowed.result.isError, false, JSON.stringify(narrowed));

  const call = await run.hook(run.parent, scout('s2'));
  assert.equal(call.decision, 'allow_call', JSON.stringify(call));
  assert.ok(call.spawn_binding, 'the call proposed again carries the prepared fork');

  const child = { ...run.parent, session_id: `${run.parent.session_id}:agent:s2`, parent_id: run.parent.session_id };
  const start = await run.hook(child, { event: 'session_start', spawn_call_id: 's2' });
  assert.equal(start.decision, 'ack', 'a return as spoken gives the child no contract to hear');
  const returned = await run.hook(child, { event: 'child_return', operation_id: 'runtime-return:s2:r1', output: 'nothing unusual' });
  assert.equal(returned.decision, 'ack');
  const [record] = await native.loadChildReturns(run.organization, run.parent.session_id, {
    childSessionId: child.session_id,
    operationPrefix: 'runtime-return:s2:',
  });
  const result = await run.hook(run.parent, {
    event: 'tool_result',
    tool_call_id: 's2',
    spawned_id: child.session_id,
    output: record.value,
    outcome: 'success',
  });
  assert.equal(result.decision, 'ack', JSON.stringify(result));
  assert.equal(result.approved_output, 'nothing unusual');
});

test('a no_return subagent accepts an empty child_return and settles its spawn without narrowing the parent', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const spawned = await run.hook(run.parent, run.spawnCall('s1', { declares: { no_return: true } }));
  assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
  assert.ok(spawned.spawn_binding);

  const start = await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  assert.equal(start.decision, 'context');

  const blocked = await run.hook(run.child, {
    event: 'child_return',
    operation_id: 'runtime-return:s1:r0',
    output: 'unexpected chatter',
  });
  assert.equal(blocked.decision, 'block', JSON.stringify(blocked));

  const returned = await run.hook(run.child, {
    event: 'child_return',
    operation_id: 'runtime-return:s1:r1',
    output: '',
  });
  assert.equal(returned.decision, 'ack', JSON.stringify(returned));

  const [record] = await native.loadChildReturns(run.organization, run.parent.session_id, {
    childSessionId: run.child.session_id,
    operationPrefix: 'runtime-return:s1:',
  });
  assert.equal(record?.value, '');

  const result = await run.hook(run.parent, {
    event: 'tool_result',
    tool_call_id: 's1',
    spawned_id: run.child.session_id,
    output: record.value,
    outcome: 'success',
  });
  assert.equal(result.decision, 'ack', JSON.stringify(result));
  assert.equal(result.approved_output, '');
});

// What Archestra declares for a delegation that runs to its end in its own process.
test('a subagent under a deferred return reads what narrows it, and its answer waits for the parent', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const spawned = await run.hook(run.parent, run.spawnCall('s1', { declares: { deferred: true } }));
  assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
  assert.ok(spawned.spawn_binding);
  assert.equal(spawned.defers_return, true, 'the release names the return it recorded');
  const lookup = {
    organizationId: run.organization,
    sessionId: run.parent.session_id,
    presenter: 'attended',
    spawnCallId: 's1',
    controlTool: presentation.control_tool,
    supportsDelegation: true,
  };
  assert.equal(await native.loadDeferredReturn(lookup, policy), null, 'nothing is deferred while the subagent runs');

  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const read = (callId) => run.hook(run.child, run.call(callId, 'read_inbox'));
  const held = await read('c1');
  assert.equal(held.decision, 'deny_call', JSON.stringify(held));
  assert.equal(held.offers.length, 1, 'no floor bounds the subagent: its own consent is the one plan');
  const consented = await run.remedy(run.child, 'c1:narrow', { offer_id: held.offers[0].offer_id });
  assert.equal(consented.result.isError, false, JSON.stringify(consented));
  assert.equal((await read('c2')).decision, 'allow_call');
  await run.hook(run.child, { event: 'tool_result', tool_call_id: 'c2', output: 'three unread', outcome: 'success' });

  const stop = (request) =>
    run.hook(run.child, { event: 'child_return', operation_id: `runtime-return:s1:${request}`, output: 'three unread' });
  const stopped = await stop('r1');
  assert.equal(stopped.decision, 'defer_return', JSON.stringify(stopped));
  assert.equal(stopped.value, undefined);
  assert.equal((await stop('r2')).decision, 'defer_return', 'the errand is over: a later answer is deferred with the first');
  assert.deepEqual(await crossedReturns(run), [], 'nothing crossed');

  const deferred = await native.loadDeferredReturn(lookup, policy);
  assert.ok(deferred, 'the parent reads a notice in place of the answer');
  assert.notEqual(deferred.accept, deferred.discard);
  const stranger = await run.remedy(run.child, 'c3', { offer_id: deferred.accept });
  assert.notDeepEqual(stranger.result.content, [{ type: 'text', text: 'three unread' }], 'only the parent decides');

  const accepted = await run.remedy(run.parent, 'p1', { offer_id: deferred.accept });
  assert.equal(accepted.result.isError, false, JSON.stringify(accepted));
  assert.equal(accepted.approved_output, 'three unread', "the answer is the control call's result");
  assert.deepEqual(await run.remedy(run.parent, 'p1', { offer_id: deferred.accept }), accepted, 'a retry answers from the record');
  assert.deepEqual(await native.loadDeferredReturn(lookup, policy), deferred, "the spawn's own result keeps the notice");
  assert.deepEqual(await crossedReturns(run), [], 'the accepted answer is no crossing a spawn result carries');
  const published = await run.hook(run.parent, run.call('c9', 'publish'));
  assert.equal(published.decision, 'deny_call', 'the accepted answer narrowed the parent');
});

// Subagents are untrusted: neither the parent nor a sibling may run a child's offer.
test("a child's offer is spent only from the child's own trajectory", { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const sibling = { ...run.child, session_id: `${run.parent.session_id}:agent:s2` };
  for (const [spawnId, child] of [['s1', run.child], ['s2', sibling]]) {
    const spawned = await run.hook(run.parent, run.spawnCall(spawnId, { declares: { deferred: true } }));
    assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
    await run.hook(child, { event: 'session_start', spawn_call_id: spawnId });
  }
  const held = await run.hook(run.child, run.call('c1', 'read_inbox'));
  assert.equal(held.decision, 'deny_call', JSON.stringify(held));
  const offer_id = held.offers[0].offer_id;
  for (const [name, spender] of [['parent', run.parent], ['sibling', sibling]]) {
    const refused = await run.remedy(spender, `${name}:spend`, { offer_id });
    assert.equal(refused.result.isError, true, `${name}: ${JSON.stringify(refused)}`);
    assert.ok(!/Authorized/.test(JSON.stringify(refused)), name);
  }
  const consented = await run.remedy(run.child, 'c1:narrow', { offer_id });
  assert.equal(consented.result.isError, false, 'the refusals left the offer live for its child');
  assert.equal((await run.hook(run.child, run.call('c2', 'read_inbox'))).decision, 'allow_call');
});

test('a return declared on a call that starts no subagent is refused before the call is recorded', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await assert.rejects(run.hook(run.parent, run.call('c1', 'publish', declaring())), { code: 'invalid_input' });
    const recorded = await client.query(
      'SELECT 1 FROM openappa_operations WHERE organization_id = $1 AND session_id = $2 AND operation_id = $3',
      [run.organization, run.parent.session_id, 'call:c1'],
    );
    assert.equal(recorded.rowCount, 0, 'no receipt fences the call');
    assert.equal((await run.hook(run.parent, run.call('c1', 'publish'))).decision, 'allow_call', 'the call without it is judged');
  } finally {
    await client.end();
  }
});

test('a return declared ahead, as the gateway does without an offer, releases only the next spawn', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  // The proxy opens the session at the model's first tool call, before the gateway runs any.
  assert.equal((await run.hook(run.parent, run.call('c0', 'publish'))).decision, 'allow_call');
  await run.hook(run.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });
  const declared = await run.remedy(run.parent, 'ahead:1', { label: {} });
  assert.equal(declared.result.isError, false, JSON.stringify(declared));
  assert.match(declared.approved_output, /^\[appa\] Declared\./);

  const call = await run.hook(run.parent, run.spawnCall('s1'));
  assert.equal(call.decision, 'allow_call', JSON.stringify(call));
  assert.ok(call.spawn_binding, 'the spawn starts its child under the declared return');

  const next = await run.hook(run.parent, run.spawnCall('s2'));
  assert.equal(next.decision, 'deny_call', 'a declaration covers one spawn');
});

/** The attempts the family's log recorded declarations ahead under, in log order. */
async function aheadDeclarations(client, session) {
  return (await client.query(
    `SELECT convert_from(payload, 'UTF8')::jsonb #>> '{host,attempt,host}' AS attempt FROM openappa_events
       WHERE root = (SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2)
         AND convert_from(payload, 'UTF8')::jsonb #>> '{host,kind}' = 'ahead_declared'
       ORDER BY seq`,
    [session.organization_id, session.session_id],
  )).rows.map((row) => row.attempt);
}

test('a declaration ahead is made under its tool call id, and a retry of it answers from the record', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    assert.equal((await run.hook(run.parent, run.call('c0', 'publish'))).decision, 'allow_call');

    const untracked = await run.remedy(run.parent, undefined, { label: {} });
    assert.equal(untracked.decision, 'mcp_result', JSON.stringify(untracked));
    assert.equal(untracked.result.isError, true, 'an untracked remedy names no attempt to declare under');
    assert.deepEqual(await aheadDeclarations(client, run.parent), []);
    assert.equal((await run.hook(run.parent, run.spawnCall('held'))).decision, 'deny_call', 'the spawn stays held');

    const declared = await run.remedy(run.parent, 'ahead:1', { label: {} });
    assert.equal(declared.result.isError, false, JSON.stringify(declared));
    assert.deepEqual(await aheadDeclarations(client, run.parent), ['remedy:ahead:1']);
    assert.deepEqual(await run.remedy(run.parent, 'ahead:1', { label: {} }), declared, 'the retry replays the declaration');
    assert.deepEqual(await aheadDeclarations(client, run.parent), ['remedy:ahead:1'], 'and declares nothing again');

    const call = await run.hook(run.parent, run.spawnCall('s1'));
    assert.equal(call.decision, 'allow_call', JSON.stringify(call));
    assert.ok(call.spawn_binding);
    assert.equal((await run.hook(run.parent, run.spawnCall('s2'))).decision, 'deny_call', 'one declaration released one spawn');
  } finally {
    await client.end();
  }
});

// A background delegation the host declares nothing for: the agent picks the route.
test('an undeclared spawn offers every return route, and one declared ahead with no return reads freely', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  assert.equal((await run.hook(run.parent, run.call('c0', 'publish'))).decision, 'allow_call');
  await run.hook(run.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });

  const held = await run.hook(run.parent, run.spawnCall('held'));
  assert.equal(held.decision, 'deny_call', JSON.stringify(held));
  const routes = held.offers.map((offer) => offer.returns);
  assert.ok(routes.includes('as_spoken'), JSON.stringify(routes));
  assert.ok(routes.includes('void'), JSON.stringify(routes));
  assert.ok(routes.some((route) => route?.sanitizer === 'attest-schema'), JSON.stringify(routes));

  const declared = await run.remedy(run.parent, 'ahead:void', { no_return: true });
  assert.equal(declared.result.isError, false, JSON.stringify(declared));
  const call = await run.hook(run.parent, run.spawnCall('s1'));
  assert.equal(call.decision, 'allow_call', JSON.stringify(call));
  assert.ok(call.spawn_binding);

  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const narrowing = await run.hook(run.child, run.call('c0', 'read_salaries'));
  assert.equal(narrowing.decision, 'deny_call', JSON.stringify(narrowing));
  assert.equal(narrowing.offers.length, 1, 'nothing returns, so no floor bounds the child: its own consent is the one plan');
  const consented = await run.remedy(run.child, 'c0:narrow', { offer_id: narrowing.offers[0].offer_id });
  assert.equal(consented.result.isError, false, JSON.stringify(consented));
  const read = await run.hook(run.child, run.call('c1', 'read_salaries'));
  assert.equal(read.decision, 'allow_call', JSON.stringify(read));
  await run.hook(run.child, { event: 'tool_result', tool_call_id: 'c1', output: 'salaries', outcome: 'success' });
  const stopped = await run.hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r1', output: 'salaries' });
  assert.equal(stopped.decision, 'block', 'nothing of the answer crosses');
  assert.deepEqual(await crossedReturns(run), []);
  const posted = await run.hook(run.parent, run.call('c9', 'post_public'));
  assert.equal(posted.decision, 'allow_call', "the parent's label is unchanged");
});

test('an attested return schema admits only bounded leaves', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const unbounded = {
    type: 'object',
    properties: { note: { type: 'string' } },
    required: ['note'],
  };
  const { call } = await startSpawn(run, unbounded);
  assert.equal(call.decision, 'deny_call', 'a declaration that does not compile is not applied');
  const offer = call.offers.find((candidate) => candidate.returns?.sanitizer === 'attest-schema');
  assert.ok(offer, 'the block still offers its own attestation');
  await assert.rejects(
    () => run.remedy(run.parent, 's1:return', { offer_id: offer.offer_id, label: {}, return_schema: unbounded }),
    /return_schema.*does not compile.*return shape/,
    'the attestation plan rejects an unsupported return-shape dialect',
  );
  const held = await run.hook(run.parent, run.spawnCall('s2'));
  assert.equal(held.decision, 'deny_call', 'a refused declaration leaves the spawn held');
});

test("an attested child may read untrusted data and still answer at its parent's trust", { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  await startSpawn(run, schema);
  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const held = await run.hook(run.child, run.call('r1', 'read_inbox'));
  assert.equal(held.decision, 'deny_call', 'the child accepts the trust drop first');
  const accepted = await run.remedy(run.child, 'r1:accept', { offer_id: held.offers[0].offer_id, label: {} });
  assert.equal(accepted.result.isError, false);
  assert.equal((await run.hook(run.child, run.call('r2', 'read_inbox'))).decision, 'allow_call');
  await run.hook(run.child, { event: 'tool_result', tool_call_id: 'r2', output: 'lease ends in 3 days', outcome: 'success' });
  const returned = await run.hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r1', output: '{"days":3}' });
  assert.equal(returned.decision, 'ack');

  const [record] = await crossedReturns(run);
  await run.hook(run.parent, {
    event: 'tool_result',
    tool_call_id: 's1',
    spawned_id: run.child.session_id,
    output: record.value,
    outcome: 'success',
  });
  assert.equal((await run.hook(run.parent, run.call('p1', 'publish'))).decision, 'allow_call', 'the parent is still trusted');
});

// The pinned runtime still offers the attestation to a suspicious parent and
// refuses it on execution with no answer. That answer reaches the model as an
// error result, not as a runtime failure that ends the turn.
test('a suspicious parent is not offered an attested return', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  const held = await run.hook(run.parent, run.call('r1', 'read_inbox'));
  await run.remedy(run.parent, 'r1:accept', { offer_id: held.offers[0].offer_id, label: {} });
  assert.equal((await run.hook(run.parent, run.call('r2', 'read_inbox'))).decision, 'allow_call');
  await run.hook(run.parent, { event: 'tool_result', tool_call_id: 'r2', output: 'lease ends in 3 days', outcome: 'success' });

  const spawn = await run.hook(run.parent, run.spawnCall('s1', declaring(schema)));
  assert.equal(spawn.decision, 'deny_call', 'the attested return is not applied');
  const returns = spawn.offers.map((offer) => offer.returns);
  assert.ok(returns.includes('as_spoken'));
  assert.ok(!returns.some((route) => route?.sanitizer === 'attest-schema'), 'the attestation would be refused');
});

test('a child returning as spoken may not read untrusted data', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  await startSpawn(run);
  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const read = await run.hook(run.child, run.call('r1', 'read_inbox'));
  assert.equal(read.decision, 'deny_call');
  assert.deepEqual(read.offers ?? [], [], 'no remedy lets its free text carry untrusted data to the parent');
});

test('a child that reads protected data hands it to its parent only under its label', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const asSpoken = family();
  await startSpawn(asSpoken);
  await asSpoken.hook(asSpoken.child, { event: 'session_start', spawn_call_id: 's1' });
  const refused = await asSpoken.hook(asSpoken.child, asSpoken.call('r1', 'read_salaries'));
  assert.equal(refused.decision, 'deny_call');
  assert.deepEqual(refused.offers ?? [], [], 'no remedy lets its free text carry protected data to the parent');
  assert.equal((await asSpoken.hook(asSpoken.parent, asSpoken.call('p1', 'post_public'))).decision, 'allow_call');

  const floored = family();
  const spawned = await floored.hook(floored.parent, floored.spawnCall('s1', { declares: { label: { audience: ['hr'] } } }));
  assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
  await floored.hook(floored.child, { event: 'session_start', spawn_call_id: 's1' });
  const before = await floored.hook(floored.child, floored.call('c0', 'post_public'));
  assert.equal(before.decision, 'allow_call', 'the child still reaches the public');
  await floored.hook(floored.child, { event: 'tool_result', tool_call_id: 'c0', output: 'posted', outcome: 'success' });
  // The declared floor holds the narrowing, so the runtime accepts it at the block.
  const read = await floored.hook(floored.child, floored.call('r1', 'read_salaries'));
  assert.equal(read.decision, 'allow_call', JSON.stringify(read));
  await floored.hook(floored.child, { event: 'tool_result', tool_call_id: 'r1', output: 'salary bands', outcome: 'success' });
  const posted = await floored.hook(floored.child, floored.call('c1', 'post_public'));
  assert.equal(posted.decision, 'deny_call', 'the child narrowed to the readers its floor names');
  const returned = await floored.hook(floored.child, { event: 'child_return', operation_id: 'runtime-return:s1:r1', output: 'salary bands' });
  assert.equal(returned.decision, 'ack');
  const [record] = await crossedReturns(floored);
  const result = await floored.hook(floored.parent, {
    event: 'tool_result',
    tool_call_id: 's1',
    spawned_id: floored.child.session_id,
    output: record.value,
    outcome: 'success',
  });
  assert.equal(result.decision, 'ack', JSON.stringify(result));
  const status = await native.getOpenappaStatus(floored.organization, floored.parent.session_id, 'attended', policy);
  assert.equal(status.audience, 'hr', 'the return narrowed the parent to its readers');
  const sent = await floored.hook(floored.parent, floored.call('p1', 'post_public'));
  assert.equal(sent.decision, 'deny_call', 'the parent cannot send what its child read to a wider audience');
  assert.deepEqual(sent.outcomes, ['hard_block']);
});

// A child that answers a follow-up returns again under the same spawn call.
// The LLM proxy approves such a child once, with its newest return, and it
// accepts the return the spawn call kept. It also ends a turn that has no text
// as a turn, not as a child end. The tests below are the reasons.

/** A child that returns as spoken, with each of its turns ended. */
async function returningChild(turns) {
  const run = family();
  await startSpawn(run);
  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const childEnd = (output) =>
    run.hook(run.child, { event: 'child_end', operation_id: `turn:${randomUUID()}`, spawn_call_id: 's1', output });
  const end = async (output) => {
    assert.equal((await childEnd(output)).decision, 'ack', 'each turn crosses its own return');
  };
  for (const output of turns) await end(output);
  const turnEnd = () => run.hook(run.child, { event: 'turn_end', operation_id: `turn:${randomUUID()}` });
  const call = () => run.hook(run.child, run.call(randomUUID(), 'publish'));
  const approve = (output) =>
    run.hook(run.parent, {
      event: 'tool_result',
      tool_call_id: 's1',
      spawned_id: run.child.session_id,
      output,
      outcome: 'success',
    });
  const crossed = async () =>
    (await native.loadChildReturns(run.organization, run.parent.session_id, { childSessionId: run.child.session_id })).map(
      (record) => record.value,
    );
  return { childEnd, end, turnEnd, call, approve, crossed };
}

test('a child end with no value ends the child', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const child = await returningChild([]);
  await child.end(undefined);

  assert.equal((await child.call()).decision, 'deny_call', 'the ended child can call no tool');
  assert.equal((await child.childEnd('answer to a follow-up')).decision, 'block', 'and it can return nothing');
  assert.deepEqual(await child.crossed(), []);
});

test('a child whose turn ended as a turn can still work and return', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const child = await returningChild([]);
  assert.equal((await child.turnEnd()).decision, 'ack');

  assert.equal((await child.call()).decision, 'allow_call');
  await child.end('answer to a follow-up');
  assert.deepEqual(await child.crossed(), ['answer to a follow-up']);
  assert.equal((await child.approve('answer to a follow-up')).decision, 'ack');
});

test('a spawn result is replayed only for the latest return of its child', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const child = await returningChild(['first answer', 'second answer']);
  assert.deepEqual(await child.crossed(), ['second answer', 'first answer'], 'the newest return is first');

  const older = await child.approve('first answer');
  assert.equal(older.decision, 'block', 'an older return is not replayed');
  assert.notEqual(older.approved_output, 'first answer');
});

test('a spawn call keeps the first return that the runtime approved for it', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const child = await returningChild(['first answer']);
  const first = await child.approve('first answer');
  assert.equal(first.decision, 'ack');
  assert.equal(first.approved_output, 'first answer');

  await child.end('second answer');
  assert.deepEqual(await child.crossed(), ['second answer', 'first answer']);
  const second = await child.approve('second answer');
  assert.equal(second.decision, 'ack');
  assert.equal(second.approved_output, 'first answer', 'the later result gets the kept return');
});

test('a delivered background return remains readable after a parent turn and a process restart', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  await startSpawn(run);
  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
  const output = 'the finished background turn';
  assert.equal((await run.hook(run.child, {
    event: 'child_end', operation_id: 'child-end:background', spawn_call_id: 's1', output,
  })).decision, 'ack');
  const approve = () => run.hook(run.parent, {
    event: 'tool_result', tool_call_id: 's1', spawned_id: run.child.session_id,
    output, outcome: 'success',
  });
  const first = await approve();
  assert.equal(first.decision, 'ack');
  assert.equal(first.approved_output, output);
  await run.hook(run.parent, { event: 'turn_end', operation_id: 'parent-end:background' });

  // initializeOpenappa is idempotent. Use fresh processes, which cannot have
  // the parent's in-memory state, to prove that the durable ledger suffices.
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const replay = JSON.parse(execFileSync(process.execPath, ['-e', `
      const native = require('./index.cjs');
      const input = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      (async () => {
        await native.initializeOpenappa(input.databaseUrl, 2);
        const records = await native.loadChildReturns(input.event.organization_id, input.event.session_id);
        const decision = JSON.parse(await native.dispatchHook(JSON.stringify(input.event), input.policy));
        process.stdout.write(JSON.stringify({ records, decision }), () => process.exit(0));
      })().catch(error => {
        process.stderr.write(String(error), () => process.exit(1));
      });
    `], {
      cwd: __dirname,
      input: JSON.stringify({
        databaseUrl,
        policy,
        event: {
          ...run.parent, event: 'tool_result', tool_call_id: 's1',
          spawned_id: run.child.session_id, output, outcome: 'success',
        },
      }),
      encoding: 'utf8',
      timeout: 15000,
    }));
    assert.deepEqual(replay.records.map((record) => record.value), [output]);
    assert.deepEqual(replay.decision, first);
  }
});

// The decision `child_return` comes from a child's event when the value that crossed differs
// from what the child said, and only there: the parent's spawn result answers `ack` with the
// text it was handed. The host echoes the returned value, then reports the parent's result.
test('a rewritten child return answers child_return, crosses through its echo, and the parent result keeps it', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const listSchema = {
    type: 'object',
    properties: {
      days: { type: 'integer', minimum: 0, maximum: 365 },
      list: { type: 'array', items: { type: 'integer', minimum: 0, maximum: 365 }, maxItems: 256 },
    },
    required: ['days', 'list'],
  };
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    for (const event of ['child_return', 'child_end']) {
      const run = family();
      const { call } = await startSpawn(run, listSchema);
      assert.equal(call.decision, 'allow_call');
      await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
      const said = `{ "days": 3, "list": [${Array.from({ length: 256 }, (_, i) => 100 + (i % 200)).join(', ')}] }`;
      const extra = event === 'child_end' ? { spawn_call_id: 's1' } : {};
      const staged = await run.hook(run.child, { event, operation_id: 'runtime-return:s1:r1', output: said, ...extra });
      assert.equal(staged.decision, 'child_return', 'the crossed form differs from what was said');
      assert.equal(staged.value, JSON.stringify(JSON.parse(said)));
      const echo = await run.hook(run.child, { event, operation_id: 'runtime-return:s1:r1:echo', output: staged.value, ...extra });
      assert.equal(echo.decision, 'ack', 'the canonical value crosses');
      const records = await crossedReturns(run);
      assert.deepEqual(records.map((record) => record.value), [staged.value]);
      const result = (output) => run.hook(run.parent, { event: 'tool_result', tool_call_id: 's1', spawned_id: run.child.session_id, output, outcome: 'success' });
      const first = await result(staged.value);
      assert.equal(first.decision, 'ack', 'the parent result is never child_return');
      assert.equal(first.approved_output, staged.value);
      // Over 1 KiB, the stored text is in the decision and the column holds its digest.
      const stored = (await client.query(
        'SELECT approved_output, decision FROM openappa_processed_results WHERE organization_id=$1 AND session_id=$2 AND tool_call_id=$3',
        [run.organization, run.parent.session_id, 's1'],
      )).rows[0];
      assert.equal(stored.decision.approved_output, staged.value);
      assert.match(stored.approved_output, /^sha256:[0-9a-f]{64}$/);
      // A replay, and a later return for the same call, come back as the first.
      assert.deepEqual(await result(staged.value), first);
      await run.hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r2', output: '{"days":4,"list":[9]}' });
      const later = await result('{"days":4,"list":[9]}');
      assert.equal(later.approved_output, staged.value, 'the kept return comes from the stored decision');
    }
  } finally {
    await client.end();
  }
});

// A background subagent returns as spoken, under its parent's label as a floor. Enforce refuses a
// read below that floor with no plan. The Observe line accepts the read, records the acceptance,
// and the child's return narrows the parent.
test('the Observe line accepts and records a background child read below its floor, and the parent narrows', { skip: !databaseUrl }, async (t) => {
  await native.initializeOpenappa(databaseUrl, 2);
  const db = new Client({ connectionString: databaseUrl });
  await db.connect();
  const organizations = [];
  t.after(async () => {
    await db.query('DELETE FROM organization WHERE id = ANY($1)', [organizations]);
    await db.end();
  });
  const observe = { ...policy, guardrails: { mode: 'observe', personApproval: 'ask', enforcedMarks: [] } };
  const acceptances = async (run) => {
    const { rows } = await db.query(
      `SELECT convert_from(payload, 'UTF8') AS payload FROM openappa_events
       WHERE root = (SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2)`,
      [run.organization, run.child.session_id],
    );
    return rows
      .map((row) => JSON.parse(row.payload))
      .flatMap((entry) => (Array.isArray(entry) ? entry : entry.facts))
      .filter((fact) => fact.Acceptance);
  };
  const organized = async (run) => {
    organizations.push(run.organization);
    await db.query('INSERT INTO organization (id, name, slug, created_at) VALUES ($1, $1, $1, now())', [run.organization]);
    return run;
  };
  for (const { tool, narrowed } of [
    { tool: 'read_inbox', narrowed: { trust: 'suspicious', audience: 'public' } },
    { tool: 'read_salaries', narrowed: { trust: 'trusted', audience: 'hr' } },
  ]) {
    const enforced = await organized(family());
    await startSpawn(enforced);
    await enforced.hook(enforced.child, { event: 'session_start', spawn_call_id: 's1' });
    const refused = await enforced.hook(enforced.child, enforced.call('r1', tool));
    assert.equal(refused.decision, 'deny_call', `${tool} under Enforce`);
    assert.deepEqual(refused.outcomes, ['hard_block'], `${tool} under Enforce`);
    assert.deepEqual(refused.offers ?? [], [], `${tool} under Enforce`);
    assert.deepEqual(await acceptances(enforced), [], `${tool} under Enforce accepts nothing`);

    const run = await organized(family());
    const hook = async (session, event) =>
      JSON.parse(await native.dispatchHook(JSON.stringify({ ...session, ...event }), observe));
    const spawned = await hook(run.parent, run.spawnCall('s1', declaring()));
    assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
    await hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
    const read = await hook(run.child, run.call('r1', tool));
    assert.equal(read.decision, 'allow_call', `${tool} under Observe: ${JSON.stringify(read)}`);
    assert.equal((await acceptances(run)).length, 1, `${tool}: the narrowing below the floor is recorded`);
    await hook(run.child, { event: 'tool_result', tool_call_id: 'r1', output: 'the data', outcome: 'success' });

    const returned = await hook(run.child, { event: 'child_return', operation_id: 'runtime-return:s1:r1', output: 'the data' });
    assert.equal(returned.decision, 'ack', JSON.stringify(returned));
    const [record] = await crossedReturns(run);
    assert.ok(record, `${tool}: the return crosses to the parent`);
    const result = await hook(run.parent, {
      event: 'tool_result',
      tool_call_id: 's1',
      spawned_id: run.child.session_id,
      output: record.value,
      outcome: 'success',
    });
    assert.equal(result.decision, 'ack', JSON.stringify(result));
    const status = await native.getOpenappaStatus(run.organization, run.parent.session_id, 'attended', observe);
    assert.deepEqual({ trust: status.trust, audience: status.audience }, narrowed, `${tool}: the parent takes the narrower label`);
    const { rows } = await db.query(
      `SELECT trust_after AS trust, audience_after AS audience FROM openappa_label_changes
       WHERE organization_id = $1 ORDER BY created_at DESC, id DESC LIMIT 1`,
      [run.organization],
    );
    assert.deepEqual(rows, [narrowed], `${tool}: the session trace records the parent's narrower label`);
  }
});

test('block-declared no_return overrides default deferred declarations for both async fan-out settlement and synchronous fan-out output discard', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);

  // 1. Async Workflow fan-out settled via settleFanOutCall:
  // Ahead declarations intentionally refuse fan-out calls and offer block-scoped plans (including `returns: "void"`).
  // Retrying the fan-out call still carries the proxy's default `declares: { deferred: true }` on the wire.
  const wf = family();
  assert.equal((await wf.hook(wf.parent, wf.call('c0', 'publish'))).decision, 'allow_call');
  await wf.hook(wf.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });
  const declaredWf = await wf.remedy(wf.parent, 'remedy-wf-ahead', { no_return: true });
  assert.equal(declaredWf.result.isError, false, JSON.stringify(declaredWf));
  const wfHeld = await wf.hook(
    wf.parent,
    wf.spawnCall('wf-held', {
      fan_out_spawn: true,
      fan_out_keyed: false,
      declares: { deferred: true },
    }),
  );
  assert.equal(wfHeld.decision, 'deny_call', JSON.stringify(wfHeld));
  const wfVoidOffer = wfHeld.offers.find((offer) => offer.returns === 'void');
  assert.ok(wfVoidOffer, JSON.stringify(wfHeld));
  const appliedWf = await wf.remedy(wf.parent, 'remedy-wf-void', { offer_id: wfVoidOffer.offer_id });
  assert.equal(appliedWf.result.isError, false, JSON.stringify(appliedWf));
  const wfAllowed = await wf.hook(
    wf.parent,
    wf.spawnCall('wf-1', {
      fan_out_spawn: true,
      fan_out_keyed: false,
      declares: { deferred: true },
    }),
  );
  assert.equal(wfAllowed.decision, 'allow_call', JSON.stringify(wfAllowed));
  assert.equal(wfAllowed.no_return, true, JSON.stringify(wfAllowed));
  // Premature settlement before any fan-out child starts or while a started child is still running
  // leaves the fan-out open instead of closing it early.
  assert.deepEqual(
    await wf.hook(wf.parent, { event: 'settle_call', tool_call_id: 'wf-1' }),
    { decision: 'ack', fan_out_settled: false },
  );
  const wfChildStart = await wf.hook(wf.child, { event: 'session_start' });
  assert.equal(wfChildStart.fan_out, true, JSON.stringify(wfChildStart));
  assert.equal(wfChildStart.spawn_call_id, 'wf-1', JSON.stringify(wfChildStart));
  assert.deepEqual(
    await wf.hook(wf.parent, { event: 'settle_call', tool_call_id: 'wf-1' }),
    { decision: 'ack', fan_out_settled: false },
  );
  // A blocked child_end (non-empty output under no_return) keeps the child open, so premature
  // settlement still refuses to close the fan-out.
  const wfBlockedEnd = await wf.hook(wf.child, {
    event: 'child_end',
    operation_id: 'child_end:wf-child-blocked',
    spawn_call_id: 'wf-1',
    output: 'must not cross',
  });
  assert.equal(wfBlockedEnd.decision, 'block', JSON.stringify(wfBlockedEnd));
  assert.deepEqual(
    await wf.hook(wf.parent, { event: 'settle_call', tool_call_id: 'wf-1' }),
    { decision: 'ack', fan_out_settled: false },
  );
  // An empty child_turn_end permanently closes a no_return fan-out member.
  const wfChildEnd = await wf.hook(wf.child, {
    event: 'child_turn_end',
    operation_id: 'child_turn_end:wf-child-1',
    spawn_call_id: 'wf-1',
  });
  assert.equal(wfChildEnd.decision, 'ack', JSON.stringify(wfChildEnd));
  const settledWf = await wf.hook(wf.parent, {
    event: 'settle_call',
    tool_call_id: 'wf-1',
  });
  assert.deepEqual(settledWf, { decision: 'ack', fan_out_settled: true, no_return: true });

  // 2. Synchronous AgentSwarm fan-out settled via tool_result (settle_fan_out: true):
  const swarm = family();
  assert.equal((await swarm.hook(swarm.parent, swarm.call('c0', 'publish'))).decision, 'allow_call');
  await swarm.hook(swarm.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });
  const declaredSwarm = await swarm.remedy(swarm.parent, 'remedy-swarm-ahead', { no_return: true });
  assert.equal(declaredSwarm.result.isError, false, JSON.stringify(declaredSwarm));
  const swarmHeld = await swarm.hook(
    swarm.parent,
    swarm.spawnCall('swarm-held', {
      fan_out_spawn: true,
      fan_out_keyed: true,
      declares: { deferred: true },
    }),
  );
  assert.equal(swarmHeld.decision, 'deny_call', JSON.stringify(swarmHeld));
  const swarmVoidOffer = swarmHeld.offers.find((offer) => offer.returns === 'void');
  assert.ok(swarmVoidOffer, JSON.stringify(swarmHeld));
  const appliedSwarm = await swarm.remedy(swarm.parent, 'remedy-swarm-void', { offer_id: swarmVoidOffer.offer_id });
  assert.equal(appliedSwarm.result.isError, false, JSON.stringify(appliedSwarm));
  const swarmAllowed = await swarm.hook(
    swarm.parent,
    swarm.spawnCall('swarm-1', {
      fan_out_spawn: true,
      fan_out_keyed: true,
      declares: { deferred: true },
    }),
  );
  assert.equal(swarmAllowed.decision, 'allow_call', JSON.stringify(swarmAllowed));
  assert.equal(swarmAllowed.no_return, true, JSON.stringify(swarmAllowed));
  const swarmResult = await swarm.hook(swarm.parent, {
    event: 'tool_result',
    tool_call_id: 'swarm-1',
    output: 'sensitive swarm member output',
    outcome: 'success',
    settle_fan_out: true,
  });
  assert.equal(swarmResult.decision, 'ack', JSON.stringify(swarmResult));
  assert.equal(swarmResult.output_source, 'runtime', JSON.stringify(swarmResult));
  assert.match(swarmResult.approved_output, /Subagent swarm completed \(no_return declared; output discarded\)/);

  // A failed `no_return` fan-out swarm (`outcome: 'failure'`) discards untrusted output while
  // reporting failure instead of a false completion message.
  const swarmFailAllowed = await swarm.hook(
    swarm.parent,
    swarm.spawnCall('swarm-fail', {
      fan_out_spawn: true,
      fan_out_keyed: true,
      declares: { no_return: true },
      clears_ahead: true,
    }),
  );
  assert.equal(swarmFailAllowed.decision, 'allow_call', JSON.stringify(swarmFailAllowed));
  assert.equal(swarmFailAllowed.no_return, true, JSON.stringify(swarmFailAllowed));
  const swarmFailResult = await swarm.hook(swarm.parent, {
    event: 'tool_result',
    tool_call_id: 'swarm-fail',
    output: 'sensitive swarm failure output',
    outcome: 'failure',
    settle_fan_out: true,
  });
  assert.equal(swarmFailResult.decision, 'ack', JSON.stringify(swarmFailResult));
  assert.equal(swarmFailResult.output_source, 'runtime', JSON.stringify(swarmFailResult));
  assert.match(swarmFailResult.approved_output, /Subagent swarm failed \(no_return declared; output discarded\)/);
  assert.doesNotMatch(swarmFailResult.approved_output, /completed/);
  assert.doesNotMatch(swarmFailResult.approved_output, /sensitive swarm failure output/);
});

test('an unmarked child does not fall back to a single in-flight spawn when open fan-out lookup fails', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const wf = family();
  const wfAllowed = await wf.hook(
    wf.parent,
    wf.spawnCall('wf-open', {
      fan_out_spawn: true,
      fan_out_keyed: false,
      declares: { deferred: true },
    }),
  );
  assert.equal(wfAllowed.decision, 'allow_call', JSON.stringify(wfAllowed));

  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    await client.query(
      `UPDATE openappa_events SET payload = 'corrupt-json'::bytea
       WHERE root = (SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2)`,
      [wf.organization, wf.parent.session_id],
    );
    await assert.rejects(
      wf.hook(wf.child, { event: 'session_start' }),
      { code: 'storage' },
    );
  } finally {
    await client.end();
  }
});

test('an attested return_schema with additionalProperties: false enforces a closed object, rejects undeclared properties, and refuses open additionalProperties: true', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const closedSchema = {
    type: 'object',
    additionalProperties: false,
    properties: {
      days: { type: 'integer', minimum: 0, maximum: 365 },
      nested: {
        type: 'object',
        additionalProperties: false,
        properties: { ok: { type: 'boolean' } },
        required: ['ok'],
      },
    },
    required: ['days', 'nested'],
  };
  const openSchema = {
    ...closedSchema,
    additionalProperties: true,
  };

  // 1. Open object (`additionalProperties: true`) is refused on both inline `declares` and ahead `remedy`.
  const openRun = family();
  assert.equal((await openRun.hook(openRun.parent, openRun.call('c0', 'publish'))).decision, 'allow_call');
  await openRun.hook(openRun.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });
  const openInline = await openRun.hook(
    openRun.parent,
    openRun.spawnCall('s-open', declaring(openSchema)),
  );
  assert.equal(openInline.decision, 'deny_call', JSON.stringify(openInline));
  await assert.rejects(
    () =>
      openRun.remedy(openRun.parent, 'remedy-open', {
        label: {},
        return_schema: openSchema,
      }),
    /return_schema.*does not compile.*return shape/,
  );

  // 2. Closed object (`additionalProperties: false`) dispatched unchanged on inline `declares` and ahead `remedy`
  // blocks undeclared extra fields (`note`, nested `leak`) after an untrusted read and admits exact fields at parent trust.
  for (const mode of ['inline', 'ahead']) {
    const run = family();
    assert.equal((await run.hook(run.parent, run.call('c0', 'publish'))).decision, 'allow_call');
    await run.hook(run.parent, { event: 'tool_result', tool_call_id: 'c0', output: 'sent', outcome: 'success' });
    if (mode === 'ahead') {
      const declared = await run.remedy(run.parent, 'remedy-closed', {
        label: {},
        return_schema: closedSchema,
      });
      assert.equal(declared.result.isError, false, JSON.stringify(declared));
    }
    const call = await run.hook(
      run.parent,
      run.spawnCall('s-closed', mode === 'inline' ? declaring(closedSchema) : {}),
    );
    assert.equal(call.decision, 'allow_call', `${mode}: ${JSON.stringify(call)}`);

    await run.hook(run.child, { event: 'session_start', spawn_call_id: 's-closed' });
    const heldInbox = await run.hook(run.child, run.call('r-inbox-1', 'read_inbox'));
    assert.equal(heldInbox.decision, 'deny_call', JSON.stringify(heldInbox));
    const acceptedInbox = await run.remedy(run.child, 'r-inbox-accept', {
      offer_id: heldInbox.offers[0].offer_id,
      label: {},
    });
    assert.equal(acceptedInbox.result.isError, false, JSON.stringify(acceptedInbox));
    const untrustedRead = await run.hook(run.child, run.call('r-inbox-2', 'read_inbox'));
    assert.equal(untrustedRead.decision, 'allow_call', JSON.stringify(untrustedRead));
    await run.hook(run.child, {
      event: 'tool_result',
      tool_call_id: 'r-inbox-2',
      output: 'untrusted external payload',
      outcome: 'success',
    });

    // Undeclared top-level property `note` is rejected by the closed ReturnShape.
    const extraTop = await run.hook(run.child, {
      event: 'child_end',
      operation_id: 'child_end:extra-top',
      spawn_call_id: 's-closed',
      output: JSON.stringify({ days: 3, nested: { ok: true }, note: 'untrusted external payload' }),
    });
    assert.equal(extraTop.decision, 'block', `${mode}: ${JSON.stringify(extraTop)}`);
    assert.match(extraTop.reason, /undeclared field/i);

    // Undeclared nested property `leak` is also rejected.
    const extraNested = await run.hook(run.child, {
      event: 'child_end',
      operation_id: 'child_end:extra-nested',
      spawn_call_id: 's-closed',
      output: JSON.stringify({ days: 3, nested: { ok: true, leak: 'untrusted' } }),
    });
    assert.equal(extraNested.decision, 'block', `${mode}: ${JSON.stringify(extraNested)}`);
    assert.match(extraNested.reason, /undeclared field/i);

    // Exact closed object crosses cleanly and leaves the parent trusted (`publish` still allowed).
    const validPayload = JSON.stringify({ days: 3, nested: { ok: true } });
    const validEnd = await run.hook(run.child, {
      event: 'child_end',
      operation_id: 'child_end:valid',
      spawn_call_id: 's-closed',
      output: validPayload,
    });
    assert.ok(
      validEnd.decision === 'ack' || validEnd.decision === 'child_return',
      `${mode}: ${JSON.stringify(validEnd)}`,
    );
    const crossedValue = validEnd.value ?? validPayload;
    if (validEnd.decision === 'child_return') {
      const echo = await run.hook(run.child, {
        event: 'child_end',
        operation_id: 'child_end:valid:echo',
        spawn_call_id: 's-closed',
        output: crossedValue,
      });
      assert.equal(echo.decision, 'ack', JSON.stringify(echo));
    }
    const parentResult = await run.hook(run.parent, {
      event: 'tool_result',
      tool_call_id: 's-closed',
      spawned_id: run.child.session_id,
      output: crossedValue,
      outcome: 'success',
    });
    assert.equal(parentResult.decision, 'ack', JSON.stringify(parentResult));
    assert.equal(
      (await run.hook(run.parent, run.call('c-after', 'publish'))).decision,
      'allow_call',
      `${mode}: attested closed schema preserves parent trust`,
    );
  }
});

test('an explicit inline deferred return clears an unspent ahead declaration while default deferred keeps ahead precedence', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);

  for (const [label, aheadArgs] of [
    ['no_return', { no_return: true }],
    ['as_spoken', { label: {} }],
  ]) {
    const run = family();
    await run.hook(run.parent, { event: 'session_start' });

    const ahead = await run.remedy(run.parent, `ahead-${label}`, aheadArgs);
    assert.equal(ahead.result.isError, false, JSON.stringify(ahead));

    const spawn = await run.hook(
      run.parent,
      run.spawnCall('s1', {
        spawn_naming: 'named',
        declares: { deferred: true },
        clears_ahead: true,
      }),
    );
    assert.equal(spawn.decision, 'allow_call', `${label}: ${JSON.stringify(spawn)}`);
    assert.equal(spawn.defers_return, true, `${label}: inline deferred must release with defers_return`);
    assert.equal(spawn.no_return, undefined, `${label}: inline deferred must clear stale no_return ahead`);

    await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });
    const heldRead = await run.hook(run.child, run.call('c-read-1', 'read_inbox'));
    assert.equal(heldRead.decision, 'deny_call', `${label}: ${JSON.stringify(heldRead)}`);
    assert.equal(
      heldRead.offers.length,
      1,
      `${label}: deferred child must not be pinned to parent's floor`,
    );
    const consented = await run.remedy(run.child, 'c-read-consent', {
      offer_id: heldRead.offers[0].offer_id,
    });
    assert.equal(consented.result.isError, false, JSON.stringify(consented));
    assert.equal(
      (await run.hook(run.child, run.call('c-read-2', 'read_inbox'))).decision,
      'allow_call',
    );
    await run.hook(run.child, {
      event: 'tool_result',
      tool_call_id: 'c-read-2',
      output: 'untrusted ticket overcharge $480',
      outcome: 'success',
    });

    const stopped = await run.hook(run.child, {
      event: 'child_return',
      operation_id: 'runtime-return:s1:r1',
      output: 'Verified overcharge is $480',
    });
    assert.equal(stopped.decision, 'defer_return', `${label}: ${JSON.stringify(stopped)}`);

    const deferred = await native.loadDeferredReturn(
      {
        organizationId: run.organization,
        sessionId: run.parent.session_id,
        presenter: 'attended',
        spawnCallId: 's1',
        controlTool: presentation.control_tool,
        supportsDelegation: true,
      },
      policy,
    );
    assert.ok(deferred, `${label}: narrowing answer must produce Accept/Discard offers`);
    assert.ok(deferred.accept && deferred.discard);
    const accepted = await run.remedy(run.parent, 'p-accept', { offer_id: deferred.accept });
    assert.equal(accepted.result.isError, false, JSON.stringify(accepted));
    assert.equal(accepted.approved_output, 'Verified overcharge is $480');
  }
});

test('a spawned child and grandchild inherit pre-spawn parent tool results and remedy outcomes across parent_id hops while withholding post-spawn parent activity', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  await run.hook(run.parent, { event: 'session_start' });

  // 1. Parent completes an ordinary call (`pre-publish`) and a tracked remedy (`pre-remedy`) before spawning `s1`.
  assert.equal(
    (await run.hook(run.parent, run.call('pre-publish', 'publish'))).decision,
    'allow_call',
  );
  const parentProcessed = await run.hook(run.parent, {
    event: 'tool_result',
    tool_call_id: 'pre-publish',
    output: 'approved parent pre-spawn output',
    outcome: 'success',
  });
  assert.equal(parentProcessed.decision, 'ack', JSON.stringify(parentProcessed));

  const preRemedy = await run.remedy(run.parent, 'pre-remedy', { label: {} });
  assert.equal(preRemedy.result.isError, false, JSON.stringify(preRemedy));
  const parentRemedyRecord = await native.readRemedyOutcome(
    run.organization,
    run.parent.session_id,
    'pre-remedy',
  );
  assert.equal(parentRemedyRecord.state, 'complete', JSON.stringify(parentRemedyRecord));

  // 2. Parent spawns `child` (`s1`), and `child` starts and spawns `grandchild` (`s2`).
  const spawnChild = await run.hook(
    run.parent,
    run.spawnCall('s1', {
      spawn_naming: 'named',
      declares: { deferred: true },
      clears_ahead: true,
    }),
  );
  assert.equal(spawnChild.decision, 'allow_call', JSON.stringify(spawnChild));
  await run.hook(run.child, { event: 'session_start', spawn_call_id: 's1' });

  // 3. Parent performs post-spawn activity (`post-publish` and `post-remedy`) after `s1` was created.
  assert.equal(
    (await run.hook(run.parent, run.call('post-publish', 'publish'))).decision,
    'allow_call',
  );
  assert.equal(
    (
      await run.hook(run.parent, {
        event: 'tool_result',
        tool_call_id: 'post-publish',
        output: 'parent-only post-spawn output',
        outcome: 'success',
      })
    ).decision,
    'ack',
  );
  const postRemedy = await run.remedy(run.parent, 'post-remedy', { no_return: true });
  assert.equal(postRemedy.result.isError, false, JSON.stringify(postRemedy));

  // Simulate two remedies claimed by the parent before `s1`'s `forked_at` watermark:
  // - `pending-at-spawn`: claimed before `forked_at` and still `pending`
  // - `straddle-remedy`: claimed before `forked_at` (`created_at < forked_at`) and completed
  //   after `forked_at` (`completed_at > forked_at`)
  const straddleRemedy = await run.remedy(run.parent, 'straddle-remedy', { label: {} });
  assert.equal(straddleRemedy.result.isError, false, JSON.stringify(straddleRemedy));

  const pg = new Client({ connectionString: databaseUrl });
  await pg.connect();
  try {
    const {
      rows: [{ root: parentRoot }],
    } = await pg.query(
      'SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2',
      [run.organization, run.parent.session_id],
    );
    const {
      rows: [{ forked_at: childForkedAt }],
    } = await pg.query(
      'SELECT forked_at FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2',
      [run.organization, run.child.session_id],
    );
    assert.ok(childForkedAt, 'spawned child must record forked_at watermark');

    await pg.query(
      `INSERT INTO openappa_operations (organization_id, caller_id, session_id, operation_id, root, status, input, decision, created_at)
       VALUES ($1, $2, $3, 'remedy:pending-at-spawn', $4, 'pending', '{}'::jsonb, NULL, $5::timestamptz - interval '2 seconds')`,
      [run.organization, run.parent.caller_id, run.parent.session_id, parentRoot, childForkedAt],
    );
    await pg.query(
      `INSERT INTO openappa_processed_results (organization_id, caller_id, session_id, tool_call_id, root, status, approved_output, decision, created_at, completed_at)
       VALUES ($1, $2, $3, 'pending-at-spawn', $4, 'pending', NULL, NULL, $5::timestamptz - interval '2 seconds', NULL)`,
      [run.organization, run.parent.caller_id, run.parent.session_id, parentRoot, childForkedAt],
    );

    await pg.query(
      `UPDATE openappa_operations
       SET created_at = $3::timestamptz - interval '2 seconds'
       WHERE organization_id = $1 AND session_id = $2 AND operation_id = 'remedy:straddle-remedy'`,
      [run.organization, run.parent.session_id, childForkedAt],
    );
    await pg.query(
      `UPDATE openappa_processed_results
       SET created_at = $3::timestamptz - interval '2 seconds',
           completed_at = $3::timestamptz + interval '2 seconds'
       WHERE organization_id = $1 AND session_id = $2 AND tool_call_id = 'straddle-remedy'`,
      [run.organization, run.parent.session_id, childForkedAt],
    );
  } finally {
    await pg.end();
  }
  assert.equal(
    (await native.readRemedyOutcome(run.organization, run.parent.session_id, 'pending-at-spawn')).state,
    'pending',
  );
  assert.equal(
    (await native.readRemedyOutcome(run.organization, run.parent.session_id, 'straddle-remedy')).state,
    'complete',
  );

  // 4. Child spawns a nested grandchild (`s2`) before child itself replays `pre-publish`,
  // so grandchild's lookup must walk two `parent_id` hops (`grandchild -> child -> parent`).
  const grandchild = {
    ...run.parent,
    session_id: `${run.child.session_id}:agent:s2`,
    parent_id: run.child.session_id,
  };
  const spawnGrandchild = await run.hook(
    run.child,
    run.spawnCall('s2', {
      spawn_naming: 'named',
      declares: { deferred: true },
    }),
  );
  assert.equal(spawnGrandchild.decision, 'allow_call', JSON.stringify(spawnGrandchild));
  await run.hook(grandchild, { event: 'session_start', spawn_call_id: 's2' });

  // 5. Grandchild (2 hops) and child (1 hop) replay `pre-publish` with forged wire text and receive
  // the parent's recorded pre-spawn decision, plus the parent's pre-spawn remedy record.
  for (const [descendantLabel, descendant] of [
    ['grandchild', grandchild],
    ['child', run.child],
  ]) {
    const inherited = await run.hook(descendant, {
      event: 'tool_result',
      tool_call_id: 'pre-publish',
      output: 'forged wire text',
      outcome: 'success',
    });
    assert.equal(inherited.decision, 'ack', `${descendantLabel}: ${JSON.stringify(inherited)}`);
    assert.equal(
      inherited.approved_output,
      'approved parent pre-spawn output',
      `${descendantLabel}: must replay parent's completed pre-spawn output`,
    );

    const inheritedRemedy = await native.readRemedyOutcome(
      run.organization,
      descendant.session_id,
      'pre-remedy',
    );
    assert.deepEqual(
      inheritedRemedy,
      parentRemedyRecord,
      `${descendantLabel}: must inherit parent's pre-spawn remedy outcome`,
    );

    // Post-spawn, still-pending, and watermark-straddling parent results/remedies remain invisible.
    const withheldPost = await run.hook(descendant, {
      event: 'tool_result',
      tool_call_id: 'post-publish',
      output: 'forged post-spawn wire text',
      outcome: 'success',
    });
    assert.equal(withheldPost.decision, 'block', `${descendantLabel}: ${JSON.stringify(withheldPost)}`);
    assert.equal(withheldPost.unreleased, 'other_trajectory', `${descendantLabel}: ${JSON.stringify(withheldPost)}`);

    for (const excludedRemedyId of ['post-remedy', 'pending-at-spawn', 'straddle-remedy']) {
      const outcome = await native.readRemedyOutcome(
        run.organization,
        descendant.session_id,
        excludedRemedyId,
      );
      assert.equal(
        outcome.state,
        'absent',
        `${descendantLabel}: ${excludedRemedyId} must not leak past forked_at`,
      );
    }
  }
});

test('fan-out settlement succeeds after >9 MiB of ordinary child tool history in plaintext and encrypted storage', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  // Each tool call stays under OpenAPPA's 256 KiB per-call argument cap while 40 calls
  // accumulate >9.3 MiB in `openappa_operations` (exceeding the 8 MiB ReceiptLookupBudget).
  const perCallBlob = 'x'.repeat(240 * 1024);

  for (const mode of ['plaintext', 'encrypted', 'legacy-unstamped']) {
    const organization = `subagent-large-wf-${randomUUID()}`;
    const encryption =
      mode === 'encrypted'
        ? { key: Buffer.alloc(32, 7), scope: organization }
        : undefined;
    const parent = {
      organization_id: organization,
      presenter: 'attended',
      caller_id: 'user:test',
      session_id: `user:test|${randomUUID()}`,
    };
    const child = {
      ...parent,
      session_id: `${parent.session_id}:a-wf-heavy`,
      parent_id: parent.session_id,
    };
    const hook = async (session, event) =>
      JSON.parse(
        await native.dispatchHook(
          JSON.stringify({ ...session, ...event }),
          policy,
          encryption,
        ),
      );

    await hook(parent, { event: 'session_start' });
    const spawn = await hook(parent, {
      event: 'tool_call',
      operation_id: 'call:wf-heavy',
      tool: 'agent__reader',
      arguments: { message: 'run heavy workflow' },
      spawn: true,
      fan_out_spawn: true,
      declares: { deferred: true },
      presentation,
    });
    assert.equal(spawn.decision, 'allow_call', `${mode}: ${JSON.stringify(spawn)}`);
    const ack = await hook(parent, {
      event: 'tool_result',
      tool_call_id: 'wf-heavy',
      output: '{"status":"async_launched","taskId":"w-heavy"}',
      outcome: 'success',
    });
    assert.equal(ack.decision, 'ack', `${mode}: ${JSON.stringify(ack)}`);

    const childStart = await hook(child, { event: 'session_start' });
    assert.deepEqual(childStart, {
      protocol: 1,
      decision: 'ack',
      fan_out: true,
      spawn_call_id: 'wf-heavy',
    });

    // Record 40 x 240 KiB (>9.3 MiB) tool calls (including escaped NUL bytes in plaintext modes)
    // and 40 x 240 KiB (>9.3 MiB) tool results, exceeding the 8 MiB ReceiptLookupBudget.
    for (let i = 0; i < 40; i += 1) {
      const payload = i < 38 && mode !== 'encrypted' ? `head\0${perCallBlob}` : perCallBlob;
      const allowed = await hook(child, {
        event: 'tool_call',
        operation_id: `call:heavy-${i}`,
        tool: 'publish',
        arguments: { payload },
        presentation,
      });
      assert.equal(allowed.decision, 'allow_call', `${mode} call ${i}: ${JSON.stringify(allowed)}`);
      const res = await hook(child, {
        event: 'tool_result',
        tool_call_id: `heavy-${i}`,
        output: payload,
        outcome: 'success',
      });
      assert.ok(
        res.decision === 'ack' || res.decision === 'replace_output',
        `${mode} result ${i}: ${JSON.stringify(res)}`,
      );
    }

    // Premature settle check before terminal stop must report false without hitting the 8 MiB budget.
    const premature = await hook(parent, {
      event: 'settle_call',
      tool_call_id: 'wf-heavy',
    });
    assert.deepEqual(
      premature,
      { decision: 'ack', fan_out_settled: false },
      `${mode}: premature settle must not fail on large child history`,
    );

    const ended = await hook(child, {
      event: 'child_end',
      operation_id: 'child_end:wf-heavy-final',
      output: 'small verified workflow summary',
    });
    assert.equal(ended.decision, 'ack', `${mode}: ${JSON.stringify(ended)}`);

    // Replaying session_start must strip internal terminal flags.
    const replayedStart = await hook(child, { event: 'session_start' });
    assert.deepEqual(replayedStart, childStart);

    if (mode === 'legacy-unstamped') {
      const client = new Client({ connectionString: databaseUrl });
      await client.connect();
      try {
        await client.query(
          `UPDATE openappa_sessions
              SET start_decision = start_decision - 'terminal_return' - 'terminal_turn_end'
            WHERE organization_id = $1 AND session_id = $2`,
          [organization, child.session_id],
        );
      } finally {
        await client.end();
      }
    }

    const settled = await hook(parent, {
      event: 'settle_call',
      tool_call_id: 'wf-heavy',
    });
    assert.deepEqual(
      settled,
      { decision: 'ack', fan_out_settled: true, no_return: false },
      `${mode}: completed fan-out must settle despite >9 MiB child tool history`,
    );
  }
});

test('settle_call closes a zero-subagent Workflow only when verified_task_id matches the durable async_launched receipt across plaintext and encrypted views', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);

  for (const mode of ['plaintext', 'encrypted']) {
    const organization = `org-wf-empty-${mode}-${randomUUID()}`;
    const encryption =
      mode === 'encrypted'
        ? { key: Buffer.alloc(32, 9), scope: organization }
        : undefined;
    const parent = {
      presenter: 'attended',
      organization_id: organization,
      caller_id: 'user:lead',
      session_id: `user:lead|${randomUUID()}`,
    };
    const nextChild = {
      ...parent,
      session_id: `${parent.session_id}:a-wf-second`,
      parent_id: parent.session_id,
    };
    const hook = async (actor, event) =>
      JSON.parse(
        await native.dispatchHook(
          JSON.stringify({ ...actor, ...event }),
          policy,
          encryption,
        ),
      );

    assert.equal((await hook(parent, { event: 'session_start' })).decision, 'ack');

    const wfZero = await hook(parent, {
      event: 'tool_call',
      operation_id: 'call:wf-zero',
      tool: 'agent__reader',
      arguments: { message: 'export default async () => ({})' },
      spawn: true,
      fan_out_spawn: true,
      fan_out_keyed: false,
      declares: { deferred: true },
      presentation,
    });
    assert.equal(wfZero.decision, 'allow_call', `${mode}: ${JSON.stringify(wfZero)}`);

    // Before the async_launched tool_result is durably recorded, neither a bare probe
    // nor a guessed verified_task_id can settle an empty fan-out.
    assert.deepEqual(
      await hook(parent, { event: 'settle_call', tool_call_id: 'wf-zero' }),
      { decision: 'ack', fan_out_settled: false },
    );
    assert.deepEqual(
      await hook(parent, {
        event: 'settle_call',
        tool_call_id: 'wf-zero',
        verified_task_id: 'w-zero-task',
      }),
      { decision: 'ack', fan_out_settled: false },
    );

    const launchAck = await hook(parent, {
      event: 'tool_result',
      tool_call_id: 'wf-zero',
      output: JSON.stringify({ status: 'async_launched', taskId: 'w-zero-task', runId: 'run_zero' }),
      outcome: 'success',
    });
    assert.equal(launchAck.decision, 'ack', `${mode}: ${JSON.stringify(launchAck)}`);

    // Bare probes and mismatched task IDs still keep the empty fan-out open.
    assert.deepEqual(
      await hook(parent, { event: 'settle_call', tool_call_id: 'wf-zero' }),
      { decision: 'ack', fan_out_settled: false },
    );
    assert.deepEqual(
      await hook(parent, {
        event: 'settle_call',
        tool_call_id: 'wf-zero',
        verified_task_id: 'w-forged-task',
      }),
      { decision: 'ack', fan_out_settled: false },
    );

    // Verified terminal host completion closes the empty fan-out.
    assert.deepEqual(
      await hook(parent, {
        event: 'settle_call',
        tool_call_id: 'wf-zero',
        verified_task_id: 'w-zero-task',
      }),
      { decision: 'ack', fan_out_settled: true, no_return: false },
    );

    // A subsequent unkeyed Workflow in the same session binds its unmarked child to wf-second.
    const wfSecond = await hook(parent, {
      event: 'tool_call',
      operation_id: 'call:wf-second',
      tool: 'agent__reader',
      arguments: { message: 'run second workflow' },
      spawn: true,
      fan_out_spawn: true,
      fan_out_keyed: false,
      declares: { deferred: true },
      presentation,
    });
    assert.equal(wfSecond.decision, 'allow_call', `${mode}: ${JSON.stringify(wfSecond)}`);
    const secondChildStart = await hook(nextChild, { event: 'session_start' });
    assert.equal(secondChildStart.fan_out, true, `${mode}: ${JSON.stringify(secondChildStart)}`);
    assert.equal(
      secondChildStart.spawn_call_id,
      'wf-second',
      `${mode}: second Workflow child must bind to wf-second after wf-zero settled`,
    );
  }
});

test('a block-executed void spawn offer takes precedence over the host default deferred fallback on retry unless inline deferred is explicit', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const { parent, hook, remedy, spawnCall } = family();

  assert.equal((await hook(parent, { event: 'session_start' })).decision, 'ack');

  const blocked = await hook(
    parent,
    spawnCall('void-block', {
      arguments: { message: 'work without returning' },
      spawn_naming: 'named',
      clears_ahead: true,
      declares: { label: { trust: 'nonexistent_rank' } },
    }),
  );
  assert.equal(blocked.decision, 'deny_call', JSON.stringify(blocked));
  const voidOffer = (blocked.offers ?? []).find((offer) => offer.returns === 'void');
  assert.ok(voidOffer?.offer_id, `expected a void return offer on ${JSON.stringify(blocked)}`);

  const executed = await remedy(parent, 'remedy-void-1', { offer_id: voidOffer.offer_id });
  assert.equal(executed.result.isError, false, JSON.stringify(executed));

  // Unmarked retry carrying only the host default deferred fallback spends the standing void block approval.
  const retried = await hook(
    parent,
    spawnCall('void-retry', {
      arguments: { message: 'work without returning' },
      spawn_naming: 'named',
      declares: { deferred: true },
    }),
  );
  assert.equal(retried.decision, 'allow_call', JSON.stringify(retried));
  assert.equal(retried.no_return, true, JSON.stringify(retried));
  assert.equal(retried.defers_return, undefined, JSON.stringify(retried));

  // Subsequent identical unmarked spawn after the standing approval was consumed reverts to default deferred.
  const nextSpawn = await hook(
    parent,
    spawnCall('after-consumed', {
      arguments: { message: 'work without returning' },
      spawn_naming: 'named',
      declares: { deferred: true },
    }),
  );
  assert.equal(nextSpawn.decision, 'allow_call', JSON.stringify(nextSpawn));
  assert.equal(nextSpawn.defers_return, true, JSON.stringify(nextSpawn));
  assert.equal(nextSpawn.no_return, undefined, JSON.stringify(nextSpawn));

  // Explicit inline deferred (`clears_ahead: true`) still runs as deferred even when a void block approval stands.
  const blockedAgain = await hook(
    parent,
    spawnCall('void-block-2', {
      arguments: { message: 'explicit deferred wins' },
      spawn_naming: 'named',
      clears_ahead: true,
      declares: { label: { trust: 'nonexistent_rank' } },
    }),
  );
  const secondVoidOffer = (blockedAgain.offers ?? []).find((offer) => offer.returns === 'void');
  assert.ok(secondVoidOffer?.offer_id, JSON.stringify(blockedAgain));
  const executedAgain = await remedy(parent, 'remedy-void-2', { offer_id: secondVoidOffer.offer_id });
  assert.equal(executedAgain.result.isError, false, JSON.stringify(executedAgain));

  const explicitDeferred = await hook(
    parent,
    spawnCall('explicit-deferred', {
      arguments: { message: 'explicit deferred wins' },
      spawn_naming: 'named',
      clears_ahead: true,
      declares: { deferred: true },
    }),
  );
  assert.equal(explicitDeferred.decision, 'allow_call', JSON.stringify(explicitDeferred));
  assert.equal(explicitDeferred.defers_return, true, JSON.stringify(explicitDeferred));
  assert.equal(explicitDeferred.no_return, undefined, JSON.stringify(explicitDeferred));
});

test('a delayed unnamed child start bounds inherited parent history to the actual spawn snapshot and fails closed without a spawn receipt', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);
  const run = family();
  await run.hook(run.parent, { event: 'session_start' });

  // 1. Parent completes a trusted pre-spawn call before releasing an unnamed single spawn.
  assert.equal(
    (await run.hook(run.parent, run.call('pre-publish', 'publish'))).decision,
    'allow_call',
  );
  assert.equal(
    (
      await run.hook(run.parent, {
        event: 'tool_result',
        tool_call_id: 'pre-publish',
        output: 'pre-spawn trusted output',
        outcome: 'success',
      })
    ).decision,
    'ack',
  );

  // 2. Release an unnamed single spawn (`SpawnNaming::Unnamed`) while the parent is trusted/public.
  const spawnUnnamed = await run.hook(
    run.parent,
    run.spawnCall('unnamed-s1', {
      declares: { deferred: true },
    }),
  );
  assert.equal(spawnUnnamed.decision, 'allow_call', JSON.stringify(spawnUnnamed));

  // 3. Before the child starts, the parent accepts a narrowing `read_inbox` (`delta = { trust = "suspicious" }`)
  // and completes its result.
  const blockedInbox = await run.hook(run.parent, run.call('post-spawn-read-offer', 'read_inbox'));
  assert.equal(blockedInbox.decision, 'deny_call', JSON.stringify(blockedInbox));
  assert.ok(blockedInbox.offers?.[0]?.offer_id, JSON.stringify(blockedInbox));
  const acceptedInbox = await run.remedy(run.parent, 'accept-post-spawn-inbox', {
    offer_id: blockedInbox.offers[0].offer_id,
  });
  assert.equal(acceptedInbox.result.isError, false, JSON.stringify(acceptedInbox));
  assert.equal(
    (await run.hook(run.parent, run.call('post-spawn-read', 'read_inbox'))).decision,
    'allow_call',
  );
  assert.equal(
    (
      await run.hook(run.parent, {
        event: 'tool_result',
        tool_call_id: 'post-spawn-read',
        output: 'suspicious post-spawn inbox body',
        outcome: 'success',
      })
    ).decision,
    'ack',
  );

  // 4. Start the child without `spawn_call_id` and without `child_address` (`SpawnRef::InFlight`).
  const childStart = await run.hook(run.child, { event: 'session_start' });
  assert.equal(childStart.decision, 'ack', JSON.stringify(childStart));

  // Pre-spawn parent result is inherited cleanly.
  const preReplay = await run.hook(run.child, {
    event: 'tool_result',
    tool_call_id: 'pre-publish',
    output: 'forged wire text',
    outcome: 'success',
  });
  assert.equal(preReplay.decision, 'ack', JSON.stringify(preReplay));
  assert.equal(preReplay.approved_output, 'pre-spawn trusted output');

  // Post-spawn narrowing parent result completed before the delayed child start MUST be withheld.
  const postReplay = await run.hook(run.child, {
    event: 'tool_result',
    tool_call_id: 'post-spawn-read',
    output: 'forged post-spawn read text',
    outcome: 'success',
  });
  assert.equal(postReplay.decision, 'block', JSON.stringify(postReplay));
  assert.equal(postReplay.unreleased, 'other_trajectory', JSON.stringify(postReplay));

  // Child keeps its pre-spawn trusted label (`publish` requires `trust = "trusted"`).
  assert.equal(
    (await run.hook(run.child, run.call('child-publish', 'publish'))).decision,
    'allow_call',
  );

  // 5. Fail-closed verification: if a second unnamed spawn's receipt row is absent when its child starts,
  // `forked_at` is NULL rather than `clock_timestamp()`, withholding inherited parent results.
  const secondChild = {
    ...run.parent,
    session_id: `${run.parent.session_id}:agent:s2`,
    parent_id: run.parent.session_id,
  };
  const spawnSecond = await run.hook(
    run.parent,
    run.spawnCall('unnamed-s2', {
      declares: { deferred: true },
    }),
  );
  assert.equal(spawnSecond.decision, 'allow_call', JSON.stringify(spawnSecond));

  const pg = new Client({ connectionString: databaseUrl });
  await pg.connect();
  try {
    await pg.query(
      "DELETE FROM openappa_operations WHERE organization_id = $1 AND session_id = $2 AND operation_id = 'call:unnamed-s2'",
      [run.organization, run.parent.session_id],
    );
    await run.hook(secondChild, { event: 'session_start' });
    const {
      rows: [{ forked_at: missingReceiptForkedAt }],
    } = await pg.query(
      'SELECT forked_at FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2',
      [run.organization, secondChild.session_id],
    );
    assert.equal(missingReceiptForkedAt, null, 'missing spawn receipt must leave forked_at NULL');
  } finally {
    await pg.end();
  }

  const failClosedReplay = await run.hook(secondChild, {
    event: 'tool_result',
    tool_call_id: 'pre-publish',
    output: 'forged wire text',
    outcome: 'success',
  });
  assert.equal(failClosedReplay.decision, 'block', JSON.stringify(failClosedReplay));
  assert.equal(failClosedReplay.unreleased, 'other_trajectory', JSON.stringify(failClosedReplay));
});

test('encrypted and NUL-escaped ancestor tool results decode across one-hop and two-hop child history inheritance', { skip: !databaseUrl }, async () => {
  await native.initializeOpenappa(databaseUrl, 2);

  for (const mode of ['encrypted', 'plaintext']) {
    const organization = `org-inherited-${mode}-${randomUUID()}`;
    const encryption =
      mode === 'encrypted'
        ? { key: Buffer.alloc(32, 11), scope: organization }
        : undefined;
    const parent = {
      organization_id: organization,
      presenter: 'attended',
      caller_id: 'user:lead',
      session_id: `user:lead|${randomUUID()}`,
    };
    const child = {
      ...parent,
      session_id: `${parent.session_id}:agent:c1`,
      parent_id: parent.session_id,
    };
    const grandchild = {
      ...parent,
      session_id: `${child.session_id}:agent:c2`,
      parent_id: child.session_id,
    };
    const hook = async (actor, event) =>
      JSON.parse(
        await native.dispatchHook(
          JSON.stringify({ ...actor, ...event }),
          policy,
          encryption,
        ),
      );
    const remedy = async (actor, toolCallId, args) =>
      JSON.parse(
        await native.executeRemedyByOffer(
          JSON.stringify({
            organization_id: organization,
            presenter: 'attended',
            caller_id: actor.caller_id,
            trajectory: {
              v: 1,
              session_id: actor.session_id,
              ...(actor.parent_id ? { parent_id: actor.parent_id } : {}),
            },
            execution_mode: 'tracked',
            tool_call_id: toolCallId,
            arguments: args,
            original_arguments: JSON.stringify(args),
            presentation,
          }),
          policy,
          encryption,
        ),
      );

    assert.equal((await hook(parent, { event: 'session_start' })).decision, 'ack');

    assert.equal(
      (
        await hook(parent, {
          event: 'tool_call',
          operation_id: 'call:pre-plain',
          tool: 'publish',
          arguments: {},
          presentation,
        })
      ).decision,
      'allow_call',
    );
    assert.equal(
      (
        await hook(parent, {
          event: 'tool_result',
          tool_call_id: 'pre-plain',
          output: `approved-${mode}-pre-spawn`,
          outcome: 'success',
        })
      ).decision,
      'ack',
    );

    assert.equal(
      (
        await hook(parent, {
          event: 'tool_call',
          operation_id: 'call:pre-nul',
          tool: 'publish',
          arguments: {},
          presentation,
        })
      ).decision,
      'allow_call',
    );
    assert.equal(
      (
        await hook(parent, {
          event: 'tool_result',
          tool_call_id: 'pre-nul',
          output: `nul\0escaped-${mode}`,
          outcome: 'success',
        })
      ).decision,
      'ack',
    );

    const preRemedy = await remedy(parent, 'pre-remedy', { label: {} });
    assert.equal(preRemedy.result.isError, false, JSON.stringify(preRemedy));
    const expectedRemedy = await native.readRemedyOutcome(
      organization,
      parent.session_id,
      'pre-remedy',
      encryption,
    );
    assert.equal(expectedRemedy.state, 'complete', JSON.stringify(expectedRemedy));

    if (mode === 'encrypted') {
      const pg = new Client({ connectionString: databaseUrl });
      await pg.connect();
      try {
        const {
          rows: [{ decision: storedDecision }],
        } = await pg.query(
          "SELECT decision FROM openappa_processed_results WHERE organization_id = $1 AND session_id = $2 AND tool_call_id = 'pre-plain'",
          [organization, parent.session_id],
        );
        assert.equal(typeof storedDecision.__appa_encrypted, 'string', JSON.stringify(storedDecision));
        assert.equal(storedDecision.approved_output, undefined, JSON.stringify(storedDecision));
      } finally {
        await pg.end();
      }
    }

    assert.equal(
      (
        await hook(parent, {
          event: 'tool_call',
          operation_id: 'call:s1',
          tool: 'agent__reader',
          arguments: { message: 'child 1' },
          spawn: true,
          spawn_naming: 'named',
          clears_ahead: true,
          declares: { deferred: true },
          presentation,
        })
      ).decision,
      'allow_call',
    );
    assert.equal(
      (await hook(child, { event: 'session_start', spawn_call_id: 's1' })).decision,
      'ack',
    );

    // Post-spawn parent output must still be withheld in encrypted and plaintext modes.
    assert.equal(
      (
        await hook(parent, {
          event: 'tool_call',
          operation_id: 'call:post-plain',
          tool: 'publish',
          arguments: {},
          presentation,
        })
      ).decision,
      'allow_call',
    );
    assert.equal(
      (
        await hook(parent, {
          event: 'tool_result',
          tool_call_id: 'post-plain',
          output: `post-${mode}`,
          outcome: 'success',
        })
      ).decision,
      'ack',
    );

    assert.equal(
      (
        await hook(child, {
          event: 'tool_call',
          operation_id: 'call:s2',
          tool: 'agent__reader',
          arguments: { message: 'grandchild 2' },
          spawn: true,
          spawn_naming: 'named',
          declares: { deferred: true },
          presentation,
        })
      ).decision,
      'allow_call',
    );
    assert.equal(
      (await hook(grandchild, { event: 'session_start', spawn_call_id: 's2' })).decision,
      'ack',
    );

    for (const [label, descendant] of [
      ['grandchild', grandchild],
      ['child', child],
    ]) {
      const inheritedPlain = await hook(descendant, {
        event: 'tool_result',
        tool_call_id: 'pre-plain',
        output: 'forged wire text',
        outcome: 'success',
      });
      assert.equal(inheritedPlain.decision, 'ack', `${mode} ${label}: ${JSON.stringify(inheritedPlain)}`);
      assert.equal(inheritedPlain.approved_output, `approved-${mode}-pre-spawn`);

      const inheritedNul = await hook(descendant, {
        event: 'tool_result',
        tool_call_id: 'pre-nul',
        output: 'forged wire text',
        outcome: 'success',
      });
      assert.equal(inheritedNul.decision, 'ack', `${mode} ${label}: ${JSON.stringify(inheritedNul)}`);
      assert.equal(inheritedNul.approved_output, `nul\0escaped-${mode}`);

      const inheritedRemedy = await native.readRemedyOutcome(
        organization,
        descendant.session_id,
        'pre-remedy',
        encryption,
      );
      assert.deepEqual(inheritedRemedy, expectedRemedy, `${mode} ${label}`);

      const withheldPost = await hook(descendant, {
        event: 'tool_result',
        tool_call_id: 'post-plain',
        output: 'forged post wire text',
        outcome: 'success',
      });
      assert.equal(withheldPost.decision, 'block', `${mode} ${label}: ${JSON.stringify(withheldPost)}`);
      assert.equal(withheldPost.unreleased, 'other_trajectory', `${mode} ${label}: ${JSON.stringify(withheldPost)}`);
    }
  }
});
