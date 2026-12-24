// Run many agent jobs while killing workers, then count what really happened outside.
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openEngine } from '../src/engine.js';
import { startBank } from './bank.js';
import { agent } from './agent.js';
import { badNetwork } from './net.js';

// With AGENT_PG set: a shared Postgres, more workers, and a bad network on both sides.
const PG = process.env.AGENT_PG;

const JOBS = Number(process.env.JOBS || 300), RATE = Number(process.env.RATE || 0.05), WORKERS = PG ? 6 : 4;
const dir = mkdtempSync(join(tmpdir(), 'agent-chaos-'));
const script = (f) => fileURLToPath(new URL(f, import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tally = (bank) => Object.fromEntries(Object.entries(bank.done).map(([k, m]) => [k, { done: m.size, repeated: [...m.values()].filter((n) => n > 1).length }]));

// 1. The simple script.
const bank1 = await startBank();
let naiveCrashes = 0;
for (;;) {
  const code = await new Promise((r) => spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script('naive.js'), join(dir, 'naive.log'), bank1.url, String(RATE), String(JOBS)], { stdio: ['ignore', 'ignore', 'inherit'] }).on('exit', (c, s) => r(s ?? c)));
  if (code === 0) break;
  if (code !== 'SIGKILL') throw new Error(`naive script failed: ${code}`);
  naiveCrashes++;
}
const naive = tally(bank1); bank1.close();

// 2. The same jobs on Agent Engine.
const bank = await startBank();
let db = join(dir, 'journal.db'), workerDb = db, workerBank = bank.url, dbNet, bankNet;
if (PG) {
  const ns = `chaos_${process.pid}`;
  const { default: pg } = await import('pg');
  const c = new pg.Client(PG); await c.connect(); await c.query(`CREATE SCHEMA ${ns}`); await c.end();
  db = `${PG}?options=-csearch_path%3D${ns}`;
  const real = new URL(db);
  dbNet = await badNetwork(Number(real.port || 5432), { cut: 0.002, darkEvery: 4000, darkMs: 600 });
  bankNet = await badNetwork(Number(new URL(bank.url).port), { cut: 0.04 });
  real.port = dbNet.port; workerDb = real.href; workerBank = `http://127.0.0.1:${bankNet.port}`;
}
const engine = openEngine(db, agent(bank.url));
for (let i = 0; i < JOBS; i++) { await engine.start('invoice', { id: String(i) }, { id: `inv-${i}` }); await engine.signal(`inv-${i}`, 'approval', { yes: true }); }
let crashes = 0, asked = 0, running = true;
const workers = new Set();
const launch = () => {
  const w = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script('worker.js'), workerDb, workerBank, String(RATE)], { stdio: ['ignore', 'ignore', 'inherit'] });
  workers.add(w);
  w.on('exit', (code, signal) => { workers.delete(w); if (signal === 'SIGKILL' && running) { crashes++; launch(); } else if (running) throw new Error(`worker stopped: ${code}`); });
};
for (let i = 0; i < WORKERS; i++) launch();
// Also pull the plug from outside, at moments no code chose.
const plug = setInterval(() => { const all = [...workers]; all[Math.floor(Math.random() * all.length)]?.kill('SIGKILL'); }, 400);
const began = Date.now();
while ((await engine.list('done')).length < JOBS) {
  if (Date.now() - began > 400_000) throw new Error(`stuck: ${(await engine.list('done')).length}/${JOBS} done, ${(await engine.list('failed')).length} failed`);
  // The human: looks at the other side, then answers.
  for (const r of await engine.list('blocked')) {
    const step = (await engine.get(r.id)).history.find((h) => h.state === 'intent');
    if (!step) continue;
    asked++; await engine.resolve(r.id, { happened: bank.done[step.name].has(r.id.slice(4)) });
  }
  await sleep(100);
}
running = false; clearInterval(plug); workers.forEach((w) => w.kill('SIGKILL'));
const durable = tally(bank);
await engine.close(); dbNet?.close(); bankNet?.close(); bank.close(); rmSync(dir, { recursive: true, force: true });

console.log(`${JOBS} invoice jobs on ${PG ? 'Postgres' : 'SQLite'}, ${WORKERS} workers killed with SIGKILL\n`);
if (PG) console.log(`Network: ${dbNet.stats.cuts} database cuts, ${dbNet.stats.outages} database outages, ${bankNet.stats.cuts} bank cuts`);
console.log(`Simple script  (${naiveCrashes} kills)`); console.table(naive);
console.log(`Agent Engine          (${crashes} kills, a person asked ${asked} times, ${Math.round((Date.now() - began) / 1000)} s)`); console.table(durable);
const clean = Object.values(durable).every((v) => v.done === JOBS && v.repeated === 0);
console.log(clean ? 'PASS: every action happened exactly once' : 'FAIL');
process.exit(clean ? 0 : 1);
