const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const { createServer } = require('node:http');
const { spawnSync } = require('node:child_process');
const { test } = require('node:test');
const { Client } = require('../../backend/node_modules/pg');
const native = require('./index.cjs');
const { databaseUrl } = require('./test-database.cjs');
const NEUTRAL = { delta: {}, requires: { history: [], attention: [] }, emits: [] };

const policy = { content: `[policy]
version = 2
[[policy.tool]]
name = "read"
delta = { trust = "suspicious" }
[[policy.tool]]
name = "send"
delta = {}
requires = { trust = "trusted" }
`, credentials: {} };
const scope = () => ({ organization_id: `encrypted-test-${randomUUID()}`, presenter: 'attended', caller_id: 'user:test', session_id: randomUUID() });
const encryption = (session) => ({ key: randomBytes(32), scope: JSON.stringify([session.organization_id, session.session_id]) });
const hook = async (session, event, key, served = policy) => JSON.parse(await native.dispatchHook(JSON.stringify({ ...session, ...event }), served, key));

test('encrypted trajectories enforce, replay, survive a new process, and contain no plaintext content', { skip: !databaseUrl, timeout: 60000 }, async (t) => {
  await native.initializeOpenappa(databaseUrl, 4);
  const session = scope();
  const setup = new Client({ connectionString: databaseUrl }); await setup.connect();
  await setup.query('INSERT INTO organization (id,name,slug,created_at) VALUES ($1,$1,$1,now())', [session.organization_id]);
  await setup.end();
  const key = encryption(session);
  const marker = `private-content-${randomUUID()}`;
  assert.equal((await hook(session, { event: 'session_start' }, key)).decision, 'ack');
  const call = { event: 'tool_call', operation_id: 'call:read', tool_call_id: 'read', tool: 'read', arguments: { marker } };
  const denied = await hook(session, call, key);
  assert.equal(denied.decision, 'deny_call');
  assert.equal(denied.offers.length, 1);
  assert.deepEqual(await hook(session, call, key), denied, 'encrypted operation receipt replays exactly');
  await hook(session, { event: 'remedy', operation_id: 'accept', arguments: { offer_id: denied.offers[0].offer_id } }, key);
  assert.equal((await hook(session, { ...call, operation_id: 'call:retry', tool_call_id: 'retry' }, key)).decision, 'allow_call');
  const result = { event: 'tool_result', tool_call_id: 'retry', output: marker, outcome: 'success' };
  const approved = await hook(session, result, key);
  assert.equal(approved.decision, 'ack');
  assert.deepEqual(await hook(session, result, key), approved, 'encrypted processed output replays exactly');
  assert.equal((await hook(session, { event: 'tool_call', operation_id: 'call:send', tool: 'send', arguments: { marker } }, key)).decision, 'deny_call');
  const status = (encryption) => native.getOpenappaStatus(session.organization_id, session.session_id, 'attended', policy, encryption);
  const authentic = await status(key);
  assert.equal(authentic.trust, 'suspicious');
  // The read above left this key and scope's decrypted log in the process cache.
  // Another key, another scope, or no key never gets that copy.
  await assert.rejects(status(), /requires its conversation key/);
  await assert.rejects(status({ ...key, key: randomBytes(32) }), /authentication failed/);
  await assert.rejects(status({ ...key, scope: JSON.stringify([session.organization_id, randomUUID()]) }), /authentication failed/);
  await assert.rejects(hook(session, { ...call, operation_id: 'call:keyless', tool_call_id: 'keyless' }), /requires its conversation key/);
  const coldStatus = () => spawnSync(process.execPath, ['-e', `
    const n=require('./index.cjs');
    (async()=>{const x=JSON.parse(require('fs').readFileSync(0,'utf8')); await n.initializeOpenappa(x.url,2); const status=await n.getOpenappaStatus(x.session.organization_id,x.session.session_id,'attended',x.policy,{key:Buffer.from(x.key,'base64'),scope:x.scope}); process.stdout.write(JSON.stringify(status));})().catch(e=>{console.error(e.message);process.exitCode=1});
  `], { cwd: __dirname, input: JSON.stringify({ url: databaseUrl, session, policy, key: key.key.toString('base64'), scope: key.scope }), encoding: 'utf8', timeout: 15000 });
  const child = coldStatus();
  assert.equal(child.status, 0, child.stderr);
  assert.equal(JSON.parse(child.stdout).trust, 'suspicious');

  const pg = new Client({ connectionString: databaseUrl }); await pg.connect(); t.after(() => pg.end());
  assert.equal((await pg.query("SELECT count(*)::int AS n FROM openappa_operations WHERE organization_id=$1 AND session_id=$2 AND operation_id='call:keyless'", [session.organization_id, session.session_id])).rows[0].n, 0, 'a keyless dispatch must not write a plaintext pending receipt before it fails');
  const receipts = await pg.query('SELECT input,decision FROM openappa_operations WHERE organization_id=$1 AND session_id=$2', [session.organization_id, session.session_id]);
  assert.ok(receipts.rows.length >= 4);
  for (const row of receipts.rows) {
    assert.ok(row.input.__appa_encrypted);
    assert.ok(row.decision.__appa_encrypted);
    assert.ok(!JSON.stringify(row).includes(marker));
  }
  const outputs = await pg.query('SELECT approved_output,decision FROM openappa_processed_results WHERE organization_id=$1 AND session_id=$2', [session.organization_id, session.session_id]);
  assert.equal(outputs.rows.length, 1);
  assert.match(outputs.rows[0].approved_output, /^appa-storage-v1:/);
  assert.ok(outputs.rows[0].decision.__appa_encrypted);
  const starts = await pg.query('SELECT root,start_decision FROM openappa_sessions WHERE organization_id=$1 AND session_id=$2', [session.organization_id, session.session_id]);
  assert.ok(starts.rows[0].start_decision.__appa_encrypted);
  assert.deepEqual(await native.openappaRootKinds([starts.rows[0].root, 'archestra:no-such-root']), ['encrypted', null], 'a keyless read tells an encrypted opening apart without decrypting it');
  const events = await pg.query('SELECT seq, payload FROM openappa_events WHERE root=$1 ORDER BY seq', [starts.rows[0].root]);
  assert.ok(events.rows.length > 1);
  for (const row of events.rows) assert.ok(row.payload.subarray(0,17).includes(Buffer.from('appa-storage-v1')) && !row.payload.includes(Buffer.from(marker)));
  // A warm reader may serve its own cached, already authenticated copy of the
  // log. It re-opens only the last batch, so tampering that batch fails at once,
  // while tampering an earlier batch fails on the next cold read. A warm reader
  // never returns tampered content.
  const tamper = async ({ seq, payload }) => {
    const bytes = Buffer.from(payload); bytes[bytes.length-1] ^= 1;
    await pg.query('UPDATE openappa_events SET payload=$2 WHERE root=$1 AND seq=$3', [starts.rows[0].root, bytes, seq]);
    return () => pg.query('UPDATE openappa_events SET payload=$2 WHERE root=$1 AND seq=$3', [starts.rows[0].root, payload, seq]);
  };
  let restore = await tamper(events.rows.at(-1));
  await assert.rejects(status(key), /authentication failed/);
  await restore();
  assert.deepEqual(await status(key), authentic);
  restore = await tamper(events.rows[0]);
  const cold = coldStatus();
  assert.notEqual(cold.status, 0, 'a cold process opens every batch');
  assert.match(cold.stderr, /authentication failed/);
  const warm = await status(key).catch((error) => error);
  if (warm instanceof Error) assert.match(warm.message, /authentication failed/);
  else assert.deepEqual(warm, authentic, 'a warm reader serves only its authenticated copy');
  await restore();
});

