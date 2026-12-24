// The screen: a small web server over one engine. It can release payments, so every API call needs the key.
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { Conflict } from './engine.js';

const FILES = { '/': ['index.html', 'text/html'], '/app.js': ['app.js', 'text/javascript'], '/style.css': ['style.css', 'text/css'], '/font.woff2': ['font.woff2', 'font/woff2'] };
const digest = (s) => createHash('sha256').update(s).digest();

export function serveScreen(engine, { port = 4300, host = '127.0.0.1', key = randomBytes(18).toString('base64url'), api, who } = {}) {
  const good = digest(`Bearer ${key}`);
  const server = createServer(async (req, res) => {
    const send = (code, body, type = 'application/json') => {
      res.writeHead(code, { 'content-type': `${type}; charset=utf-8`, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer',
        'content-security-policy': "default-src 'self'; frame-ancestors 'none'" });
      res.end(type === 'application/json' ? JSON.stringify(body) : body);
    };
    try {
      const path = req.url.split('?')[0];
      if (req.method === 'GET' && FILES[path]) return send(200, await readFile(new URL(`../web/${FILES[path][0]}`, import.meta.url)), FILES[path][1]);
      // A service built on the engine adds its own routes here, with its own keys.
      if (api && (path === '/health' || path.startsWith('/v1/') || path.startsWith('/webhooks/'))) return await api(req, path, send);
      if (!path.startsWith('/api/')) return send(404, { error: 'Not found' });
      // With `who`, each person has their own key and the server, not the browser, says who answered.
      const person = who ? who(req.headers.authorization ?? '') : timingSafeEqual(digest(req.headers.authorization ?? ''), good) ? '' : null;
      if (person === null) return send(401, { error: 'This screen needs its key. Open the link the server printed.' });

      const [, , what, rawId, action] = path.split('/');
      if (req.method === 'GET' && what === 'runs' && !rawId) return send(200, { runs: await engine.runs(), counts: await engine.counts() });
      const id = rawId && decodeURIComponent(rawId);
      if (req.method === 'GET' && what === 'runs') { const run = await engine.get(id); return run ? send(200, run) : send(404, { error: 'No such job' }); }
      if (req.method === 'POST' && what === 'runs') {
        let text = '';
        for await (const chunk of req) if ((text += chunk).length > 10_000) return send(413, { error: 'Too large' });
        let body;
        try { body = JSON.parse(text); } catch { return send(400, { error: 'Not JSON' }); }
        const by = person || String(body?.by || 'screen').slice(0, 60);
        if (action === 'resolve' && Number.isInteger(body?.seq)) await engine.resolve(id, { happened: body.happened, seq: body.seq, by });
        else if (action === 'approve' && typeof body?.yes === 'boolean' && typeof body?.name === 'string') await engine.signal(id, body.name, { yes: body.yes }, { onlyIfWaiting: true, by });
        else return send(400, { error: 'Unknown request' });
        return send(200, { ok: true });
      }
      send(404, { error: 'Not found' });
    } catch (e) {
      if (e instanceof Conflict) return send(409, { error: 'This job has moved on. The screen is now up to date.' });
      console.error(e);
      send(500, { error: 'Could not do that. Try again.' });
    }
  });
  return new Promise((ok, fail) => { server.once('error', fail); server.listen(port, host, () => ok({ server, key, port: server.address().port, close: () => new Promise((r) => { server.closeAllConnections(); server.close(r); }) })); });
}
