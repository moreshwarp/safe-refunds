// The real service against a stand-in Razorpay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createHmac } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../refunds/service.js';

const API = 'a'.repeat(30), ADMIN = 'b'.repeat(30);
// With AGENT_PG set, every test gets its own Postgres database.
let n = 0;
async function database() {
  if (!process.env.AGENT_PG) return join(mkdtempSync(join(tmpdir(), 'r-')), 'r.db');
  const { default: pg } = await import('pg');
  const name = `refunds_${process.pid}_${Date.now()}_${n++}`;
  const admin = new pg.Client({ connectionString: process.env.AGENT_PG }); await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const url = new URL(process.env.AGENT_PG); url.pathname = name; return url.href;
}
const env = async () => ({ RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'y', API_KEY: API, ADMIN_KEY: ADMIN, DAILY_LIMIT_PAISE: '100000000', DATABASE_URL: await database() });

async function setup(mode) {
  const made = [];
  let calls = 0;
  const bank = createServer(async (req, res) => {
    let text = ''; for await (const c of req) text += c;
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET') return json(200, { items: made });
    if (mode === 'refuse') return json(400, { error: { description: 'Already fully refunded' } });
    calls++;
    if (mode === 'busy' && calls === 1) return json(429, { error: { description: 'Slow down' } });
    made.push({ id: 'rfnd_' + made.length, status: 'processed', ...JSON.parse(text) });
    if (mode === 'lost') return req.socket.destroy();   // refunded, but the answer never arrives
    if (mode === 'error500') return json(500, { error: { description: 'Server error' } });
    if (mode === 'garbage') { res.writeHead(502); return res.end('<html>bad gateway</html>'); }
    json(200, made.at(-1));
  });
  await new Promise((r) => bank.listen(0, '127.0.0.1', r));
  const s = await startService(await env(), { port: 0, base: `http://127.0.0.1:${bank.address().port}` });
  const call = async (path, body, key = API) => {
    const r = await fetch(`http://127.0.0.1:${s.port}${path}`, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${key}` }, body: body && JSON.stringify(body) });
    return { code: r.status, ...(await r.json()) };
  };
  const until = async (ref, state) => {
    for (let i = 0; i < 200; i++) { const r = await call(`/v1/refunds/${ref}`); if (r.state === state) return r; await new Promise((x) => setTimeout(x, 25)); }
    throw new Error('never reached ' + state);
  };
  return { made, call, until, close: async () => { await s.close(); bank.close(); } };
}
const ask = (over = {}) => ({ payment_id: 'pay_abc123', amount: 50000, reference: 'order-1', ...over });
const run = (name, mode, body) => test(`refunds: ${name}`, async () => { const t = await setup(mode); try { await body(t); } finally { await t.close(); } });

run('the same request five times makes one refund', '', async (t) => {
  await Promise.all([1, 2, 3, 4, 5].map(() => t.call('/v1/refunds', ask())));
  assert.equal((await t.until('order-1', 'sent_to_razorpay')).refund.refund_id, 'rfnd_0');
  assert.equal(t.made.length, 1);
});
run('a lost reply is checked, not repeated', 'lost', async (t) => {
  await t.call('/v1/refunds', ask());
  await t.until('order-1', 'sent_to_razorpay');
  assert.equal(t.made.length, 1);
});
run('a refusal is reported', 'refuse', async (t) => {
  await t.call('/v1/refunds', ask());
  assert.match((await t.until('order-1', 'refused')).error, /fully refunded/);
});
run('a large refund waits for the admin, not the app', '', async (t) => {
  await t.call('/v1/refunds', ask({ amount: 500000 }));
  await t.until('order-1', 'needs_approval');
  const approve = { name: 'approval', yes: true };
  assert.equal((await t.call('/api/runs/order-1/approve', approve, API)).code, 401);
  assert.equal(t.made.length, 0);
  assert.equal((await t.call('/api/runs/order-1/approve', approve, ADMIN)).code, 200);
  await t.until('order-1', 'sent_to_razorpay');
  assert.equal(t.made.length, 1);
});
run('reused reference, bad input and wrong key are turned away', '', async (t) => {
  await t.call('/v1/refunds', ask());
  assert.equal((await t.call('/v1/refunds', ask({ amount: 60000 }))).code, 409);
  assert.equal((await t.call('/v1/refunds', ask({ payment_id: '../x', reference: 'z' }))).code, 400);
  assert.equal((await t.call('/v1/refunds', ask(), 'nope')).code, 401);
});
test('refunds: live keys and weak secrets are refused', async () => {
  await assert.rejects(startService({ ...(await env()), RAZORPAY_KEY_ID: 'rzp_live_x' }, { port: 0 }), /test key/);
  await assert.rejects(startService({ ...(await env()), ADMIN_KEY: API }, { port: 0 }), /different/);
});

run('a declined refund never reaches Razorpay', '', async (t) => {
  await t.call('/v1/refunds', ask({ amount: 500000 }));
  await t.until('order-1', 'needs_approval');
  await t.call('/api/runs/order-1/approve', { name: 'approval', yes: false }, ADMIN);
  await t.until('order-1', 'declined');
  assert.equal(t.made.length, 0);
});
run('the limit itself needs no approval', '', async (t) => {
  await t.call('/v1/refunds', ask({ amount: 100000 }));
  await t.until('order-1', 'sent_to_razorpay');
});
for (const [name, mode] of [['rate limit is retried', 'busy'], ['a server error after refunding is checked', 'error500'], ['an unreadable reply after refunding is checked', 'garbage']])
  run(name, mode, async (t) => {
    await t.call('/v1/refunds', ask());
    await t.until('order-1', 'sent_to_razorpay');
    assert.equal(t.made.length, 1);
  });
run('200 refunds, each asked for twice, make 200', '', async (t) => {
  const refs = Array.from({ length: 200 }, (_, i) => `bulk-${i}`);
  await Promise.all([...refs, ...refs].map((reference) => t.call('/v1/refunds', ask({ reference }))));
  for (const ref of refs) await t.until(ref, 'sent_to_razorpay');
  assert.equal(t.made.length, 200);
  assert.equal(new Set(t.made.map((r) => r.receipt)).size, 200);
});

test('refunds: each approver is recorded by their own name, whatever the browser claims', async () => {
  const asha = 'c'.repeat(30);
  const s = await startService({ ...(await env()), DEMO: 'yes', APPROVERS: `asha:${asha}` }, { port: 0 });
  const url = `http://127.0.0.1:${s.port}`, h = (k) => ({ authorization: `Bearer ${k}` });
  for (let i = 0; i < 200; i++) { if ((await (await fetch(`${url}/v1/refunds/order-1042`, { headers: h(API) })).json()).state === 'needs_approval') break; await new Promise((r) => setTimeout(r, 25)); }
  await fetch(`${url}/api/runs/order-1042/approve`, { method: 'POST', headers: h(asha), body: JSON.stringify({ name: 'approval', yes: true, by: 'the boss' }) });
  assert.equal((await (await fetch(`${url}/v1/refunds/order-1042`, { headers: h(API) })).json()).decided_by, 'asha');
  await s.close();
  await assert.rejects(startService({ ...(await env()), APPROVERS: 'x:short' }, { port: 0 }), /approver/);
});

test('refunds: the daily limit holds even when requests arrive together', async () => {
  const s = await startService({ ...(await env()), DEMO: 'yes', DAILY_LIMIT_PAISE: '1200000' }, { port: 0 });
  // The demo already asked for 1,075,000 paise today, so only two more of 60,000 fit.
  const codes = await Promise.all([1, 2, 3, 4, 5].map(async (i) => (await fetch(`http://127.0.0.1:${s.port}/v1/refunds`, { method: 'POST', headers: { authorization: `Bearer ${API}` }, body: JSON.stringify(ask({ reference: `d${i}`, amount: 60000 })) })).status));
  assert.deepEqual(codes.sort(), [202, 202, 429, 429, 429]);
  await s.close();
});
test('refunds: only a signed Razorpay webhook changes the status, once', async () => {
  const s = await startService({ ...(await env()), DEMO: 'yes', RAZORPAY_WEBHOOK_SECRET: 'hook-secret' }, { port: 0 });
  const url = `http://127.0.0.1:${s.port}`;
  const get = async () => (await fetch(`${url}/v1/refunds/order-1041`, { headers: { authorization: `Bearer ${API}` } })).json();
  for (let i = 0; i < 200; i++) { if ((await get()).state === 'sent_to_razorpay') break; await new Promise((r) => setTimeout(r, 25)); }
  const body = JSON.stringify({ event: 'refund.failed', payload: { refund: { entity: { id: 'rfnd_1', payment_id: 'pay_demo1041', notes: { agent_ref: 'order-1041' } } } } });
  const post = async (sig) => (await fetch(`${url}/webhooks/razorpay`, { method: 'POST', headers: { 'x-razorpay-signature': sig }, body })).status;
  assert.equal(await post('forged'), 401);
  assert.equal((await get()).state, 'sent_to_razorpay');
  const good = createHmac('sha256', 'hook-secret').update(body).digest('hex');
  assert.equal(await post(good), 200);
  assert.equal(await post(good), 200);
  assert.equal((await get()).state, 'failed_at_razorpay');
  assert.equal((await s.engine.get('order-1041')).decisions.length, 1);
  await s.close();
});

test('refunds: monthly usage and CSV are for approvers only', async () => {
  const s = await startService({ ...(await env()), DEMO: 'yes' }, { port: 0 });
  const url = `http://127.0.0.1:${s.port}`, h = (k) => ({ authorization: `Bearer ${k}` });
  for (let i = 0; i < 200; i++) { if ((await (await fetch(`${url}/v1/refunds/order-1041`, { headers: h(API) })).json()).state === 'sent_to_razorpay') break; await new Promise((r) => setTimeout(r, 25)); }
  assert.equal((await fetch(`${url}/v1/usage`, { headers: h(API) })).status, 401);
  const use = await (await fetch(`${url}/v1/usage`, { headers: h(ADMIN) })).json();
  assert.deepEqual([use.requests, use.refunds_sent, use.amount_paise], [3, 1, 45000]);
  const csv = await (await fetch(`${url}/v1/refunds.csv`, { headers: h(ADMIN) })).text();
  assert.equal(csv.trim().split('\n').length, 4);
  assert.match(csv, /"order-1041","pay_demo1041","45000","sent_to_razorpay"/);
  assert.equal((await (await fetch(`${url}/v1/refunds`, { headers: h(API) })).json()).refunds.length, 3);
  await s.close();
});
