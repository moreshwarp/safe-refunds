// A stand-in Razorpay for demo mode. It keeps refunds in memory and moves no money.
import { createServer } from 'node:http';

export async function demoRazorpay() {
  const made = [];
  const server = createServer(async (req, res) => {
    let text = '';
    for await (const c of req) text += c;
    const json = (b) => { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(b)); };
    const payment = req.url.split('/')[3];
    if (req.method === 'GET') return json({ items: made.filter((r) => r.payment_id === payment) });
    made.push({ id: `rfnd_demo${made.length + 1}`, status: 'processed', payment_id: payment, ...JSON.parse(text) });
    json(made.at(-1));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  server.unref();
  return { base: `http://127.0.0.1:${server.address().port}`, close: () => server.close() };
}