test('concurrent encrypted annotations carry only their own transient context and encrypt consult audit content', { skip: !databaseUrl, timeout: 60000 }, async (t) => {
  const requests = [];
  const server = createServer((req,res) => {
    let body=''; req.on('data', c => body+=c); req.on('end', () => { requests.push({ context:req.headers['x-archestra-openappa-context'], body }); res.setHeader('content-type','application/json'); res.end(JSON.stringify(NEUTRAL)); });
  });
  await new Promise(r=>server.listen(0,'127.0.0.1',r)); t.after(()=>new Promise(r=>server.close(r)));
  process.env.APPA_ARCHESTRA_ANNOTATOR_URL=`http://127.0.0.1:${server.address().port}/annotate`;
  process.env.APPA_ARCHESTRA_BRIDGE_TOKEN='encrypted-test-bridge';
  const annotated = { content: `[policy]\nversion = 2\n[[policy.annotator]]\nname = "judge"\nbuiltin = "archestra"\n[[policy.tool]]\nname = "read"\nannotator = "judge"\n`, credentials:{} };
  await native.initializeOpenappa(databaseUrl,4);
  const sessions = [scope(),scope()];
  const setup = new Client({ connectionString: databaseUrl }); await setup.connect();
  for (const session of sessions) await setup.query('INSERT INTO organization (id,name,slug,created_at) VALUES ($1,$1,$1,now())', [session.organization_id]);
  await setup.end();
  const keys = sessions.map((s,i)=>({...encryption(s),annotatorContext:`context-${i}`}));
  await Promise.all(sessions.map((s,i)=>hook(s,{event:'tool_call', operation_id:'call:read',tool:'read',arguments:{marker:`private-annotation-${i}`}},keys[i],annotated).then(d=>assert.equal(d.decision,'allow_call'))));
  assert.equal(requests.length,2);
  for(let i=0;i<2;i++) assert.match(requests.find(r=>r.context===`context-${i}`).body,new RegExp(`private-annotation-${i}`));
  const pg = new Client({ connectionString:databaseUrl }); await pg.connect(); t.after(()=>pg.end());
  for (const session of sessions) {
    const rows=await pg.query('SELECT request,answer,raw_response,diagnostics FROM openappa_external_consults WHERE organization_id=$1 AND session_id=$2',[session.organization_id,session.session_id]);
    assert.equal(rows.rows.length,1);
    assert.ok(rows.rows[0].request.__appa_encrypted); assert.ok(rows.rows[0].answer.__appa_encrypted);
    assert.ok(!JSON.stringify(rows.rows[0]).includes('private-annotation'));
    assert.ok(rows.rows[0].raw_response.includes(Buffer.from('appa-storage-v1')));
  }
});

