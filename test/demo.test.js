import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startService } from '../refunds/service.js';

test('demo mode needs no Razorpay keys and ignores live ones', async () => {
  const s = await startService({ DEMO: 'yes', RAZORPAY_KEY_ID: 'rzp_live_x', API_KEY: 'a'.repeat(30), ADMIN_KEY: 'b'.repeat(30), DATABASE_URL: join(mkdtempSync(join(tmpdir(), 'd-')), 'r.db') }, { port: 0 });
  let state;
  for (let i = 0; i < 200 && state !== 'sent_to_razorpay'; i++) {
    await new Promise((r) => setTimeout(r, 25));
    state = (await (await fetch(`http://127.0.0.1:${s.port}/v1/refunds/order-1041`, { headers: { authorization: `Bearer ${'a'.repeat(30)}` } })).json()).state;
  }
  await s.close();
  assert.equal(state, 'sent_to_razorpay');
});
