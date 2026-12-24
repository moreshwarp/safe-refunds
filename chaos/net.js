// A bad network: a TCP proxy that cuts connections mid-conversation and now and then goes dark.
import { createServer, connect } from 'node:net';

export async function badNetwork(port, { cut = 0, darkEvery = 0, darkMs = 0 } = {}) {
  const live = new Set(), stats = { cuts: 0, outages: 0 };
  let dark = false;
  const server = createServer((a) => {
    if (dark) return a.destroy();
    const b = connect(port, '127.0.0.1');
    const drop = () => { a.destroy(); b.destroy(); live.delete(drop); };
    live.add(drop);
    for (const [from, to] of [[a, b], [b, a]]) {
      from.on('data', (d) => { if (Math.random() < cut) { stats.cuts++; return drop(); } to.write(d); });
      from.on('error', drop); from.on('close', drop);
    }
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const timer = darkEvery && setInterval(() => { dark = true; stats.outages++; live.forEach((d) => d()); setTimeout(() => (dark = false), darkMs); }, darkEvery);
  return { port: server.address().port, stats, close: () => { clearInterval(timer); live.forEach((d) => d()); server.close(); } };
}
