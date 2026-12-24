import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngine, Rejected } from '../src/engine.js';

// With AGENT_PG set, the same tests run on Postgres, one fresh schema each.
const PG = process.env.AGENT_PG;

function world(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-'));
  const open = [], clock = { t: 1000 };
  const ns = `t${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  t.after(async () => { for (const e of open) await e.close(); rmSync(dir, { recursive: true, force: true }); });
  // Postgres times leases by its own clock, so there the test waits for real instead of moving a fake one.
  const pass = async (ms) => { if (PG) await new Promise((r) => setTimeout(r, ms)); else clock.t += ms; };
  const engine = (opts = {}) => {
    const target = PG ? `${PG}?options=-csearch_path%3D${ns}&application_name=${ns}` : join(dir, 'j.db');
    const e = openEngine(target, { now: () => clock.t, backoffMs: 1, ...opts, ...(PG && { leaseMs: opts.leaseMs ? 400 : 10_000 }) });
    open.push(e); return e;
  };
  return { pass, engine, ready: async () => { if (!PG) return; const { default: pg } = await import('pg'); const c = new pg.Client(PG); await c.connect(); await c.query(`CREATE SCHEMA IF NOT EXISTS ${ns}`); await c.end(); } };
}
const drain = async (e) => { while (await e.tick()); };
const die = () => { throw Object.assign(new Error('power cut'), { crash: true }); };

test('finished work is not done again after a restart', async (t) => {
  const { engine, pass, ready } = world(t); await ready();
  let models = 0, sends = 0;
  const tools = { send: { idempotent: true, run: async () => ++sends } };
  const workflows = { w: async (c) => { const a = await c.step('model', () => ++models); await c.call('send', {}); await c.sleep(PG ? 300 : 5000); return a; } };
  let e = engine({ tools, workflows });
  await e.start('w', {}, { id: 'r' });
  await drain(e);
  assert.equal((await e.get('r')).status, 'sleeping');
  e = engine({ tools, workflows });
  await pass(PG ? 400 : 6000);
  await drain(e);
  assert.deepEqual([(await e.get('r')).status, (await e.get('r')).result, models, sends], ['done', 1, 1, 1]);
});

test('waits for a person, and the answer is kept even if it arrives early', async (t) => {
  const { engine, ready } = world(t); await ready();
  const e = engine({ workflows: { w: async (c) => (await c.waitFor('approval')).ok } });
  await e.start('w', {}, { id: 'late' }); await drain(e);
  assert.equal((await e.get('late')).status, 'waiting');
  await e.signal('late', 'approval', { ok: true });
  await e.start('w', {}, { id: 'early' }); await e.signal('early', 'approval', { ok: false });
  await drain(e);
  assert.deepEqual([(await e.get('late')).result, (await e.get('early')).result], [true, false]);
});

// The process dies after the other side acted but before we could write that down.
for (const [kind, extra, expect] of [
  ['idempotent', { idempotent: true }, { status: 'done', effects: 1 }],
  ['checkable', { check: async () => ({ happened: true, result: 'found' }) }, { status: 'done', effects: 1 }],
  ['blind', {}, { status: 'blocked', effects: 1 }],
]) {
  test(`crash just after a ${kind} action: no second effect`, async (t) => {
    const { engine, pass, ready } = world(t); await ready();
    const seen = new Set(); let effects = 0, armed = true;
    const tools = { pay: { ...extra, run: async (_, { key }) => { if (!(extra.idempotent && seen.has(key))) effects++; seen.add(key); if (armed) { armed = false; await new Promise(() => {}); } return 'paid'; } } };
    const workflows = { w: async (c) => c.call('pay', { amount: 5 }) };
    const first = engine({ tools, workflows, leaseMs: 60_000, beatMs: 1e9 });  // no heartbeat, as if dead
    await first.start('w', {}, { id: 'r' });
    void first.tick();                       // hangs forever, like a killed process
    while (armed) await new Promise((r) => setTimeout(r, 5));
    const second = engine({ tools, workflows, leaseMs: 60_000 });
    assert.equal(await second.tick(), false, 'the lease is still held');
    await pass(PG ? 600 : 61_000);
    await drain(second);
    assert.deepEqual([(await second.get('r')).status, effects], [expect.status, expect.effects]);
  });
}

test('a person settles a blocked action either way', async (t) => {
  const { engine, ready } = world(t); await ready();
  let calls = 0;
  const e = engine({ maxAttempts: 9, tools: { sms: { run: async () => { calls++; if (calls % 2) throw new Error('timeout'); return 'sent'; } } }, workflows: { w: async (c) => c.call('sms', {}) } });
  await e.start('w', {}, { id: 'a' }); await drain(e);
  assert.equal((await e.get('a')).status, 'blocked');
  await e.resolve('a', { happened: true, result: 'seen on the phone' }); await drain(e);
  assert.deepEqual([(await e.get('a')).result, calls], ['seen on the phone', 1]);
  await e.start('w', {}, { id: 'b' }); calls = 0; await drain(e);
  await e.resolve('b', { happened: false }); await drain(e);
  assert.deepEqual([(await e.get('b')).result, calls], ['sent', 2]);
});

test('a definite refusal reaches the workflow and is remembered', async (t) => {
  const { engine, ready } = world(t); await ready();
  let calls = 0;
  const e = engine({ tools: { pay: { run: async () => { calls++; throw new Rejected('no funds'); } } }, workflows: { w: async (c) => { try { await c.call('pay', {}); } catch (x) { await c.waitFor('go'); return x.message; } } } });
  await e.start('w', {}, { id: 'r' }); await drain(e); await e.signal('r', 'go', 1); await drain(e);
  assert.deepEqual([(await e.get('r')).result, calls], ['no funds', 1]);
});

test('changed code is stopped, not guessed at', async (t) => {
  const { engine, ready } = world(t); await ready();
  const a = engine({ workflows: { w: async (c) => { await c.step('one', () => 1); await c.waitFor('x'); } } });
  await a.start('w', {}, { id: 'r' }); await drain(a); await a.signal('r', 'x', 1);
  const b = engine({ workflows: { w: async (c) => { try { await c.step('two', () => 2); } catch {} return 'carried on'; } } });
  await drain(b);
  assert.equal((await b.get('r')).status, 'blocked');
  assert.match((await b.get('r')).error, /workflow changed/);
});

test('a worker that lost its lease cannot write over the new one', async (t) => {
  const { engine, pass, ready } = world(t); await ready();
  let release; const gate = new Promise((r) => (release = r)); let n = 0;
  const workflows = { w: async (c) => c.step('s', async () => { const me = ++n; if (me === 1) await gate; return me; }) };
  const slow = engine({ workflows, leaseMs: 60_000, beatMs: 1e9 }), fast = engine({ workflows, leaseMs: 60_000 });
  await slow.start('w', {}, { id: 'r' });
  const stale = slow.tick();
  while (n === 0) await new Promise((r) => setTimeout(r, 5));
  await pass(PG ? 600 : 61_000);
  await drain(fast);
  release(); await stale;
  assert.deepEqual([(await fast.get('r')).status, (await fast.get('r')).result], ['done', 2]);
});

test('starting the same run twice is one run', async (t) => {
  const { engine, ready } = world(t); await ready();
  const e = engine({ workflows: { w: async () => 1 } });
  assert.equal(await e.start('w', { a: 1 }, { id: 'x' }), await e.start('w', { a: 1 }, { id: 'x' }));
  await assert.rejects(e.start('w', { a: 2 }, { id: 'x' }), /different input/);
});
