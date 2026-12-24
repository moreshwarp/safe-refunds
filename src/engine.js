// Agent Engine runs an agent's workflow so that a crash never loses it and never blindly repeats an action.
//
// A workflow is an ordinary async function. Every effect goes through ctx, which writes it to a journal.
// After a crash the function runs again from the top: finished operations return their recorded result,
// and execution carries on at the first unfinished one.
import { randomUUID } from 'node:crypto';
import { openStore, StoreDown } from './store.js';

/** Throw from a tool when you are certain the action did NOT happen (for example, "insufficient funds"). */
/** The request does not fit the run as it stands now. */
export class Conflict extends Error {}

export class Rejected extends Error { constructor(message) { super(message); this.name = 'Rejected'; } }
class Stop extends Error {}                    // leave the run: sleeping, waiting, blocked or taken over

const canon = (v) => JSON.stringify(v ?? null, (_, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, x[k]])) : x));
const parse = (s) => (s == null ? null : JSON.parse(s));

export function openEngine(path, { workflows = {}, tools = {}, now = Date.now, leaseMs = 10_000, maxAttempts = 5, backoffMs = 200, hook = () => {}, onStoreDown = () => {}, beatMs = Math.max(20, leaseMs / 3) } = {}) {
  const db = openStore(path, { now });
  const owner = randomUUID();

  for (const [name, t] of Object.entries(tools)) {
    if (typeof t.run !== 'function') throw new Error(`Tool ${name} needs a run function`);
    if (t.idempotent && t.check) throw new Error(`Tool ${name}: choose idempotent or check, not both`);
  }

  async function start(workflow, input, { id = randomUUID() } = {}) {
    if (!workflows[workflow]) throw new Error(`Unknown workflow ${workflow}`);
    await db.tx(async (q) => {
      await q.run("INSERT INTO runs(id,workflow,input,status,created) VALUES(?,?,?,'ready',?) ON CONFLICT (id) DO NOTHING", id, workflow, canon(input), await q.now());
      const row = await q.get('SELECT workflow, input FROM runs WHERE id=?', id);
      if (row.workflow !== workflow || row.input !== canon(input)) throw new Error(`Run ${id} already exists with different input`);
    });
    return id;
  }

  // The run row is locked first, so a signal cannot slip between a waiter looking and going to sleep.
  // `onlyIfWaiting` is for buttons: a second tap must not queue a second approval for later.
  async function signal(id, name, payload, { onlyIfWaiting = false, by = 'code' } = {}) {
    await db.tx(async (q) => {
      const run = await q.get(`SELECT status, waiting_for FROM runs WHERE id=?${q.lock}`, id);
      if (!run) throw new Conflict(`No run ${id}`);
      if (onlyIfWaiting && !(run.status === 'waiting' && run.waiting_for === name)) throw new Conflict(`Run ${id} is not waiting for ${name}`);
      await q.run('INSERT INTO signals(run_id,name,payload) VALUES(?,?,?)', id, name, canon(payload));
      await q.run("UPDATE runs SET status='ready', waiting_for=NULL WHERE id=? AND status='waiting' AND waiting_for=?", id, name);
      await q.run('INSERT INTO decisions(run_id,seq,what,answer,who,at) VALUES(?,NULL,?,?,?,?)', id, name, canon(payload), by, await q.now());
    });
  }

  /** A person settles an action whose outcome nobody can tell: did it happen or not? */
  async function resolve(id, { happened, result = null, seq, by = 'code' }) {
    if (typeof happened !== 'boolean') throw new Conflict('Say whether it happened: true or false');
    await db.tx(async (q) => {
      const run = await q.get(`SELECT status FROM runs WHERE id=?${q.lock}`, id);
      const row = run?.status === 'blocked' && (await q.get("SELECT seq, name FROM journal WHERE run_id=? AND state='intent'", id));
      if (!row) throw new Conflict(`Run ${id} has nothing to resolve`);
      // An answer given for one step must never be applied to a later one.
      if (seq !== undefined && seq !== row.seq) throw new Conflict(`Run ${id} is now asking about a different step`);
      if (happened) await q.run("UPDATE journal SET state='done', result=? WHERE run_id=? AND seq=?", canon(result), id, row.seq);
      else await q.run("UPDATE journal SET state='retry', attempts=0 WHERE run_id=? AND seq=?", id, row.seq);
      await q.run("UPDATE runs SET status='ready', error=NULL WHERE id=?", id);
      await q.run('INSERT INTO decisions(run_id,seq,what,answer,who,at) VALUES(?,?,?,?,?,?)', id, row.seq, row.name, canon(happened), by, await q.now());
    });
  }

  // Take one runnable run. The epoch goes up each time, which is what shuts out a stale worker.
  function claim() {
    return db.tx(async (q) => {
      const t = await q.now();
      const run = await q.get(`SELECT * FROM runs WHERE (status='ready' OR (status='sleeping' AND wake_at<=?)) AND lease_until<=? ORDER BY created, id LIMIT 1${q.skip}`, t, t);
      if (!run) return null;
      await q.run("UPDATE runs SET status='ready', owner=?, lease_until=?, epoch=epoch+1 WHERE id=?", owner, t + leaseMs, run.id);
      return { ...run, epoch: run.epoch + 1 };
    });
  }

  async function execute(run) {
    let seq = 0, busy = false, stopped = null;
    const stop = (why) => { stopped = new Stop(why); return stopped; };
    // Every write proves it still holds the lease, in the same transaction, on the locked run row.
    const fenced = async (fn) => {
      try {
        return await db.tx(async (q) => {
          const r = await q.get(`SELECT owner, epoch FROM runs WHERE id=?${q.lock}`, run.id);
          if (r.owner !== owner || r.epoch !== run.epoch) throw stop('taken over');
          await q.run('UPDATE runs SET lease_until=? WHERE id=?', (await q.now()) + leaseMs, run.id);
          return fn?.(q);
        });
      } catch (e) {
        // Journal out of reach: drop the run. Its lease runs out and someone picks it up.
        if (e instanceof StoreDown) { onStoreDown(e); throw stop(e.message); }
        throw e;
      }
    };
    const park = async (status, { after, signal, error } = {}) => {
      await fenced(async (q) => q.run('UPDATE runs SET status=?, wake_at=?, waiting_for=?, error=?, owner=NULL, lease_until=0 WHERE id=?', status, after === undefined ? null : (await q.now()) + after, signal ?? null, error ?? null, run.id));
      return stop(status);
    };
    const finish = (at, state, result) => fenced((q) => q.run('UPDATE journal SET state=?, result=? WHERE run_id=? AND seq=?', state, canon(result), run.id, at));
    const rowAt = (at) => fenced((q) => q.get('SELECT * FROM journal WHERE run_id=? AND seq=?', run.id, at));

    // One journaled operation. `body` gets the existing row, if any.
    async function op(kind, name, args, body) {
      if (stopped) throw stopped;
      if (busy) throw new Error('Await each ctx call before the next one');
      busy = true;
      try {
        const at = seq++, a = canon(args);
        const row = await rowAt(at);
        if (row && (row.kind !== kind || row.name !== name || row.args !== a)) throw await park('blocked', { error: `The workflow changed: step ${at} was ${row.kind} ${row.name}, now ${kind} ${name}` });
        if (row?.state === 'done') return parse(row.result);
        if (row?.state === 'error') throw new Rejected(parse(row.result));
        return await body(at, row, () => fenced((q) => q.run("INSERT INTO journal(run_id,seq,kind,name,args,state) VALUES(?,?,?,?,?,'intent')", run.id, at, kind, name, a)));
      } finally { busy = false; }
    }

    const ctx = {
      runId: run.id,
      /** For work that is safe to repeat: a model call, a lookup, a calculation. */
      step: (name, fn) => op('step', name, null, async (at, row, begin) => {
        if (!row) await begin();
        const result = await fn();
        hook('after-step', { name });
        await finish(at, 'done', result);
        return parse(canon(result));
      }),
      now: () => ctx.step('now', () => Date.now()),
      id: () => ctx.step('id', () => randomUUID()),
      /** For anything that changes the world: pay, send, delete. */
      call: (name, args) => op('call', name, args, async (at, row, begin) => {
        const tool = tools[name];
        if (!tool) throw await park('blocked', { error: `No tool called ${name}` });
        const key = `${run.id}:${at}`;
        hook('before-intent', { name });
        if (!row) await begin();
        hook('after-intent', { name });
        // An intent with no result means an earlier attempt may or may not have reached the other side.
        let unsure = row?.state === 'intent';
        for (;;) {
          if (unsure && !tool.idempotent) {
            if (!tool.check) throw await park('blocked', { error: `Not known whether ${name} happened. A person must decide.` });
            let found;
            try { found = await tool.check(args, { key }); } catch { throw await park('sleeping', { after: backoffMs }); }
            await fenced();
            if (found?.happened) { await finish(at, 'done', found.result); return parse(canon(found.result)); }
            if (found?.happened !== false) throw await park('blocked', { error: `The check for ${name} could not tell. A person must decide.` });
          }
          const tries = await fenced(async (q) => (await q.get("UPDATE journal SET attempts=attempts+1, state='intent' WHERE run_id=? AND seq=? RETURNING attempts", run.id, at)).attempts);
          // Only the tool call is inside this try: a journal failure is not a tool failure.
          let result;
          try {
            result = await tool.run(args, { key });
          } catch (e) {
            if (e instanceof Rejected) { await finish(at, 'error', e.message); throw e; }
            // A timeout or dropped connection says nothing about what happened on the other side.
            if (tries >= maxAttempts) throw await park('blocked', { error: `${name} failed ${tries} times: ${e.message}` });
            unsure = true;
            await new Promise((r) => setTimeout(r, backoffMs * 2 ** (tries - 1)));
            continue;
          }
          hook('after-effect', { name });
          await finish(at, 'done', result);
          hook('after-record', { name });
          return parse(canon(result));
        }
      }),
      sleep: (ms) => op('sleep', 'sleep', ms, async (at, row) => {
        const left = await fenced(async (q) => {
          const t = await q.now();
          let wake = parse(row?.result);
          if (wake === null) {
            wake = t + ms;
            // The intent and its wake time are written together.
            await q.run("INSERT INTO journal(run_id,seq,kind,name,args,state,result) VALUES(?,?,'sleep','sleep',?,'intent',?)", run.id, at, canon(ms), canon(wake));
          }
          return wake - t;
        });
        if (left > 0) throw await park('sleeping', { after: left });
        await finish(at, 'done', null);
        return null;
      }),
      /** Waits, for hours or months if needed, until signal(runId, name) is called. */
      waitFor: (name) => op('signal', name, null, async (at, row, begin) => {
        if (!row) await begin();
        const got = await fenced(async (q) => {
          const sig = await q.get('SELECT * FROM signals WHERE run_id=? AND name=? AND used=0 ORDER BY id LIMIT 1', run.id, name);
          if (!sig) { await q.run("UPDATE runs SET status='waiting', waiting_for=?, owner=NULL, lease_until=0 WHERE id=?", name, run.id); return null; }
          await q.run('UPDATE signals SET used=1 WHERE id=?', sig.id);
          await q.run("UPDATE journal SET state='done', result=? WHERE run_id=? AND seq=?", sig.payload, run.id, at);
          return { payload: parse(sig.payload) };
        });
        if (!got) throw stop('waiting');
        return got.payload;
      }),
    };

    const beat = setInterval(() => { fenced().catch(() => { /* the next write will stop the run */ }); }, beatMs);
    beat.unref?.();
    try {
      const fn = workflows[run.workflow];
      if (!fn) throw await park('blocked', { error: `Unknown workflow ${run.workflow}` });
      const result = await fn(ctx, parse(run.input));
      if (!stopped) await fenced((q) => q.run("UPDATE runs SET status='done', result=?, owner=NULL, lease_until=0 WHERE id=?", canon(result), run.id));
    } catch (e) {
      // `stopped` wins: a workflow that catches everything cannot swallow a suspend.
      if (!stopped && !(e instanceof StoreDown)) await fenced((q) => q.run("UPDATE runs SET status='failed', error=?, owner=NULL, lease_until=0 WHERE id=?", String(e?.message ?? e), run.id));
    } finally { clearInterval(beat); }
  }

  /** Runs one piece of ready work. Returns false when there is none, or the journal cannot be reached. */
  async function tick() {
    try {
      const run = await claim();
      if (!run) return false;
      await execute(run);
      return true;
    } catch (e) {
      if (e instanceof Stop) return true;
      if (e instanceof StoreDown) { onStoreDown(e); return false; }
      throw e;
    }
  }
  const get = (id) => db.tx(async (q) => {
    const r = await q.get('SELECT * FROM runs WHERE id=?', id);
    return r && { id: r.id, workflow: r.workflow, input: parse(r.input), created: r.created, status: r.status, result: parse(r.result), error: r.error, waitingFor: r.waiting_for,
      history: (await q.all('SELECT seq,kind,name,args,state,attempts,result FROM journal WHERE run_id=? ORDER BY seq', id)).map((h) => ({ ...h, args: parse(h.args), result: parse(h.result) })),
      decisions: (await q.all('SELECT seq,what,answer,who,at FROM decisions WHERE run_id=? ORDER BY id', id)).map((d) => ({ ...d, answer: parse(d.answer) })) };
  });
  const list = (status) => db.tx((q) => q.all('SELECT id,status,error FROM runs WHERE status=? ORDER BY created, id', status));
  // Newest first, but whatever needs a person always comes before the rest.
  const runs = (limit = 200) => db.tx(async (q) => (await q.all("SELECT id,workflow,input,status,result,error,waiting_for,created FROM runs ORDER BY CASE status WHEN 'blocked' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, created DESC, id DESC LIMIT ?", limit))
    .map((r) => ({ id: r.id, workflow: r.workflow, input: parse(r.input), status: r.status, result: parse(r.result), error: r.error, waitingFor: r.waiting_for, created: r.created })));
  const counts = () => db.tx(async (q) => Object.fromEntries((await q.all('SELECT status, COUNT(*) AS n FROM runs GROUP BY status')).map((r) => [r.status, Number(r.n)])));
  return { start, signal, resolve, tick, get, list, runs, counts, close: () => db.close() };
}
