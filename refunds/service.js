// Safe refunds over Razorpay: your app or agent asks, the refund is created once, and you can check it.
import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { openEngine, Rejected } from '../src/engine.js';
import { serveScreen } from '../src/screen.js';
import { demoRazorpay } from './demo.js';

const digest = (s) => createHash('sha256').update(s).digest();

export async function startService(env = process.env, { port = Number(env.PORT ?? 4400), host = env.HOST ?? '127.0.0.1', base = 'https://api.razorpay.com' } = {}) {
  // Demo mode replaces both the Razorpay address and any keys, so it can never reach the real one.
  const demo = env.DEMO === 'yes' ? await demoRazorpay() : null;
  if (demo) { base = demo.base; env = { ...env, RAZORPAY_KEY_ID: 'rzp_test_demo', RAZORPAY_KEY_SECRET: 'demo' }; }
  const { RAZORPAY_KEY_ID: id, RAZORPAY_KEY_SECRET: secret, API_KEY, ADMIN_KEY } = env;
  if (!id || !secret) throw new Error('Set RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET');
  if (!id.startsWith('rzp_test_') && env.ALLOW_LIVE !== 'yes') throw new Error('This is not a Razorpay test key. Live money stays off unless ALLOW_LIVE=yes.');
  if (!(API_KEY?.length >= 24) || !(ADMIN_KEY?.length >= 24) || API_KEY === ADMIN_KEY) throw new Error('Set API_KEY and ADMIN_KEY: two different secrets of 24 characters or more');
  const limit = Number(env.APPROVAL_OVER_PAISE ?? 100000);
  if (!Number.isInteger(limit) || limit < 0) throw new Error('APPROVAL_OVER_PAISE must be a whole number');

  // APPROVERS="asha:long-secret,ravi:another-secret" gives each person their own key.
  const people = [['admin', ADMIN_KEY], ...String(env.APPROVERS ?? '').split(',').filter(Boolean).map((p) => p.trim().split(':'))];
  for (const [name, key] of people) if (!/^[A-Za-z0-9 _.-]{1,40}$/.test(name) || !(key?.length >= 24) || key === API_KEY) throw new Error('Each approver needs a plain name and their own secret of 24 characters or more');
  if (new Set(people.map((p) => p[1])).size !== people.length) throw new Error('Each approver needs a different secret');
  const who = (header) => people.find(([, key]) => timingSafeEqual(digest(header), digest(`Bearer ${key}`)))?.[0] ?? null;

  const daily = Number(env.DAILY_LIMIT_PAISE ?? 5000000);
  if (!Number.isInteger(daily) || daily < 100) throw new Error('DAILY_LIMIT_PAISE must be a whole number, 100 or more');
  const hookSecret = env.RAZORPAY_WEBHOOK_SECRET;
  // Days are counted in India time.
  const day = (t) => new Date(Number(t) + 330 * 60000).toISOString().slice(0, 10);
  // New requests are taken one at a time, so two cannot both squeeze under the daily limit.
  let queue = Promise.resolve();
  const oneAtATime = (fn) => (queue = queue.then(fn, fn));

  async function razorpay(method, path, body, headers = {}) {
    const res = await fetch(base + path, {
      method, signal: AbortSignal.timeout(15000),
      headers: { authorization: 'Basic ' + Buffer.from(`${id}:${secret}`).toString('base64'), 'content-type': 'application/json', ...headers },
      body: body && JSON.stringify(body),
    });
    const data = await res.json();
    if (res.ok) return data;
    const why = data?.error?.description ?? `Razorpay answered ${res.status}`;
    // A clear refusal means nothing happened. Busy, rate limit and server errors mean we do not know.
    if (res.status >= 400 && res.status < 500 && res.status !== 409 && res.status !== 429) throw new Rejected(why);
    throw new Error(why);
  }

  const engine = openEngine(env.DATABASE_URL || 'refunds.db', {
    tools: {
      refund: {
        run: async ({ to, paise, reference }, { key }) => {
          const r = await razorpay('POST', `/v1/payments/${to}/refund`, { amount: paise, receipt: reference, notes: { agent_ref: reference } },
            { 'X-Refund-Idempotency': digest(key).toString('hex').slice(0, 40) });
          return { refund_id: r.id, razorpay_status: r.status };
        },
        // After an interruption, ask Razorpay before doing anything.
        check: async ({ to, reference }) => {
          const list = await razorpay('GET', `/v1/payments/${to}/refunds?count=100`);
          const r = list.items.find((x) => x.notes?.agent_ref === reference);
          return r ? { happened: true, result: { refund_id: r.id, razorpay_status: r.status } } : { happened: false };
        },
      },
    },
    workflows: {
      refund: async (ctx, job) => {
        if (job.paise > limit && !(await ctx.waitFor('approval')).yes) return { declined: true };
        return ctx.call('refund', { amount: job.amount, to: job.to, paise: job.paise, reference: job.title });
      },
    },
  });

  // What has been asked for today, leaving out anything declined or refused.
  const askedToday = async () => (await engine.runs(100000))
    .filter((r) => day(r.created) === day(Date.now()) && r.status !== 'failed' && !r.result?.declined)
    .reduce((sum, r) => sum + r.input.paise, 0);

  const view = (run) => {
    const state = run.status === 'done' ? (run.result?.declined ? 'declined' : 'sent_to_razorpay')
      : { waiting: 'needs_approval', blocked: 'needs_review', failed: 'refused' }[run.status] ?? 'processing';
    // Razorpay may report later that a refund failed; a failure outranks any other report.
    const reports = run.decisions.filter((d) => d.what === 'razorpay').map((d) => d.answer.status);
    const settled = reports.includes('failed') ? 'failed' : reports.at(-1);
    return { reference: run.id, payment_id: run.input.to, amount: run.input.paise, state: settled === 'failed' ? 'failed_at_razorpay' : state,
      refund: run.result?.refund_id ? { ...run.result, razorpay_status: settled ?? run.result.razorpay_status } : null, error: run.error,
      decided_by: run.decisions.find((d) => d.what === 'approval')?.who ?? null };
  };
  const has = (req, key) => timingSafeEqual(digest(req.headers.authorization ?? ''), digest(`Bearer ${key}`));

  const api = async (req, path, send) => {
    if (path === '/health') return send(200, { ok: true });
    if (req.method === 'POST' && path === '/webhooks/razorpay') {
      if (!hookSecret) return send(404, { error: 'Webhooks are not set up' });
      const parts = [];
      let size = 0;
      for await (const chunk of req) { if ((size += chunk.length) > 100000) return send(413, { error: 'Too large' }); parts.push(chunk); }
      const raw = Buffer.concat(parts);
      const sign = createHmac('sha256', hookSecret).update(raw).digest('hex');
      if (!timingSafeEqual(digest(sign), digest(req.headers['x-razorpay-signature'] ?? ''))) return send(401, { error: 'Bad signature' });
      let event;
      try { event = JSON.parse(raw); } catch { return send(400, { error: 'Not JSON' }); }
      const r = event?.payload?.refund?.entity, ref = r?.notes?.agent_ref;
      const status = { 'refund.processed': 'processed', 'refund.failed': 'failed' }[event?.event];
      const run = status && /^[A-Za-z0-9_-]{1,40}$/.test(ref) ? await engine.get(ref) : null;
      // Razorpay repeats deliveries; record each outcome once. Events for other refunds are accepted and ignored.
      if (run && run.input.to === r.payment_id && !run.decisions.some((d) => d.what === 'razorpay' && d.answer.status === status))
        await engine.signal(ref, 'razorpay', { status, refund_id: r.id }, { by: 'razorpay' });
      return send(200, { ok: true });
    }
    // Reports are for approvers, not for the app that asks for refunds.
    if (req.method === 'GET' && (path === '/v1/refunds.csv' || path === '/v1/usage')) {
      if (!who(req.headers.authorization ?? '')) return send(401, { error: 'Use an approver key' });
      const month = new URL(req.url, 'http://x').searchParams.get('month') ?? day(Date.now()).slice(0, 7);
      if (!/^\d{4}-\d{2}$/.test(month)) return send(400, { error: 'month looks like 2026-12' });
      const rows = [];
      for (const r of await engine.runs(100000)) if (day(r.created).startsWith(month)) rows.push({ date: day(r.created), ...view(await engine.get(r.id)) });
      if (path === '/v1/usage') {
        const sent = rows.filter((r) => r.state === 'sent_to_razorpay');
        return send(200, { month, requests: rows.length, refunds_sent: sent.length, amount_paise: sent.reduce((n, r) => n + r.amount, 0) });
      }
      // Quoted, and never starting like a formula, so a spreadsheet treats every cell as text.
      const cell = (v) => `"${String(v ?? '').replace(/^[=+\-@]/, "'$&").replace(/"/g, '""')}"`;
      const head = ['date', 'reference', 'payment_id', 'amount_paise', 'state', 'refund_id', 'decided_by', 'error'];
      const lines = rows.map((r) => [r.date, r.reference, r.payment_id, r.amount, r.state, r.refund?.refund_id, r.decided_by, r.error].map(cell).join(','));
      return send(200, [head.join(','), ...lines].join('\n') + '\n', 'text/csv');
    }
    if (!has(req, API_KEY)) return send(401, { error: 'Wrong or missing API key' });
    if (req.method === 'GET' && path === '/v1/refunds') {
      const list = [];
      for (const r of await engine.runs(50)) list.push(view(await engine.get(r.id)));
      return send(200, { refunds: list });
    }
    const one = path.match(/^\/v1\/refunds\/([A-Za-z0-9_-]{1,40})$/);
    if (req.method === 'GET' && one) { const run = await engine.get(one[1]); return run ? send(200, view(run)) : send(404, { error: 'No such refund' }); }
    if (req.method !== 'POST' || path !== '/v1/refunds') return send(404, { error: 'Not found' });
    let text = '';
    for await (const chunk of req) if ((text += chunk).length > 4000) return send(413, { error: 'Too large' });
    let b;
    try { b = JSON.parse(text); } catch { return send(400, { error: 'Not JSON' }); }
    if (!/^pay_[A-Za-z0-9]{1,40}$/.test(b?.payment_id) || !/^[A-Za-z0-9_-]{1,40}$/.test(b?.reference) || !Number.isInteger(b?.amount) || b.amount < 100)
      return send(400, { error: 'Send payment_id (pay_...), amount in paise (100 or more) and reference (your own unique id)' });
    return oneAtATime(async () => {
      if (!(await engine.get(b.reference)) && (await askedToday()) + b.amount > daily)
        return send(429, { error: 'Daily refund limit reached. Try tomorrow or raise the limit.' });
      try {
        await engine.start('refund', { title: b.reference, to: b.payment_id, amount: b.amount / 100, paise: b.amount }, { id: b.reference });
      } catch (e) {
        if (/already exists/.test(e.message)) return send(409, { error: 'This reference was already used for a different refund' });
        throw e;
      }
      send(202, view(await engine.get(b.reference)));
    });
  };

  const screen = await serveScreen(engine, { port, host, key: ADMIN_KEY, api, who });
  let on = true;
  const loop = (async () => {
    while (on) {
      let worked = false;
      try { worked = await engine.tick(); } catch (e) { console.error(e.message); }
      if (!worked) await new Promise((r) => setTimeout(r, 200));
    }
  })();
  // Something to look at on a fresh demo: one refund that goes through and two that wait.
  if (demo) for (const [reference, rupees] of [['order-1041', 450], ['order-1042', 2500], ['order-1043', 7800]])
    await engine.start('refund', { title: reference, to: `pay_demo${reference.slice(-4)}`, amount: rupees, paise: rupees * 100 }, { id: reference }).catch(() => {});

  return { port: screen.port, engine, close: async () => { on = false; await loop; await screen.close(); await engine.close(); demo?.close(); } };
}
