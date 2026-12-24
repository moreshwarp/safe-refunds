// The real service against a stand-in Razorpay.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../refunds/service.js';

const API = 'a'.repeat(30), ADMIN = 'b'.repeat(30);
const env = () => ({ RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'y', API_KEY: API, ADMIN_KEY: ADMIN, DATABASE_URL: join(mkdtempSync(join(tmpdir(), 'r-')), 'r.db') });

async function setup(mode) {
  const made = [];
  const bank = createServer(async (req, res) => {
    let text = ''; for await (const c of req) text += c;
    const json = (code, body) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)); };
    if (req.method === 'GET') return json(200, { items: made });
    if (mode === 'refuse') return json(400, { error: { description: 'Already fully refunded' } });
    made.push({ id: 'rfnd_' + made.length, status: 'processed', ...JSON.parse(text) });
    if (mode === 'lost') return req.socket.destroy();   // refunded, but the answer never arrives
    json(200, made.at(-1));
  });
  await new Promise((r) => bank.listen(0, '127.0.0.1', r));
  const s = await startService(env(), { port: 0, base: `http://127.0.0.1:${bank.address().port}` });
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
  await assert.rejects(startService({ ...env(), RAZORPAY_KEY_ID: 'rzp_live_x' }, { port: 0 }), /test key/);
  await assert.rejects(startService({ ...env(), ADMIN_KEY: API }, { port: 0 }), /different/);
});
