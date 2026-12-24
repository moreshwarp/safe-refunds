// Builds one self-contained page. The jobs come from a real engine run; taps in the page are imitated, since there is no server.
import { readFileSync, writeFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openEngine } from '../src/engine.js';
import { office, fill } from '../examples/office.js';

const dir = mkdtempSync(join(tmpdir(), 'agent-demo-'));
const engine = openEngine(join(dir, 'j.db'), office);
await fill(engine);
while (await engine.tick());
const runs = await engine.runs(), full = {};
for (const r of runs) full[r.id] = await engine.get(r.id);
await engine.close();
rmSync(dir, { recursive: true, force: true });

function demoApi(runs, full) {
  const copy = (x) => JSON.parse(JSON.stringify(x));
  const set = (id, status) => { full[id].status = status; full[id].error = null; Object.assign(runs.find((r) => r.id === id), { status, waitingFor: null }); };
  const call = (run, name, args, state) => run.history.push({ seq: run.history.length, kind: 'call', name, args, state, attempts: 1, result: null });
  const later = (fn) => setTimeout(fn, 1200);
  const finish = (id) => later(() => { const run = full[id]; if (!run.history.some((h) => h.name === 'receipt')) call(run, 'receipt', { to: run.input.to }, 'done'); set(id, 'done'); });
  return {
    runs: async () => copy({ runs, counts: runs.reduce((c, r) => ({ ...c, [r.status]: (c[r.status] ?? 0) + 1 }), {}) }),
    run: async (id) => copy(full[id]),
    resolve: async (id, { happened, seq }) => {
      const step = full[id].history.find((h) => h.seq === seq);
      full[id].decisions.push({ seq, answer: happened, who: 'You', at: Date.now() });
      set(id, 'ready');
      if (happened) { step.state = 'done'; finish(id); } else later(() => { step.state = 'done'; step.attempts++; finish(id); });
    },
    approve: async (id, { yes }) => {
      const run = full[id], wait = run.history.find((h) => h.kind === 'signal' && h.state === 'intent');
      wait.state = 'done'; wait.result = { yes };
      set(id, 'ready');
      later(() => {
        if (!yes) return set(id, 'done');
        call(run, 'payment', { amount: run.input.amount, to: run.input.to }, 'done'); finish(id);
      });
    },
  };
}

const web = (f) => readFileSync(new URL(`../web/${f}`, import.meta.url));
const css = web('style.css').toString().replace('url(font.woff2)', `url(data:font/woff2;base64,${web('font.woff2').toString('base64')})`);
const json = (x) => JSON.stringify(x).replace(/</g, '\\u003c');
const page = web('index.html').toString()
  .replace('<link rel="stylesheet" href="style.css">', () => `<style>${css}</style>`)
  .replace('<script src="app.js" type="module"></script>', () => `<script>window.agentDemo = (${demoApi})(${json(runs)}, ${json(full)});</script>\n<script type="module">${web('app.js')}</script>`);
mkdirSync(new URL('../dist/', import.meta.url), { recursive: true });
writeFileSync(new URL('../dist/demo.html', import.meta.url), page);
console.log(`dist/demo.html, ${(page.length / 1024).toFixed(0)} KB, ${runs.length} jobs`);
