import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngine } from '../src/engine.js';
import { serveScreen } from '../src/screen.js';
import { office, fill } from '../examples/office.js';

async function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-screen-'));
  const engine = openEngine(join(dir, 'j.db'), office);
  const drain = async () => { while (await engine.tick()); };
  await fill(engine); await drain();
  const screen = await serveScreen(engine, { port: 0 });
  t.after(async () => { await screen.close(); await engine.close(); rmSync(dir, { recursive: true, force: true }); });
  const call = async (path, body, key = screen.key) => {
    const r = await fetch(`http://127.0.0.1:${screen.port}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}` }, body: body && (typeof body === 'string' ? body : JSON.stringify(body)) });
    return { status: r.status, data: await r.json().catch(() => null) };
  };
  return { engine, drain, call };
}

test('nothing is shown or done without the key', async (t) => {
  const { call, engine } = await world(t);
  assert.equal((await call('/api/runs', null, 'wrong')).status, 401);
  assert.equal((await call('/api/runs/INV-302/approve', { name: 'approval', yes: true }, '')).status, 401);
  assert.equal((await engine.get('INV-302')).status, 'waiting');
});

test('the list puts what needs a person first', async (t) => {
  const { call } = await world(t);
  const { data } = await call('/api/runs');
  assert.deepEqual(data.counts, { blocked: 2, waiting: 2, done: 3, failed: 1 });
  assert.deepEqual(data.runs.slice(0, 4).map((r) => r.status), ['blocked', 'blocked', 'waiting', 'waiting']);
});

test('an answer finishes the job, is recorded, and cannot be given twice', async (t) => {
  const { call, engine, drain } = await world(t);
  const seq = (await engine.get('INV-301')).history.find((h) => h.state === 'intent').seq;
  assert.equal((await call('/api/runs/INV-301/resolve', { happened: true, seq: seq + 1 })).status, 409, 'wrong step');
  assert.equal((await call('/api/runs/INV-301/resolve', { happened: 'yes', seq })).status, 409);
  assert.equal((await call('/api/runs/INV-301/resolve', { happened: true, seq, by: 'Ravi' })).status, 200);
  assert.equal((await call('/api/runs/INV-301/resolve', { happened: false, seq })).status, 409);
  await drain();
  const run = await engine.get('INV-301');
  assert.equal(run.status, 'done');
  assert.equal(run.decisions.at(-1).who, 'Ravi');
});

test('a double tap on approve counts once', async (t) => {
  const { call, engine } = await world(t);
  const both = await Promise.all([1, 2].map(() => call('/api/runs/INV-302/approve', { name: 'approval', yes: true })));
  assert.deepEqual(both.map((r) => r.status).sort(), [200, 409]);
  assert.equal((await engine.get('INV-302')).decisions.length, 1);
});

test('junk requests change nothing', async (t) => {
  const { call } = await world(t);
  assert.equal((await call('/api/runs/INV-302/approve', 'not json')).status, 400);
  assert.equal((await call('/api/runs/INV-302/approve', { yes: 'true' })).status, 400);
  assert.equal((await call('/api/runs/nope')).status, 404);
});
