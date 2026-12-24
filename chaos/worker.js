// A worker that keeps dying, for real: SIGKILL, no cleanup.
import { openEngine } from '../src/engine.js';
import { agent } from './agent.js';

const [db, bank, rate] = process.argv.slice(2);
const die = () => { if (Math.random() < Number(rate)) process.kill(process.pid, 'SIGKILL'); };
const engine = openEngine(db, { ...agent(bank), leaseMs: 1500, backoffMs: 20, hook: die });
for (;;) if (!(await engine.tick())) await new Promise((r) => setTimeout(r, 15));
