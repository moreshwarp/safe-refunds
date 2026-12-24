// The journal. Everything the engine knows lives here, so a killed process loses nothing.
// Two stores share one SQL dialect: SQLite for one machine, Postgres for many.

/** The database could not be reached or did not confirm. The engine lets go of the run and tries later. */
export class StoreDown extends Error { constructor(cause) { super(`Journal unavailable: ${cause.message}`); this.name = 'StoreDown'; this.cause = cause; } }

const schema = (int, serial) => `
  CREATE TABLE IF NOT EXISTS runs(id TEXT PRIMARY KEY, workflow TEXT NOT NULL, input TEXT NOT NULL,
    status TEXT NOT NULL CHECK(status IN('ready','sleeping','waiting','blocked','done','failed')),
    wake_at ${int}, waiting_for TEXT, result TEXT, error TEXT,
    owner TEXT, lease_until ${int} NOT NULL DEFAULT 0, epoch ${int} NOT NULL DEFAULT 0, created ${int} NOT NULL);
  CREATE TABLE IF NOT EXISTS journal(run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER NOT NULL,
    kind TEXT NOT NULL, name TEXT NOT NULL, args TEXT NOT NULL, state TEXT NOT NULL CHECK(state IN('intent','retry','done','error')),
    result TEXT, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(run_id, seq));
  CREATE TABLE IF NOT EXISTS signals(id ${serial}, run_id TEXT NOT NULL REFERENCES runs(id), name TEXT NOT NULL, payload TEXT NOT NULL, used INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS decisions(id ${serial}, run_id TEXT NOT NULL REFERENCES runs(id), seq INTEGER, what TEXT NOT NULL, answer TEXT NOT NULL, who TEXT NOT NULL, at ${int} NOT NULL);
  CREATE INDEX IF NOT EXISTS runs_ready ON runs(status, lease_until, created);
`;

/** `target` is a SQLite file path, a postgres:// URL, or an already open DatabaseSync-like object (the browser demo). */
export const openStore = (target, opts) => (typeof target === 'string' && /^postgres(ql)?:\/\//.test(target) ? postgresStore(target) : sqliteStore(target, opts));

function sqliteStore(path, { now = Date.now } = {}) {
  let db;
  const cache = new Map();
  const given = typeof path === 'object' ? path : null;
  // Engines sharing one open connection must also share the queue for it.
  const queue = given ? (given.queue ??= { tail: Promise.resolve() }) : { tail: Promise.resolve() };
  const ready = (given ? Promise.resolve({}) : import('node:sqlite')).then(({ DatabaseSync }) => {
    db = given ?? new DatabaseSync(path);
    db.exec(`PRAGMA busy_timeout=10000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; ${schema('INTEGER', 'INTEGER PRIMARY KEY')}`);
  });
  const q = (sql) => cache.get(sql) ?? cache.set(sql, db.prepare(sql)).get(sql);
  const api = {
    get: async (sql, ...a) => q(sql).get(...a),
    all: async (sql, ...a) => q(sql).all(...a),
    run: async (sql, ...a) => { q(sql).run(...a); },
    lock: '', skip: '',                       // one writer at a time already
    now: async () => now(),
  };
  return {
    // One transaction at a time on this connection.
    tx(fn) {
      const work = queue.tail.then(async () => {
        await ready;
        try { db.exec('BEGIN IMMEDIATE'); } catch (e) { throw new StoreDown(e); }
        try { const r = await fn(api); db.exec('COMMIT'); return r; } catch (e) {
          db.exec('ROLLBACK');
          throw e.code === 'ERR_SQLITE_ERROR' ? new StoreDown(e) : e;
        }
      });
      queue.tail = work.catch(() => {});
      return work;
    },
    close: async () => { await queue.tail; if (!given && db?.isOpen) db.close(); },
  };
}

function postgresStore(url) {
  let pool, types;
  const ready = import('pg').then(async ({ default: pg }) => {
    types = { getTypeParser: (oid, format) => (oid === 20 ? Number : pg.types.getTypeParser(oid, format)) };
    pool = new pg.Pool({ connectionString: url, max: 4, types, connectionTimeoutMillis: 3000, query_timeout: 5000, statement_timeout: 5000, idle_in_transaction_session_timeout: 5000 });
    pool.on('error', () => {});               // a dropped idle connection is replaced on next use
    const c = await pool.connect();
    c.on('error', () => {});
    try {
      await c.query('BEGIN');
      await c.query('SELECT pg_advisory_xact_lock(727274)');   // many workers may start at once
      await c.query(schema('BIGINT', 'BIGSERIAL PRIMARY KEY'));
      await c.query('COMMIT');
    } finally { c.release(true); }
  });
  let made = ready.catch(() => {});
  return {
    async tx(fn) {
      let c, broken = false;
      const send = async (sql, a) => {
        let n = 0;
        try { return await c.query(sql.replace(/\?/g, () => `$${++n}`), a); } catch (e) { broken = true; throw new StoreDown(e); }
      };
      try { await made; c = await pool.connect(); } catch (e) { throw new StoreDown(e); }
      const lost = () => { broken = true; };
      c.on('error', lost);
      const api = {
        get: async (sql, ...a) => (await send(sql, a)).rows[0],
        all: async (sql, ...a) => (await send(sql, a)).rows,
        run: async (sql, ...a) => { await send(sql, a); },
        lock: ' FOR UPDATE', skip: ' FOR UPDATE SKIP LOCKED',
        // Leases are timed by the database's clock, so machines with wrong clocks still agree.
        now: async () => Number((await send('SELECT (extract(epoch FROM clock_timestamp())*1000)::bigint AS t', [])).rows[0].t),
      };
      try {
        await send('BEGIN', []);
        const r = await fn(api);
        await send('COMMIT', []);             // if this answer is lost, the outcome is unknown, and replay copes with both
        return r;
      } catch (e) {
        if (!broken) await c.query('ROLLBACK').catch(() => { broken = true; });
        throw e;
      } finally { c.removeListener('error', lost); c.release(broken); }
    },
    close: async () => { await made; if (pool && !pool.ended) await pool.end(); },
  };
}
