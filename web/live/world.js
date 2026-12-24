// One invoice, run twice side by side: by the real engine, and by an ordinary restart-the-job agent (imitated).
import initSqlJs from 'sql.js/dist/sql-asm.js';
import { openEngine } from '../../src/engine.js';

export const BILL = { id: 'INV-301', to: 'Sharma Paper Supplies', amount: 18400 };
export const STEPS = [['read', 'Read the invoice'], ['pay', 'Pay through the bank'], ['book', 'Record in accounts'], ['receipt', 'Email the receipt']];
const never = new Promise(() => {});

function adapt(db) {
  const rows = (sql, a) => { const st = db.prepare(sql); try { st.bind(a); const out = []; while (st.step()) out.push(st.getAsObject()); return out; } finally { st.free(); } };
  return { exec: (sql) => db.exec(sql), prepare: (sql) => ({ get: (...a) => rows(sql, a)[0], all: (...a) => rows(sql, a), run: (...a) => { rows(sql, a); } }) };
}

let SQL;
/** Plays one scenario. `ui` receives what happens; `alive()` turns false when the person starts another. */
export async function play(kind, ui, alive) {
  SQL ??= await initSqlJs();
  const wait = (ms) => new Promise((r) => setTimeout(() => (alive() ? r() : null), ms));
  await Promise.all([ordinary(kind, ui, wait), withEngine(kind, ui, wait, alive)]);
}

// The ordinary agent: no record of what it did, so after trouble it does the job again.
async function ordinary(kind, ui, wait) {
  const L = 'plain';
  let paid = 0;
  const pass = async (attempt) => {
    for (const [name] of STEPS) {
      ui.step(L, name, 'doing'); await wait(name === 'pay' ? 1100 : 800);
      if (name === 'pay') {
        ui.money(L, (paid += 1));
        if (attempt === 1 && kind !== 'normal') return false;
      }
      ui.step(L, name, 'done');
    }
    return true;
  };
  ui.say(L, 'Working on the invoice.');
  if (await pass(1)) return ui.verdict(L, true, 'Finished. Paid once.');
  ui.trouble(L, kind === 'crash' ? 'Computer crashed' : 'Bank’s reply lost');
  ui.say(L, 'It has no record that the money already left.');
  await wait(2600);
  ui.trouble(L, null); ui.clear(L); ui.say(L, 'Starting the job again from the top.');
  await pass(2);
  ui.verdict(L, false, 'Paid twice. The money is gone.');
}

async function withEngine(kind, ui, wait, alive) {
  const L = 'engine';
  const db = adapt(new SQL.Database());
  let paid = 0, armed = kind !== 'normal', worker = 1;
  const state = { dead: false };

  const workflows = { invoice: async (ctx) => {
    await ctx.step('read', async () => { ui.step(L, 'read', 'doing'); await wait(800); return BILL; });
    ui.step(L, 'read', 'done');
    for (const name of ['pay', 'book', 'receipt']) { await ctx.call(name, BILL); ui.step(L, name, 'done'); }
    return 'done';
  } };

  // Each worker gets its own door to the database. A crashed worker's door is shut for good.
  const start = (flag) => {
    const open = () => { if (flag.dead || !alive()) throw Object.assign(new Error('worker is gone'), { code: 'ERR_SQLITE_ERROR' }); };
    const door = {
      exec: (sql) => { open(); return db.exec(sql); },
      prepare: (sql) => { const st = db.prepare(sql); return { get: (...a) => { open(); return st.get(...a); }, all: (...a) => { open(); return st.all(...a); }, run: (...a) => { open(); st.run(...a); } }; },
      get queue() { return (db.queue ??= { tail: Promise.resolve() }); },
    };
    const simple = (name) => ({ idempotent: true, run: async () => { ui.step(L, name, 'doing'); await wait(800); return 'ok'; } });
    const pay = { run: async () => {
      ui.step(L, 'pay', 'doing'); ui.say(L, 'Writes “about to pay” in its log, then pays.'); await wait(1100);
      ui.money(L, (paid += 1));
      if (armed) {
        armed = false;
        if (kind === 'crash') { flag.dead = true; ui.trouble(L, 'Computer crashed'); ui.say(L, 'But the log still says “about to pay”.'); await never; }
        ui.trouble(L, 'Bank’s reply lost'); ui.say(L, 'It does not know yet whether the money left.'); await wait(1800); ui.trouble(L, null);
        throw new Error('reply lost');
      }
      return 'paid';
    } };
    if (kind !== 'ask') pay.check = async () => { ui.say(L, 'Reads the log. Asks the bank: did the payment go?'); await wait(2000); ui.say(L, 'Bank says yes. It will not pay again.'); await wait(1400); return { happened: paid > 0, result: 'paid' }; };
    return openEngine(door, { workflows, tools: { pay, book: simple('book'), receipt: simple('receipt') }, leaseMs: 1500, beatMs: 400, backoffMs: 100 });
  };

  let engine = start(state);
  ui.say(L, 'Working on the invoice.');
  await engine.start('invoice', BILL, { id: BILL.id });
  engine.tick().catch(() => {});

  while (alive()) {
    await wait(250);
    if (state.dead && worker === 1) {
      worker = 2; await wait(2200);
      ui.trouble(L, null); ui.say(L, 'A new computer takes over the job.'); await wait(1200);
      engine = start({ dead: false });
    }
    const run = await (worker === 1 && state.dead ? null : engine.get(BILL.id).catch(() => null));
    if (!run) continue;
    if (run.status === 'done') break;
    if (run.status === 'blocked') {
      ui.say(L, 'This bank cannot be asked, so the engine stops and asks you.');
      const happened = await ui.ask(L);
      await engine.resolve(BILL.id, { happened, by: 'You' });
      ui.say(L, happened ? 'You confirmed it. It will not pay again.' : 'You said it did not go, so it pays.');
    }
    if (run.status === 'ready' && (worker === 2 || kind === 'ask')) await engine.tick().catch(() => {});
  }
  if (paid === 1) ui.verdict(L, true, 'Finished. Paid once.');
  else ui.verdict(L, false, `Paid ${paid} times, because the answer given was “not received”.`);
}