test('cold processes hydrate plain and encrypted trajectories from openappa_view_checkpoints with zero inline tool outputs', { skip: !databaseUrl, timeout: 60000 }, async (t) => {
  const { inflateSync } = require('node:zlib');
  const checkpointPolicy = {
    content: `[policy]
version = 2
[[policy.tool]]
name = "fetch"
delta = {}
`,
    credentials: {},
  };

  const runWriterChild = (payload, envOverrides = {}) =>
    spawnSync(
      process.execPath,
      [
        '-e',
        `
        const n = require('./index.cjs');
        (async () => {
          const x = JSON.parse(require('fs').readFileSync(0, 'utf8'));
          await n.initializeOpenappa(x.url, 2, undefined, x.cacheMaxBytes);
          const key = x.key ? { key: Buffer.from(x.key, 'base64'), scope: x.scope } : undefined;
          const hook = async (ev) => JSON.parse(await n.dispatchHook(JSON.stringify({ ...x.session, ...ev }), x.policy, key));
          if (x.start) {
            const s = await hook({ event: 'session_start' });
            if (s.decision !== 'ack') throw new Error('start failed: ' + JSON.stringify(s));
          }
          for (const turn of x.turns) {
            const c = await hook({ event: 'tool_call', operation_id: 'call:' + turn.id, tool_call_id: turn.id, tool: 'fetch', arguments: { note: turn.arg } });
            if (c.decision !== 'allow_call') throw new Error('call failed: ' + JSON.stringify(c));
            const r = await hook({ event: 'tool_result', tool_call_id: turn.id, output: turn.out, outcome: 'success' });
            if (r.decision !== 'ack') throw new Error('result failed: ' + JSON.stringify(r));
          }
          const st = await n.getOpenappaStatus(x.session.organization_id, x.session.session_id, 'attended', x.policy, key);
          process.stdout.write(JSON.stringify(st));
        })().catch((e) => {
          console.error(e && e.message ? e.message : String(e));
          process.exitCode = 1;
        });
        `,
      ],
      {
        cwd: __dirname,
        env: { ...process.env, ...envOverrides },
        input: JSON.stringify(payload),
        encoding: 'utf8',
        timeout: 30000,
      },
    );

  const pg = new Client({ connectionString: databaseUrl });
  await pg.connect();
  t.after(() => pg.end());

  // 1. Plaintext trajectory: checkpoint payload is plain compressed JSON with zero inline tool outputs.
  // Default checkpoint interval is 64 committed batches (`session_start` + 32 `{ tool_call, tool_result }` turns = 65 batches).
  const plainSession = scope();
  await pg.query('INSERT INTO organization (id,name,slug,created_at) VALUES ($1,$1,$1,now())', [plainSession.organization_id]);
  const plainSmallOut = `plain-small-output-${randomUUID()}`;
  const plainLargeOut = `plain-large-output-${randomUUID()}-${'L'.repeat(5000)}`;
  const plainTurns = Array.from({ length: 32 }, (_, idx) => ({
    id: `t${idx + 1}`,
    arg: `a${idx + 1}`,
    out: idx === 1 ? plainLargeOut : plainSmallOut,
  }));
  const plainWriter = runWriterChild({
    url: databaseUrl,
    session: plainSession,
    policy: checkpointPolicy,
    start: true,
    turns: plainTurns,
  });
  assert.equal(plainWriter.status, 0, plainWriter.stderr);

  const plainRoot = (
    await pg.query('SELECT root FROM openappa_sessions WHERE organization_id=$1 AND session_id=$2', [
      plainSession.organization_id,
      plainSession.session_id,
    ])
  ).rows[0].root;
  const plainCkpt = await pg.query('SELECT basis_seq, engine_version, payload FROM openappa_view_checkpoints WHERE root=$1', [plainRoot]);
  assert.equal(plainCkpt.rows.length, 1);
  assert.equal(Number(plainCkpt.rows[0].basis_seq), 64);
  const liveEngineVersion = plainCkpt.rows[0].engine_version;
  assert.ok(!plainCkpt.rows[0].payload.subarray(0, 17).includes(Buffer.from('appa-storage-v1')), 'unencrypted session checkpoint stays unencrypted');
  const decompressed = inflateSync(plainCkpt.rows[0].payload).toString('utf8');
  assert.ok(!decompressed.includes(plainSmallOut), 'small (< 4 KiB) tool outputs are detached from checkpoint');
  assert.ok(!decompressed.includes('plain-large-output-'), 'large (>= 4 KiB) tool outputs are detached from checkpoint');

  // Poison pre-checkpoint batch `seq = 1` in `openappa_events`: a cold process that hydrates from
  // `openappa_view_checkpoints` (basis_seq = 64, tail read from seq >= 63) never reads `seq = 1`'s
  // payload and succeeds, whereas a regression to full `seq = 0` replay would fail decoding `seq = 1`.
  const origSeq1 = (await pg.query('SELECT payload FROM openappa_events WHERE root=$1 AND seq=1', [plainRoot])).rows[0].payload;
  await pg.query('UPDATE openappa_events SET payload=$2 WHERE root=$1 AND seq=1', [
    plainRoot,
    Buffer.from('poisoned-pre-checkpoint-batch'),
  ]);

  // Cold zero-cache process hydrates from `openappa_view_checkpoints` + tail and continues dispatching.
  const plainCold = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: plainSession,
    policy: checkpointPolicy,
    start: false,
    turns: [{ id: 't33', arg: 'after-cold', out: 'ok' }],
  });
  assert.equal(plainCold.status, 0, plainCold.stderr);

  // Mismatched `engine_version` forces fallback to full `openappa_events` replay (which hits poisoned `seq = 1`).
  await pg.query("UPDATE openappa_view_checkpoints SET engine_version='stale-engine-version' WHERE root=$1", [plainRoot]);
  const plainStalePoisoned = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: plainSession,
    policy: checkpointPolicy,
    start: false,
    turns: [],
  });
  assert.notEqual(plainStalePoisoned.status, 0, 'stale engine_version must bypass checkpoint and hit poisoned seq=1 on full replay');

  // Restore `seq = 1`: full-replay fallback succeeds, immediately replaces the stale checkpoint (`64` -> `68`),
  // and advances monotonically again after 64 more committed batches (`68` -> `132`).
  await pg.query('UPDATE openappa_events SET payload=$2 WHERE root=$1 AND seq=1', [plainRoot, origSeq1]);
  const plainStaleFallback = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: plainSession,
    policy: checkpointPolicy,
    start: false,
    turns: [{ id: 't34', arg: 'a34', out: plainSmallOut }],
  });
  assert.equal(plainStaleFallback.status, 0, plainStaleFallback.stderr);

  const plainRefreshedCkpt = await pg.query('SELECT basis_seq, engine_version FROM openappa_view_checkpoints WHERE root=$1', [plainRoot]);
  assert.equal(Number(plainRefreshedCkpt.rows[0].basis_seq), 68);
  assert.equal(plainRefreshedCkpt.rows[0].engine_version, liveEngineVersion);

  const plainAdvanceTurns = Array.from({ length: 32 }, (_, idx) => ({
    id: `t${35 + idx}`,
    arg: `a${35 + idx}`,
    out: plainSmallOut,
  }));
  const plainAdvance = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: plainSession,
    policy: checkpointPolicy,
    start: false,
    turns: plainAdvanceTurns,
  });
  assert.equal(plainAdvance.status, 0, plainAdvance.stderr);

  const plainAdvancedCkpt = await pg.query('SELECT basis_seq, engine_version FROM openappa_view_checkpoints WHERE root=$1', [plainRoot]);
  assert.equal(Number(plainAdvancedCkpt.rows[0].basis_seq), 132);
  assert.equal(plainAdvancedCkpt.rows[0].engine_version, liveEngineVersion);

  // 2. Encrypted trajectory: checkpoint payload is sealed under conversation key and fails closed on mismatch or tamper.
  const encSession = scope();
  await pg.query('INSERT INTO organization (id,name,slug,created_at) VALUES ($1,$1,$1,now())', [encSession.organization_id]);
  const encKey = encryption(encSession);
  const encSecretArg = `enc-secret-arg-${randomUUID()}`;
  const encSecretOut = `enc-secret-out-${randomUUID()}`;
  const encTurns = Array.from({ length: 32 }, (_, idx) => ({
    id: `e${idx + 1}`,
    arg: encSecretArg,
    out: encSecretOut,
  }));
  const encWriter = runWriterChild({
    url: databaseUrl,
    session: encSession,
    policy: checkpointPolicy,
    key: encKey.key.toString('base64'),
    scope: encKey.scope,
    start: true,
    turns: encTurns,
  });
  assert.equal(encWriter.status, 0, encWriter.stderr);

  const encRoot = (
    await pg.query('SELECT root FROM openappa_sessions WHERE organization_id=$1 AND session_id=$2', [
      encSession.organization_id,
      encSession.session_id,
    ])
  ).rows[0].root;
  const encCkpt = await pg.query('SELECT basis_seq, payload FROM openappa_view_checkpoints WHERE root=$1', [encRoot]);
  assert.equal(encCkpt.rows.length, 1);
  assert.equal(Number(encCkpt.rows[0].basis_seq), 64);
  const encPayload = encCkpt.rows[0].payload;
  assert.ok(encPayload.subarray(0, 17).includes(Buffer.from('appa-storage-v1')));
  assert.ok(!encPayload.includes(Buffer.from(encSecretArg)));
  assert.ok(!encPayload.includes(Buffer.from(encSecretOut)));

  const encColdOk = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: encSession,
    policy: checkpointPolicy,
    key: encKey.key.toString('base64'),
    scope: encKey.scope,
    start: false,
    turns: [{ id: 'e33', arg: encSecretArg, out: encSecretOut }],
  });
  assert.equal(encColdOk.status, 0, encColdOk.stderr);

  const encColdKeyless = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: encSession,
    policy: checkpointPolicy,
    start: false,
    turns: [],
  });
  assert.notEqual(encColdKeyless.status, 0);
  assert.match(encColdKeyless.stderr, /requires its conversation key/);

  const encColdWrongKey = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: encSession,
    policy: checkpointPolicy,
    key: randomBytes(32).toString('base64'),
    scope: encKey.scope,
    start: false,
    turns: [],
  });
  assert.notEqual(encColdWrongKey.status, 0);
  assert.match(encColdWrongKey.stderr, /authentication failed/);

  // Tamper with `openappa_view_checkpoints.payload` directly -> cold read must fail authentication.
  const latestCkpt = (await pg.query('SELECT payload FROM openappa_view_checkpoints WHERE root=$1', [encRoot])).rows[0].payload;
  const tamperedCkpt = Buffer.from(latestCkpt);
  tamperedCkpt[tamperedCkpt.length - 1] ^= 1;
  await pg.query('UPDATE openappa_view_checkpoints SET payload=$2 WHERE root=$1', [encRoot, tamperedCkpt]);
  const encColdTampered = runWriterChild({
    url: databaseUrl,
    cacheMaxBytes: 0,
    session: encSession,
    policy: checkpointPolicy,
    key: encKey.key.toString('base64'),
    scope: encKey.scope,
    start: false,
    turns: [],
  });
  assert.notEqual(encColdTampered.status, 0);
  assert.match(encColdTampered.stderr, /authentication failed/);
});
