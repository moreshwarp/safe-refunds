// What most scripts do: remember which jobs finished, and redo the unfinished one after a crash.
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
import { agent } from './agent.js';

const [log, bank, rate, jobs] = process.argv.slice(2);
const die = () => { if (Math.random() < Number(rate)) process.kill(process.pid, 'SIGKILL'); };
const { tools } = agent(bank);
const done = new Set(existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []);
for (let i = 0; i < Number(jobs); i++) {
  const id = String(i);
  if (done.has(id)) continue;
  for (const name of ['pay', 'transfer', 'sms']) { die(); await tools[name].run({ id }, {}); die(); }
  appendFileSync(log, `${id}\n`);
}
