// Kills the real service process while a refund is in flight, starts it again, and counts refunds.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const API = 'a'.repeat(30);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

for (const [name, refundedBeforeKill] of [['after Razorpay refunded', true], ['before Razorpay refunded', false]]) {
  test(`killed ${name}: exactly one refund`, { timeout: 60000 }, async () => {
    const made = [];
    let child, first = true;
    const bank = createServer(async (req, res) => {
      let text = ''; for await (const c of req) text += c;
      const json = (b) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
      if (req.method === 'GET') return json({ items: made });
      const hit = first; first = false;
      if (!hit || refundedBeforeKill) made.push({ id: 'rfnd_' + made.length, status: 'processed', ...JSON.parse(text) });
      if (hit) return child.kill('SIGKILL');
      json(made.at(-1));
    });
    await new Promise((r) => bank.listen(0, '127.0.0.1', r));
    const db = join(mkdtempSync(join(tmpdir(), 'kill-')), 'r.db');
    const start = () => new Promise((ok) => {
      const code = `import { startService } from ${JSON.stringify(new URL('../refunds/service.js', import.meta.url).href)};
        const s = await startService(process.env, { port: 0, base: process.env.BANK }); console.log(s.port);`;
      child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], {
        env: { ...process.env, RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'y', API_KEY: API, ADMIN_KEY: 'b'.repeat(30), DATABASE_URL: db, BANK: `http://127.0.0.1:${bank.address().port}` },
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      child.stdout.once('data', (d) => ok(`http://127.0.0.1:${String(d).trim()}/v1/refunds`));
    });
    const auth = { authorization: `Bearer ${API}` };
    let url = await start();
    const died = new Promise((r) => child.once('exit', r));
    await fetch(url, { method: 'POST', headers: auth, body: JSON.stringify({ payment_id: 'pay_abc', amount: 5000, reference: 'order-9' }) }).catch(() => {});
    await died;
    url = await start();
    let state;
    for (let i = 0; i < 400 && state !== 'sent_to_razorpay'; i++) { await sleep(100); state = (await (await fetch(`${url}/order-9`, { headers: auth })).json()).state; }
    child.kill(); bank.close();
    assert.equal(state, 'sent_to_razorpay');
    assert.equal(made.length, 1);
  });
}
