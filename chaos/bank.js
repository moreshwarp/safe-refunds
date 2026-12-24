// A stand-in for the outside world. It acts first and answers a little later, so a killed
// caller often cannot know whether its request went through.
import { createServer } from 'node:http';

export async function startBank() {
  const done = { pay: new Map(), transfer: new Map(), sms: new Map() };
  const keys = new Set();
  const count = (kind, id) => done[kind].set(id, (done[kind].get(id) ?? 0) + 1);
  const server = createServer(async (req, res) => {
    let raw = '';
    try { for await (const c of req) raw += c; } catch { return; }
    const url = new URL(req.url, 'http://x'), kind = url.pathname.slice(1);
    if (req.method === 'GET') return res.end(JSON.stringify({ happened: done[kind].has(url.searchParams.get('id')) }));
    if (!raw) return res.end('{}');
    const { id } = JSON.parse(raw), key = req.headers['idempotency-key'];
    // Only the payment service honours idempotency keys, as real services differ.
    if (!(kind === 'pay' && key && keys.has(key))) count(kind, id);
    if (kind === 'pay' && key) keys.add(key);
    setTimeout(() => res.end('{"ok":true}'), 2 + Math.random() * 12);
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${server.address().port}`, done, close: () => { server.closeAllConnections(); server.close(); } };
}
