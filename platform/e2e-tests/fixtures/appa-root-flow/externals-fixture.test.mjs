import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { after, before, test } from 'node:test';

let child;
let origin;
before(async () => {
  child = spawn(process.execPath, [new URL('./externals-fixture.mjs', import.meta.url).pathname], {
    env: { ...process.env, APPA_FIXTURE_PORT: '0', APPA_FIXTURE_AUTHORITY_MODE: 'deny' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const [line] = await once(child.stdout, 'data');
  origin = String(line).trim().split(' ').at(-1);
});
after(() => child?.kill());
async function post(path, body) {
  const response = await fetch(origin + path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
test('explicit deny default and invalid mode cannot accidentally authorize', async () => {
  assert.deepEqual(await post('/authority', { version: 1, kind: 'authority' }), { status: 200, body: { version: 1, answer: { ruling: 'deny' } } });
  assert.equal((await post('/mode', { mode: 'not-a-mode' })).status, 400);
  assert.equal((await post('/authority', {})).body.answer.ruling, 'deny');
});
