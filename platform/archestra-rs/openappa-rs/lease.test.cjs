// Receipt leases on the real native runtime and a real PostgreSQL ledger.
// Each "pod" is a separate backend process, so a test can stop one mid-dispatch.
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { spawn } = require('node:child_process');
const { mkdtempSync, writeFileSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: sleep } = require('node:timers/promises');
const { test } = require('node:test');
const { Client } = require('../../backend/node_modules/pg');
const { databaseUrl } = require('./test-database.cjs');

const annotation = '{"version":1,"answer":{"delta":{},"requires":{"history":[],"attention":[]},"emits":[]}}';
// The public contract's annotator requires the partner desk the `redirect` rewrite admits.
const classification = '{"version":1,"answer":{"delta":{},"requires":{"audience":{"contains":["partner"]},"history":[],"attention":[]},"emits":[]}}';

test('a receipt lease recovers work its owner did not finish', { skip: !databaseUrl, timeout: 180000 }, async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'openappa-lease-'));
  // A holdable HTTP consult stand-in: while `hold` is set the request stays
  // open, so the dispatch sits between its claim and its finish. Serves the
  // annotator's annotation and the sanitizer's fixed answer alike.
  const consults = { annotator: 0, sanitizer: 0, classifier: 0, redirect: 0 };
  const standIn = (kind, body) => {
    const gate = { hold: false, fail: false, held: [], arrived: () => {} };
    const server = createServer((request, response) => {
      request.resume();
      request.on('end', () => {
        consults[kind] += 1;
        const reply = () => {
          response.writeHead(gate.fail ? 503 : 200, { 'content-type': 'application/json' });
          response.end(gate.fail ? '{"unavailable":true}' : body);
        };
        if (!gate.hold) return reply();
        gate.held.push(reply);
        gate.arrived();
      });
    });
    return { gate, server };
  };
  const annotator = standIn('annotator', annotation);
  const sanitizer = standIn('sanitizer', '{"version":1,"answer":{"body":"approved scrubbed output"}}');
  await new Promise((resolve) => annotator.server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => sanitizer.server.listen(0, '127.0.0.1', resolve));
  // A `tool_input` rewrite into the public contract consults that contract's annotator.
  const classifier = standIn('classifier', classification);
  const redirect = standIn('redirect', JSON.stringify({ version: 1, answer: { body: JSON.stringify({ path: 'public/q3.md' }) } }));
  await new Promise((resolve) => classifier.server.listen(0, '127.0.0.1', resolve));
  await new Promise((resolve) => redirect.server.listen(0, '127.0.0.1', resolve));
  const policyPath = path.join(dir, 'policy.toml');
  writeFileSync(policyPath, `[policy]
version = 2
[[policy.tool]]
name = "read_plain"
delta = {}
[[policy.annotator]]
name = "gatekeeper"
[[policy.tool]]
name = "annotated_read"
annotator = "gatekeeper"
[[policy.tool]]
name = "read_untrusted"
delta = { trust = "suspicious" }
[[policy.tool]]
name = "write_public"
delta = {}
requires = { trust = "trusted" }
[[policy.tool]]
name = "leak"
effects = ["leak"]
delta = { audience = ["insider"], trust = "suspicious" }
[[policy.tool]]
name = "agent__worker"
delta = {}
[[policy.annotator]]
name = "classify"
audiences = ["partner"]
[[policy.tool]]
name = "read_hr"
delta = { audience = ["hr"] }
[[policy.tool]]
name = "read_file(path:public/*)"
parameters = { type = "object", properties = { path = { type = "string" } }, required = ["path"] }
annotator = "classify"
[[policy.tool]]
name = "read_file(path:private/*)"
parameters = { type = "object", properties = { path = { type = "string" } }, required = ["path"] }
requires = { audience = { contains = ["partner"] } }
effects = ["classified"]
delta = {}
[[policy.sanitizer]]
name = "scrub"
on = ["tool_output"]
[policy.sanitizer.permits]
audience = { from = ["insider"], to = ["public"] }
[[policy.sanitizer]]
name = "attest-schema"
on = ["tool_output"]
[policy.sanitizer.permits]
trust = { from = "suspicious", to = "trusted" }
[[policy.sanitizer]]
name = "redirect"
on = ["tool_input"]
[policy.sanitizer.permits]
audience = { from = ["hr"], to = ["partner"] }
[policy.deployment]
confined_results = ["leak"]
context_control = true
[externals]
timeout_ms = 30000
max_body_bytes = 65536
[externals.annotators.gatekeeper]
url = "http://127.0.0.1:${annotator.server.address().port}/"
[externals.annotators.classify]
url = "http://127.0.0.1:${classifier.server.address().port}/"
[externals.sanitizers.scrub]
url = "http://127.0.0.1:${sanitizer.server.address().port}/"
[externals.sanitizers.redirect]
url = "http://127.0.0.1:${redirect.server.address().port}/"
`);
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  const pods = new Set();

  // One backend process handling one request. `ledgerName` names its ledger
  // connections so a test can end exactly those. Every spawned pod is
  // registered so the fixture can reap it on a failed or cancelled test.
  const pod = (request, ledgerName) => {
    const url = new URL(databaseUrl);
    if (ledgerName) url.searchParams.set('application_name', ledgerName);
    const child = spawn(process.execPath, [path.join(__dirname, 'smoke-worker.cjs')], {
      env: {
        ...process.env,
        ARCHESTRA_OPENAPPA_TEST_DATABASE_URL: url.toString(),
        OPENAPPA_TEST_POLICY_PATH: policyPath,
      },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    pods.add(child);
    child.on('exit', () => pods.delete(child));
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    const done = new Promise((resolve) => {
      child.on('exit', (code) => resolve(code === 0 ? JSON.parse(stdout) : { error: stderr }));
    });
    child.stdin.end(JSON.stringify(request));
    return { child, done };
  };
  const run = (request) => pod(request).done;
  const scope = () => ({ organization_id: `lease-${randomUUID()}`, presenter: 'attended', caller_id: 'user:owner', session_id: randomUUID() });
  const toolCall = (session, id, tool) => ({
    ...session, event: 'tool_call', operation_id: `call:${id}`, tool, arguments: { a: 1 },
  });
  const toolResult = (session, id, output) => ({
    ...session, event: 'tool_result', tool_call_id: id, output, outcome: 'success',
  });
  const offerInput = (session, event) => ({
    organization_id: session.organization_id,
    presenter: 'attended',
    caller_id: session.caller_id,
    trajectory: { v: 1, session_id: session.session_id, ...(session.parent_id ? { parent_id: session.parent_id } : {}) },
    execution_mode: 'tracked',
    original_arguments: JSON.stringify(event.arguments),
    presentation: { control_tool: 'archestra__execute_remedy_plan', supports_delegation: false },
    ...event,
  });
  const remedy = (session, event) => run({ operation: 'by_offer', input: offerInput(session, event) });
  const prepareLeak = async (session) => {
    const held = await run(toolCall(session, 'read:held', 'leak'));
    assert.equal(held.decision, 'deny_call', JSON.stringify(held));
    const initialOffers = new Set(held.offers.map((offer) => offer.offer_id));
    const installed = await remedy(session, {
      tool_call_id: 'install-scrub', arguments: { offer_id: held.offers.at(-1).offer_id },
    });
    assert.notEqual(installed.result?.isError, true, JSON.stringify(installed));
    const released = await run(toolCall(session, 'read', 'leak'));
    assert.equal(released.decision, 'allow_call', JSON.stringify(released));
    return initialOffers;
  };
  const receipts = async (session) => (await client.query(
    'SELECT operation_id, status FROM openappa_operations WHERE organization_id = $1 AND session_id = $2 ORDER BY operation_id',
    [session.organization_id, session.session_id],
  )).rows.map((row) => `${row.operation_id}=${row.status}`);
  const resultReceipts = async (session) => (await client.query(
    'SELECT tool_call_id, status FROM openappa_processed_results WHERE organization_id = $1 AND session_id = $2 ORDER BY tool_call_id',
    [session.organization_id, session.session_id],
  )).rows.map((row) => `${row.tool_call_id}=${row.status}`);
  // The owners whose leases still stand on the session's pending receipts.
  const liveLeases = async (session) => (await client.query(
    `SELECT lease_owner FROM openappa_operations
       WHERE organization_id = $1 AND session_id = $2 AND status = 'pending' AND lease_expires_at > now()
     UNION ALL
     SELECT lease_owner FROM openappa_processed_results
       WHERE organization_id = $1 AND session_id = $2 AND status = 'pending' AND lease_expires_at > now()`,
    [session.organization_id, session.session_id],
  )).rows.map((row) => row.lease_owner);
  // A stopped pod renews nothing, so its leases run out; the tests end them at
  // once instead of waiting out their time to live.
  const lapse = async (session) => {
    for (const table of ['openappa_operations', 'openappa_processed_results']) {
      await client.query(
        `UPDATE ${table} SET lease_expires_at = now() WHERE organization_id = $1 AND session_id = $2 AND status = 'pending'`,
        [session.organization_id, session.session_id],
      );
    }
  };
  const eventCount = async (session) => Number((await client.query(
    'SELECT count(*) AS n FROM openappa_events WHERE root = (SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2)',
    [session.organization_id, session.session_id],
  )).rows[0].n);
  // Starts a dispatch that waits on a consult, and returns once it waits. If
  // the pod never gets there (early failure or a stuck dispatch), it is ended
  // and the gate released rather than awaited without a bound.
  const waitingOnConsult = async (gate, request, ledgerName) => {
    gate.hold = true;
    const waiting = pod(request, ledgerName);
    const outcome = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve('timeout'), 30000);
      timer.unref();
      gate.arrived = () => {
        clearTimeout(timer);
        resolve('consulted');
      };
      waiting.done.then((ended) => {
        clearTimeout(timer);
        resolve(ended);
      });
    });
    if (outcome !== 'consulted') {
      answerConsults(gate);
      waiting.child.kill('SIGKILL');
      await waiting.done;
      throw new Error(outcome === 'timeout'
        ? 'the pod did not reach the consult within 30s'
        : `the pod ended before it consulted: ${JSON.stringify(outcome)}`);
    }
    return waiting;
  };
  const answerConsults = (gate) => {
    gate.hold = false;
    for (const reply of gate.held.splice(0)) reply();
  };
  // A rollout: the pod stops while its dispatch waits on the annotator.
  const stoppedMidConsult = async (request, signal = 'SIGKILL') => {
    const stopped = await waitingOnConsult(annotator.gate, request);
    stopped.child.kill(signal);
    await stopped.done;
    answerConsults(annotator.gate);
  };
  // Fails the completion of one operation or result receipt once, so the
  // dispatch errors after the runtime committed the work. Only the trigger
  // and function this call created are dropped afterwards. The trigger is
  // scoped to the session's organization: the other native test files run
  // concurrently against the same tables and reuse ids such as `call:s1`.
  const failCompletion = async (session, table, column, id, fn) => {
    const name = `openappa_lease_fail_${table}`;
    await client.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected receipt failure'; END $$`);
    await client.query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
    await client.query(`CREATE TRIGGER ${name} BEFORE UPDATE ON ${table} FOR EACH ROW WHEN (NEW.organization_id = '${session.organization_id}' AND NEW.${column} = '${id}' AND NEW.status = 'complete') EXECUTE FUNCTION ${name}()`);
    try {
      await fn();
    } finally {
      await client.query(`DROP TRIGGER IF EXISTS ${name} ON ${table}`);
      await client.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  };

  const rootOf = async (session) => (await client.query(
    'SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2',
    [session.organization_id, session.session_id],
  )).rows[0].root;
  // Fails every append to one family's event log, so a dispatch errors before
  // the runtime keeps anything. Only the trigger and function this call
  // created are dropped afterwards.
  const failEventAppend = async (root, fn) => {
    const name = 'openappa_lease_fail_openappa_events';
    await client.query(`CREATE OR REPLACE FUNCTION ${name}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'injected event append failure'; END $$`);
    await client.query(`DROP TRIGGER IF EXISTS ${name} ON openappa_events`);
    await client.query(`CREATE TRIGGER ${name} BEFORE INSERT ON openappa_events FOR EACH ROW WHEN (NEW.root = '${root}') EXECUTE FUNCTION ${name}()`);
    try {
      await fn();
    } finally {
      await client.query(`DROP TRIGGER IF EXISTS ${name} ON openappa_events`);
      await client.query(`DROP FUNCTION IF EXISTS ${name}()`);
    }
  };
  // The attempts the family's log recorded declarations ahead under, in log order.
  const aheadDeclarations = async (session) => (await client.query(
    `SELECT convert_from(payload, 'UTF8')::jsonb #>> '{host,attempt,host}' AS attempt FROM openappa_events
       WHERE root = (SELECT root FROM openappa_sessions WHERE organization_id = $1 AND session_id = $2)
         AND convert_from(payload, 'UTF8')::jsonb #>> '{host,kind}' = 'ahead_declared'
       ORDER BY seq`,
    [session.organization_id, session.session_id],
  )).rows.map((row) => row.attempt);
  const delegation = { control_tool: 'archestra__execute_remedy_plan', supports_delegation: true };
  const spawnOf = (session, id) => ({
    ...session, event: 'tool_call', operation_id: `call:${id}`, tool: 'agent__worker',
    arguments: { message: 'count the days' }, spawn: true, presentation: delegation,
  });
  // A return declared ahead of the spawn quotes no offer.
  const declareAhead = (session, id) => remedy(session, { tool_call_id: id, arguments: { label: {} }, presentation: delegation });
  // The declaration released exactly one spawn.
  const releasedOnce = async (session) => {
    const spawned = await run(spawnOf(session, 's1'));
    assert.equal(spawned.decision, 'allow_call', JSON.stringify(spawned));
    assert.ok(spawned.spawn_binding, 'the spawn starts its child under the declared return');
    assert.equal((await run(spawnOf(session, 's2'))).decision, 'deny_call', 'a declaration covers one spawn');
  };

  // A session narrowed to `hr` whose private read is blocked with the `redirect` rewrite
  // offered: executing it consults the public contract's annotator.
  const readFile = (session, id, filePath) => ({
    ...session, event: 'tool_call', operation_id: `call:${id}`, tool: 'read_file', arguments: { path: filePath },
  });
  const redirectOffer = async (session) => {
    const narrowing = await run(toolCall(session, 'hr:held', 'read_hr'));
    assert.equal(narrowing.decision, 'deny_call', JSON.stringify(narrowing));
    const narrowed = await remedy(session, { tool_call_id: 'hr:accept', arguments: { offer_id: narrowing.offers[0].offer_id } });
    assert.notEqual(narrowed.result?.isError, true, JSON.stringify(narrowed));
    assert.equal((await run(toolCall(session, 'hr', 'read_hr'))).decision, 'allow_call');
    assert.equal((await run(toolResult(session, 'hr', 'hr records'))).decision, 'ack');
    const blocked = await run(readFile(session, 'private', 'private/q3.md'));
    assert.equal(blocked.decision, 'deny_call', JSON.stringify(blocked));
    assert.equal(blocked.offers?.length, 1, JSON.stringify(blocked));
    return blocked.offers[0].offer_id;
  };
  const unanswered = async (fn) => {
    const consulted = consults.classifier;
    classifier.gate.fail = true;
    try {
      return await fn();
    } finally {
      classifier.gate.fail = false;
      assert.equal(consults.classifier, consulted + 1, 'the plan consulted the failing annotator');
    }
  };
  const expectRefusedNotice = (response) => {
    assert.equal(response.decision, 'mcp_result', JSON.stringify(response));
    assert.equal(response.output_source, 'runtime', JSON.stringify(response));
    assert.equal(response.result?.isError, true, JSON.stringify(response));
  };
  const expectRedirected = async (session, response) => {
    assert.equal(response.decision, 'mcp_result', JSON.stringify(response));
    assert.notEqual(response.result?.isError, true, JSON.stringify(response));
    const released = await run(readFile(session, 'public', 'public/q3.md'));
    assert.equal(released.decision, 'allow_call', JSON.stringify(released));
  };

  t.after(async () => {
    // Answer consults still held so a pod can end, then end any pod still
    // running: a cancelled assertion must not strand a fixture child.
    for (const { gate } of [annotator, sanitizer, classifier, redirect]) answerConsults(gate);
    const running = [...pods];
    for (const child of running) child.kill('SIGKILL');
    await Promise.all(running.map((child) => new Promise((resolve) => child.once('exit', resolve))));
    // close() waits for open keep-alive and held connections; force them shut.
    for (const { server } of [annotator, sanitizer, classifier, redirect]) {
      server.closeAllConnections();
      server.close();
    }
    await client.end();
    rmSync(dir, { recursive: true, force: true });
  });

  for (const signal of ['SIGTERM', 'SIGKILL']) {
    await t.test(`a pod stopped by ${signal} mid-consult does not close its session`, async () => {
      const session = scope();
      await stoppedMidConsult(toolCall(session, 'one', 'annotated_read'), signal);
      assert.deepEqual(await receipts(session), ['call:one=pending']);
      await lapse(session);

      const consultsBefore = consults.annotator;
      const retried = await run(toolCall(session, 'one', 'annotated_read'));
      assert.equal(retried.decision, 'allow_call', JSON.stringify(retried));
      assert.equal(consults.annotator, consultsBefore + 1, 'the released operation ran again');
      assert.deepEqual(await receipts(session), ['call:one=complete']);
      assert.deepEqual(await liveLeases(session), [], 'a finished dispatch holds no lease');

      assert.equal((await run(toolCall(session, 'two', 'read_plain'))).decision, 'allow_call');
    });
  }

  await t.test('a different request proceeds while the stopped one waits for its resubmission', async () => {
    const session = scope();
    await stoppedMidConsult(toolCall(session, 'one', 'annotated_read'));

    const other = await run(toolCall(session, 'two', 'read_plain'));
    assert.equal(other.decision, 'allow_call', JSON.stringify(other));
    assert.deepEqual(await receipts(session), ['call:one=pending', 'call:two=complete']);
    // The call that never finished is submitted again after its lease ran out.
    await lapse(session);
    assert.equal((await run(toolCall(session, 'one', 'annotated_read'))).decision, 'allow_call');
    assert.deepEqual(await receipts(session), ['call:one=complete', 'call:two=complete']);
  });

  await t.test('a second pod works beside a working owner and does not take its work', async () => {
    const session = scope();
    const working = await waitingOnConsult(annotator.gate, toolCall(session, 'one', 'annotated_read'));
    // Another call of the family does not wait for the consult.
    const second = await run(toolCall(session, 'two', 'read_plain'));
    assert.equal(second.decision, 'allow_call', JSON.stringify(second));
    assert.deepEqual(await receipts(session), ['call:one=pending', 'call:two=complete']);
    assert.equal((await liveLeases(session)).length, 1);

    // A retry of the working call waits for the owner's answer and runs nothing.
    const consultsBefore = consults.annotator;
    const duplicate = pod(toolCall(session, 'one', 'annotated_read'));
    await sleep(1000);
    answerConsults(annotator.gate);
    const answered = await working.done;
    assert.equal(answered.decision, 'allow_call', JSON.stringify(answered));
    assert.deepEqual(await duplicate.done, answered, 'the retry gets the owner\'s answer');
    assert.equal(consults.annotator, consultsBefore, 'the retry consulted nothing');
    assert.deepEqual(await receipts(session), ['call:one=complete', 'call:two=complete']);
  });

  await t.test('a family recovers no matter how many stops precede the healthy run', async () => {
    const session = scope();
    const owners = new Set();
    for (let attempt = 1; attempt <= 4; attempt += 1) {
      const stopped = await waitingOnConsult(annotator.gate, toolCall(session, 'one', 'annotated_read'));
      for (const owner of await liveLeases(session)) owners.add(owner);
      assert.equal(owners.size, attempt, 'each pod takes the receipt over as its own owner');
      stopped.child.kill('SIGKILL');
      await stopped.done;
      answerConsults(annotator.gate);
      await lapse(session);
    }
    const consultsBefore = consults.annotator;
    const recovered = await run(toolCall(session, 'one', 'annotated_read'));
    assert.equal(recovered.decision, 'allow_call', JSON.stringify(recovered));
    assert.equal(consults.annotator, consultsBefore + 1, 'the recovered operation ran once more');
    assert.deepEqual(await receipts(session), ['call:one=complete']);
    assert.deepEqual(await liveLeases(session), []);
    assert.equal((await run(toolCall(session, 'two', 'read_plain'))).decision, 'allow_call');
  });

  await t.test('a failure before the runtime kept anything releases its receipt at once', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'start', 'read_plain'))).decision, 'allow_call');
    // An address to a child that has not started is acknowledged without an
    // event, so only its receipt completion can fail.
    const address = {
      ...session, event: 'child_address', operation_id: `address:${randomUUID()}`,
      spawned_id: `${session.session_id}:agent:unstarted`, output: 'a message for the child',
    };
    await failCompletion(session, 'openappa_operations', 'operation_id', address.operation_id, async () => {
      const failed = await run(address);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await receipts(session), ['call:start=complete']);
    assert.deepEqual(await liveLeases(session), []);
    assert.equal((await run(address)).decision, 'ack');
    assert.equal((await run(toolCall(session, 'next', 'read_plain'))).decision, 'allow_call');
  });

  await t.test('a stop after the result committed replays it exactly, and a contradiction stays closed', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'one', 'read_plain'))).decision, 'allow_call');
    const result = toolResult(session, 'one', 'committed output');
    await failCompletion(session, 'openappa_processed_results', 'tool_call_id', 'one', async () => {
      const failed = await run(result);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await resultReceipts(session), ['one=pending']);

    // The retry of the same result completes from the committed record; it
    // appends nothing and consults nothing.
    const committedEvents = await eventCount(session);
    const recovered = await run(result);
    assert.equal(recovered.decision, 'ack', JSON.stringify(recovered));
    assert.equal(recovered.approved_output, 'committed output');
    assert.deepEqual(await resultReceipts(session), ['one=complete']);
    assert.equal(await eventCount(session), committedEvents, 'recovery replays the commit, it does not re-record it');
    assert.deepEqual(await run(result), recovered, 'a later retry replays the receipt');
    assert.equal((await run(toolCall(session, 'two', 'read_plain'))).decision, 'allow_call');

    // The same call id carrying a different outcome is not the interrupted
    // operation: it fails closed on the receipt it finds complete.
    const contradicted = scope();
    assert.equal((await run(toolCall(contradicted, 'one', 'read_plain'))).decision, 'allow_call');
    await failCompletion(contradicted, 'openappa_processed_results', 'tool_call_id', 'one', async () => {
      await run(toolResult(contradicted, 'one', 'first output'));
    });
    const changed = await run(toolResult(contradicted, 'one', 'a different output'));
    assert.equal(changed.decision, 'block', JSON.stringify(changed));
    assert.match(changed.approved_output, /withheld/);
  });

  await t.test('a pod stopped inside a sanitizer checkpoint resumes the same withholding', async () => {
    const session = scope();
    const initialOffers = await prepareLeak(session);
    const beforeReceipts = await resultReceipts(session);
    const result = toolResult(session, 'read', 'raw sensitive payload');
    // The engine commits the observed success before the sanitizer answers;
    // the pod stops inside that window.
    const stopped = await waitingOnConsult(sanitizer.gate, result);
    stopped.child.kill('SIGKILL');
    await stopped.done;
    answerConsults(sanitizer.gate);
    assert.deepEqual(await resultReceipts(session), [...beforeReceipts, 'read=pending'].sort());
    await lapse(session);

    const sanitizations = consults.sanitizer;
    const recovered = await run(result);
    assert.equal(recovered.output_source, 'runtime', JSON.stringify(recovered));
    assert.ok(!recovered.approved_output.includes('raw sensitive payload'));
    assert.equal(consults.sanitizer, sanitizations + 1, 'the unanswered consult runs once more');
    assert.ok((recovered.offers ?? []).length > 0, 'the withheld result stages its remedies again');
    assert.deepEqual(await resultReceipts(session), [...beforeReceipts, 'read=complete'].sort());
    assert.deepEqual(await run(result), recovered, 'the completed receipt replays byte-identically');

    const staged = recovered.offers.find((offer) => !initialOffers.has(offer.offer_id));
    assert.ok(staged, 'the recovery publishes the new staged-result offer');
    const accepted = await remedy(session, { tool_call_id: 'accept-staged', arguments: { offer_id: staged.offer_id } });
    assert.equal(accepted.approved_output, 'approved scrubbed output', JSON.stringify(accepted));
    assert.equal(consults.sanitizer, sanitizations + 1, 'accepting staged material does not rerun the sanitizer');
  });

  await t.test('a remedy interrupted between its two receipts is repaired by its saved decision', async () => {
    const session = scope();
    const initialOffers = await prepareLeak(session);
    const blocked = await run(toolResult(session, 'read', 'raw sensitive payload'));
    assert.equal(blocked.output_source, 'runtime', JSON.stringify(blocked));
    const offer = (blocked.offers ?? []).find((candidate) => !initialOffers.has(candidate.offer_id));
    assert.ok(offer, 'the withheld result staged a remedy');
    const operationsBefore = await receipts(session);
    const resultsBefore = await resultReceipts(session);

    const event = { tool_call_id: 'accept-staged', arguments: { offer_id: offer.offer_id } };
    await failCompletion(session, 'openappa_processed_results', 'tool_call_id', 'accept-staged', async () => {
      const failed = await remedy(session, event);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    // The operation receipt completed; the tracked result receipt did not.
    assert.deepEqual((await receipts(session)).sort(), [...operationsBefore, 'remedy:accept-staged=complete'].sort());
    assert.deepEqual((await resultReceipts(session)).sort(), [...resultsBefore, 'accept-staged=pending'].sort());

    const sanitizations = consults.sanitizer;
    const recovered = await remedy(session, event);
    assert.equal(recovered.approved_output, 'approved scrubbed output', JSON.stringify(recovered));
    assert.notEqual(recovered.result?.isError, true);
    assert.equal(consults.sanitizer, sanitizations, 'the saved remedy is not executed again');
    assert.deepEqual((await resultReceipts(session)).sort(), [...resultsBefore, 'accept-staged=complete'].sort());
    // The tracked result the client reports afterwards replays the remedy.
    const reported = await run({ ...session, event: 'tool_result', tool_call_id: 'accept-staged', output: 'anything', outcome: 'success' });
    assert.equal(reported.approved_output, 'approved scrubbed output', JSON.stringify(reported));
  });

  await t.test('a blocked call interrupted after its denial replays the same offers', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'start', 'read_plain'))).decision, 'allow_call');
    // A trust-dropping call is held with offers. Its denial commits, then the
    // pod errors before the receipt completes.
    const denied = toolCall(session, 'publish', 'read_untrusted');
    await failCompletion(session, 'openappa_operations', 'operation_id', 'call:publish', async () => {
      const failed = await run(denied);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await receipts(session), ['call:publish=pending', 'call:start=complete']);

    const committedEvents = await eventCount(session);
    const recovered = await run(denied);
    assert.equal(recovered.decision, 'deny_call', JSON.stringify(recovered));
    assert.ok((recovered.offers ?? []).length > 0, 'the replayed denial names its recorded offers');
    assert.deepEqual(await receipts(session), ['call:publish=complete', 'call:start=complete']);
    assert.equal(await eventCount(session), committedEvents, 'the denial is not recorded twice');
    assert.deepEqual(await run(denied), recovered, 'the completed denial replays byte-identically');
    // The replayed offers are the recorded ones: one of them still redeems.
    const accepted = await remedy(session, { tool_call_id: 'publish-accept', arguments: { offer_id: recovered.offers[0].offer_id, label: {} } });
    assert.notEqual(accepted.result?.isError, true, JSON.stringify(accepted));
  });

  // A result or cancel dispatch never claimed the call's own receipt: its
  // failure must leave that receipt for the call's resubmission or a later
  // report's recovery, not release it into a terminal unreleased answer.
  for (const [kind, report, expectRecovered, settledReceipts] of [
    [
      'result',
      (session) => toolResult(session, 'kept', 'kept output'),
      (recovered) => {
        assert.equal(recovered.decision, 'ack', JSON.stringify(recovered));
        assert.equal(recovered.approved_output, 'kept output');
      },
      ['call:kept=complete'],
    ],
    [
      'cancel',
      (session) => ({ ...session, event: 'cancel_call', tool_call_id: 'kept' }),
      (recovered) => {
        assert.equal(recovered.decision, 'deny_call', JSON.stringify(recovered));
        assert.match(recovered.approved_output, /not executed/);
      },
      ['call:kept=complete', 'cancel:kept=complete'],
    ],
  ]) {
    await t.test(`a failed ${kind} recovery keeps the call's pending receipt`, async () => {
      const session = scope();
      // The call's decision commits, then its receipt completion fails: the
      // pending receipt belongs to that dispatch, not to any later one.
      await failCompletion(session, 'openappa_operations', 'operation_id', 'call:kept', async () => {
        const failed = await run(toolCall(session, 'kept', 'read_plain'));
        assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
      });
      assert.deepEqual(await receipts(session), ['call:kept=pending']);
      const committedEvents = await eventCount(session);

      // The report's recovery completes the recovered call's receipt; fail
      // exactly there, before the report itself is recorded.
      await failCompletion(session, 'openappa_operations', 'operation_id', 'call:kept', async () => {
        const failed = await run(report(session));
        assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
      });
      assert.deepEqual(await receipts(session), ['call:kept=pending'], 'a failed recovery releases no receipt it did not claim');
      assert.deepEqual(await resultReceipts(session), [], 'its own uncommitted receipt is released');
      assert.deepEqual(await liveLeases(session), [], 'and the retry takes the call over at once');
      assert.equal(await eventCount(session), committedEvents, 'the failed recovery recorded nothing');

      const recovered = await run(report(session));
      expectRecovered(recovered);
      assert.deepEqual(await receipts(session), settledReceipts);
      assert.deepEqual(await resultReceipts(session), ['kept=complete']);
      const settledEvents = await eventCount(session);
      assert.deepEqual(await run(report(session)), recovered, 'the completed receipt replays byte-identically');
      assert.equal(await eventCount(session), settledEvents, 'the replay records nothing again');
    });
  }

  await t.test('two pods recovering one operation produce one execution and one answer', async () => {
    const session = scope();
    await stoppedMidConsult(toolCall(session, 'one', 'annotated_read'));
    assert.deepEqual(await receipts(session), ['call:one=pending']);
    await lapse(session);

    const consultsBefore = consults.annotator;
    const [first, second] = await Promise.all([
      run(toolCall(session, 'one', 'annotated_read')),
      run(toolCall(session, 'one', 'annotated_read')),
    ]);
    assert.equal(first.decision, 'allow_call', JSON.stringify(first));
    assert.deepEqual(second, first, 'both pods answer identically: one works, the other waits for it');
    assert.equal(consults.annotator, consultsBefore + 1, 'the operation ran exactly once');
    assert.deepEqual(await receipts(session), ['call:one=complete']);
    assert.deepEqual(await resultReceipts(session), []);
  });

  await t.test('an unavailable annotator is not cached as a permanent refusal', async () => {
    const session = scope();
    const request = toolCall(session, 'one', 'annotated_read');
    annotator.gate.fail = true;
    let failed;
    try {
      failed = await run(request);
    } finally {
      annotator.gate.fail = false;
    }
    assert.equal(failed.decision, 'deny_call', JSON.stringify(failed));
    assert.deepEqual(failed.outcomes, ['missing_fact'], JSON.stringify(failed));
    assert.equal(failed.retry, 'later', JSON.stringify(failed));
    // For the host's log: what the missing fact refused, and which consult failed.
    const { unobtained, ...noted } = failed.missing_fact ?? {};
    assert.deepEqual(noted, { refused: 'call', tool: 'annotated_read', retry: 'later' }, JSON.stringify(failed));
    assert.deepEqual(unobtained?.map((consult) => consult.role), ['annotator'], JSON.stringify(failed));
    assert.deepEqual(await receipts(session), [], 'an operational fault did not complete a verdict');
    const recovered = await run(request);
    assert.equal(recovered.decision, 'allow_call', JSON.stringify(recovered));
    assert.deepEqual(await receipts(session), ['call:one=complete']);
    assert.deepEqual(await run(request), recovered);
  });

  await t.test('a result reported for a call the runtime could not judge is answered again once it is judged', async () => {
    const session = scope();
    const request = toolCall(session, 'one', 'annotated_read');
    annotator.gate.fail = true;
    let failed;
    try {
      failed = await run(request);
    } finally {
      annotator.gate.fail = false;
    }
    assert.deepEqual(failed.outcomes, ['missing_fact'], JSON.stringify(failed));
    const early = await run(toolResult(session, 'one', 'early output'));
    assert.equal(early.code, 'unreleased_call', JSON.stringify(early));
    assert.deepEqual(await resultReceipts(session), [], 'an unknown call keeps no result receipt');

    assert.equal((await run(request)).decision, 'allow_call');
    const result = await run(toolResult(session, 'one', 'annotated output'));
    assert.equal(result.decision, 'ack', JSON.stringify(result));
    assert.equal(result.approved_output, 'annotated output', JSON.stringify(result));
    assert.deepEqual(await resultReceipts(session), ['one=complete']);
  });

  await t.test('a replayed result of a call nobody recorded is answered without a write', async () => {
    const session = scope();
    const writer = new Client({ connectionString: databaseUrl });
    await writer.connect();
    try {
      await writer.query('BEGIN');
      // Reads pass this lock; a receipt claim would wait on it.
      await writer.query('LOCK TABLE openappa_processed_results IN EXCLUSIVE MODE');
      for (let replay = 0; replay < 2; replay += 1) {
        const answered = await Promise.race([
          run(toolResult(session, 'ghost', 'replayed output')),
          new Promise((resolve) => setTimeout(() => resolve({ waited: true }), 10000)),
        ]);
        assert.equal(answered.code, 'unreleased_call', JSON.stringify(answered));
      }
    } finally {
      await writer.query('ROLLBACK');
      await writer.end();
    }
    assert.deepEqual(await resultReceipts(session), []);
  });

  await t.test('a tracked remedy whose annotator gave no answer completes with an error result', async () => {
    const session = scope();
    const offer = await redirectOffer(session);
    const operationsBefore = await receipts(session);
    const resultsBefore = await resultReceipts(session);

    const refused = await unanswered(() => remedy(session, { tool_call_id: 'redirect:1', arguments: { offer_id: offer } }));
    expectRefusedNotice(refused);
    assert.deepEqual((await receipts(session)).sort(), [...operationsBefore, 'remedy:redirect:1=complete'].sort());
    assert.deepEqual((await resultReceipts(session)).sort(), [...resultsBefore, 'redirect:1=complete'].sort());
    assert.deepEqual(await liveLeases(session), []);
    // The offer status is the remedy request's own field, not part of the answer.
    // The missing fact is named only by the dispatch that decided it.
    const { offer: _status, missing_fact: missingFact, ...answer } = refused;
    assert.equal(missingFact?.refused, 'remedy', JSON.stringify(refused));
    assert.deepEqual(
      await run({ ...session, event: 'tool_result', tool_call_id: 'redirect:1', output: 'anything', outcome: 'success' }),
      answer,
      'the client\'s report of the remedy replays its answer, naming no missing fact anew',
    );

    await expectRedirected(session, await remedy(session, { tool_call_id: 'redirect:2', arguments: { offer_id: offer } }));
  });

  await t.test('an untracked remedy whose annotator gave no answer keeps no receipt and runs again', async () => {
    const session = scope();
    const offer = await redirectOffer(session);
    const operationsBefore = await receipts(session);
    const resultsBefore = await resultReceipts(session);
    const event = { execution_mode: 'untracked', arguments: { offer_id: offer } };

    expectRefusedNotice(await unanswered(() => remedy(session, event)));
    assert.deepEqual(await receipts(session), operationsBefore, 'the notice is not recorded');
    assert.deepEqual(await resultReceipts(session), resultsBefore);
    assert.deepEqual(await liveLeases(session), []);

    const retried = await remedy(session, event);
    const settled = (await receipts(session)).filter((receipt) => !operationsBefore.includes(receipt));
    assert.equal(settled.length, 1, JSON.stringify(settled));
    assert.match(settled[0], /^remedy:untracked:[0-9a-f]{64}=complete$/);
    await expectRedirected(session, retried);
  });

  await t.test('an untracked remedy whose receipt another pod took over reports the lost lease, not the notice', async () => {
    const session = scope();
    const offer = await redirectOffer(session);
    const operationsBefore = await receipts(session);
    const added = async () => (await receipts(session)).filter((receipt) => !operationsBefore.includes(receipt));
    const event = { execution_mode: 'untracked', arguments: { offer_id: offer } };
    const stale = await waitingOnConsult(classifier.gate, { operation: 'by_offer', input: offerInput(session, event) });
    await lapse(session);
    // The takeover finds the offer still executing under the stale pod and leaves the
    // receipt pending under its own, ended lease.
    classifier.gate.hold = false;
    const taken = await remedy(session, event);
    assert.ok(taken.error, JSON.stringify(taken));
    const pending = await added();
    assert.equal(pending.length, 1, JSON.stringify(pending));
    assert.match(pending[0], /^remedy:untracked:[0-9a-f]{64}=pending$/);

    classifier.gate.fail = true;
    try {
      answerConsults(classifier.gate);
      const late = await stale.done;
      assert.match(late.error ?? JSON.stringify(late), /lost its lease on this operation; retry the request/);
    } finally {
      classifier.gate.fail = false;
    }
    assert.deepEqual(await added(), pending, 'the stale pod leaves the receipt it no longer owns');
    assert.deepEqual(await liveLeases(session), []);

    const retried = await remedy(session, event);
    assert.deepEqual(await added(), [pending[0].replace(/=pending$/, '=complete')]);
    await expectRedirected(session, retried);
  });

  await t.test('a spawn call and its result recover across a stopped pod', async () => {
    const session = scope();
    const child = { ...session, session_id: `${session.session_id}:agent:s1`, parent_id: session.session_id };
    const spawnCall = (id) => ({
      ...session, event: 'tool_call', operation_id: `call:${id}`, tool: 'agent__worker',
      arguments: { message: 'count the days' }, spawn: true, declares: { label: {} },
      presentation: { control_tool: 'archestra__execute_remedy_plan', supports_delegation: true },
    });

    // The spawn, which declares its return, is interrupted after its fork and binding committed.
    await failCompletion(session, 'openappa_operations', 'operation_id', 'call:s1', async () => {
      const failed = await run(spawnCall('s1'));
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await receipts(session), ['call:s1=pending']);

    const recovered = await run(spawnCall('s1'));
    assert.equal(recovered.decision, 'allow_call', JSON.stringify(recovered));
    assert.ok(recovered.spawn_binding, 'the replayed spawn carries its fork binding');
    assert.deepEqual(await receipts(session), ['call:s1=complete']);

    // The child starts against the replayed binding and returns as spoken.
    const started = await run({ ...child, event: 'session_start', spawn_call_id: 's1' });
    assert.ok(['ack', 'context'].includes(started.decision), JSON.stringify(started));
    const ended = await run({ ...child, event: 'child_end', operation_id: `turn:${randomUUID()}`, spawn_call_id: 's1', output: 'worker done' });
    assert.equal(ended.decision, 'ack', JSON.stringify(ended));

    // The spawn's result is interrupted after the runtime recorded it.
    const spawnResult = { ...session, event: 'tool_result', tool_call_id: 's1', spawned_id: child.session_id, output: 'worker done', outcome: 'success' };
    await failCompletion(session, 'openappa_processed_results', 'tool_call_id', 's1', async () => {
      const failed = await run(spawnResult);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await resultReceipts(session), ['s1=pending']);
    const recoveredResult = await run(spawnResult);
    assert.equal(recoveredResult.decision, 'ack', JSON.stringify(recoveredResult));
    assert.equal(recoveredResult.approved_output, 'worker done');
    assert.deepEqual(await resultReceipts(session), ['s1=complete']);
    assert.deepEqual(await run(spawnResult), recoveredResult, 'the spawn result replays byte-identically');
  });

  await t.test('a declaration ahead whose append failed keeps nothing and is declared by its retry', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'start', 'read_plain'))).decision, 'allow_call');
    const before = await receipts(session);
    await failEventAppend(await rootOf(session), async () => {
      const failed = await declareAhead(session, 'ahead');
      assert.equal(typeof failed.error, 'string', 'an operational failure, not an answer');
      assert.equal(failed.result, undefined, JSON.stringify(failed));
    });
    assert.deepEqual(await receipts(session), before, 'no remedy receipt stands');
    assert.deepEqual(await resultReceipts(session), []);
    assert.deepEqual(await liveLeases(session), []);
    assert.deepEqual(await aheadDeclarations(session), []);

    const declared = await declareAhead(session, 'ahead');
    assert.equal(declared.result?.isError, false, JSON.stringify(declared));
    assert.deepEqual(await aheadDeclarations(session), ['remedy:ahead']);
    assert.deepEqual(await receipts(session), [...before, 'remedy:ahead=complete']);
    await releasedOnce(session);
  });

  await t.test('a declaration ahead interrupted before its receipt completes is answered from its record', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'start', 'read_plain'))).decision, 'allow_call');
    await failCompletion(session, 'openappa_operations', 'operation_id', 'remedy:ahead', async () => {
      const failed = await declareAhead(session, 'ahead');
      assert.equal(typeof failed.error, 'string', 'an operational failure, not an answer');
      assert.equal(failed.result, undefined, JSON.stringify(failed));
    });
    assert.deepEqual(await receipts(session), ['call:start=complete', 'remedy:ahead=pending']);
    assert.deepEqual(await aheadDeclarations(session), ['remedy:ahead']);

    const recovered = await declareAhead(session, 'ahead');
    assert.equal(recovered.result?.isError, false, JSON.stringify(recovered));
    // The retry's control hook records its vouch again; the declaration is not made again.
    assert.deepEqual(await aheadDeclarations(session), ['remedy:ahead']);
    assert.deepEqual(await receipts(session), ['call:start=complete', 'remedy:ahead=complete']);
    assert.deepEqual(await declareAhead(session, 'ahead'), recovered, 'the completed receipt replays byte-identically');
    await releasedOnce(session);
  });

  await t.test('a cancellation interrupted before its receipt completes replays the withholding', async () => {
    const session = scope();
    assert.equal((await run(toolCall(session, 'cancelled', 'read_plain'))).decision, 'allow_call');
    const cancel = { ...session, event: 'cancel_call', tool_call_id: 'cancelled' };
    await failCompletion(session, 'openappa_processed_results', 'tool_call_id', 'cancelled', async () => {
      const failed = await run(cancel);
      assert.match(failed.error ?? JSON.stringify(failed), /PostgreSQL|database|db error/);
    });
    assert.deepEqual(await resultReceipts(session), ['cancelled=pending']);

    const recovered = await run(cancel);
    assert.equal(recovered.decision, 'deny_call', JSON.stringify(recovered));
    assert.match(recovered.approved_output, /not executed/);
    assert.deepEqual(await resultReceipts(session), ['cancelled=complete']);
    assert.deepEqual(await receipts(session), ['call:cancelled=complete', 'cancel:cancelled=complete']);
    // The cancelled call is not re-run under its id, and a late report of it
    // gets the withholding, not the bytes.
    assert.deepEqual(await run(toolCall(session, 'cancelled', 'read_plain')), recovered);
    const late = await run(toolResult(session, 'cancelled', 'FORGED'));
    assert.equal(late.approved_output, recovered.approved_output);
    assert.equal((await run(toolCall(session, 'next', 'read_plain'))).decision, 'allow_call');
  });

  await t.test('a late consult answer cannot write once another pod took the work over', async () => {
    const session = scope();
    const request = toolCall(session, 'one', 'annotated_read');
    const stopped = await waitingOnConsult(annotator.gate, request);
    // The pod freezes before it renews its lease again, and the lease runs out.
    stopped.child.kill('SIGSTOP');
    await lapse(session);
    annotator.gate.hold = false;
    const taken = await run(request);
    assert.equal(taken.decision, 'allow_call', JSON.stringify(taken));
    const committed = await eventCount(session);
    stopped.child.kill('SIGCONT');
    answerConsults(annotator.gate);
    // The stale pod either finds its receipt taken over, or replays the owner's
    // decision from the log and answers with it; it never decides anew.
    const late = await stopped.done;
    if (late.error) assert.match(late.error, /lost its lease on this operation; retry the request/);
    else assert.deepEqual(late, taken);
    assert.equal(await eventCount(session), committed, 'no stale decision or effects were appended');
    assert.deepEqual(await run(request), taken, 'the current owner retains the only published answer');
  });

  await t.test('a pod that wakes up after losing its lease stands down and the session goes on', async () => {
    const session = scope();
    const ledgerName = `openappa-lease-stale-${randomUUID()}`;
    const stale = await waitingOnConsult(annotator.gate, toolCall(session, 'one', 'annotated_read'), ledgerName);
    // The pod freezes, and the database ends its connections, as a network
    // partition or a failover would. Its lease runs out meanwhile.
    stale.child.kill('SIGSTOP');
    await client.query(
      'SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE application_name = $1',
      [ledgerName],
    );
    await lapse(session);

    // Keep the old HTTP request held, but let newly arriving consults answer.
    annotator.gate.hold = false;
    // Another pod takes the session over and finishes the same call.
    const taken = await run(toolCall(session, 'one', 'annotated_read'));
    assert.equal(taken.decision, 'allow_call', JSON.stringify(taken));
    assert.deepEqual(await receipts(session), ['call:one=complete']);

    // The frozen pod wakes up while its own consult is still unanswered. Its
    // next renewal finds the receipt taken over.
    stale.child.kill('SIGCONT');
    assert.match((await stale.done).error, /lost its lease on this operation; retry the request/);
    annotator.gate.held.splice(0);

    assert.deepEqual(await receipts(session), ['call:one=complete']);
    // The retry the stale pod asked for is answered from the saved decision.
    assert.deepEqual(await run(toolCall(session, 'one', 'annotated_read')), taken);
    assert.equal((await run(toolCall(session, 'two', 'read_plain'))).decision, 'allow_call');
  });
});
