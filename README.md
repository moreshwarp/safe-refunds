# Safe Refunds

Razorpay refunds for apps and AI agents, created once even after a crash, a lost reply or a repeated request. Built on the Agent Engine in this repo.

**[Deploy the demo to Render](https://render.com/deploy?repo=https://github.com/moreshwarp/safe-refunds)** (no real money).

**Set up and connect:** [refunds/README.md](refunds/README.md). Early version, tested against a stand-in Razorpay only. Not ready for live money.

Copyright (c) 2026 moreshwarp. All rights reserved.

---

# Agent Engine

Crash-safe runs for AI agents. If the process dies halfway through paying a bill, Agent Engine carries on from the same point without blindly paying again.

```js
const engine = openEngine('journal.db', {
  tools: { pay: { idempotent: true, run: (args, { key }) => bank.pay(args, { idempotencyKey: key }) } },
  workflows: { invoice: async (ctx, input) => {
    const bill = await ctx.step('read invoice', () => model.read(input));   // recorded, not paid for twice
    if (!(await ctx.waitFor('approval')).yes) return 'declined';            // can wait for weeks
    await ctx.call('pay', bill);
  } },
});
await engine.start('invoice', { file: 'a.pdf' }, { id: 'inv-1' });
while (await engine.tick());
```

## What happens after a crash in the middle of an action

| The tool | Agent Engine does |
| --- | --- |
| `idempotent: true` (the service drops repeats of a key) | Sends it again with the same key |
| has `check()` (you can look up whether it happened) | Looks first, sends only if it did not happen |
| neither | Stops and asks a person. It never guesses |

A timeout or dropped connection is treated the same way. Throw `Rejected` only when you know the action did not happen.

## Try it

Node 22.5 or newer. SQLite needs no packages; Postgres uses `pg`.

    npm install
    npm test                        # engine tests on SQLite, and the screen's
    npm run chaos                   # 300 jobs while workers are killed with SIGKILL

    export AGENT_PG=postgres://user@host:5432/db
    npm test                        # the engine tests now run on Postgres
    npm run chaos                   # kills plus a bad network

## Several machines

Give `openEngine` a `postgres://` URL instead of a file path and start as many workers as you like. They share one journal. A run is held by one worker at a time, leases are timed by the database's clock, and a worker that lost its lease cannot write over the new one. If a worker cannot reach the database it lets the run go, and it does not mark anything as failed.

## Test results

300 invoice jobs, 6 workers on Postgres, a proxy cutting connections between workers, database and bank. Three runs in a row:

| Run | Worker kills | Database cuts / outages | Bank cuts | Repeated actions | Asked a person | Simple restart script repeated |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | 495 | 401 / 16 | 77 | 0 | 89 | 207 |
| 2 | 555 | 376 / 18 | 90 | 0 | 92 | 199 |
| 3 | 557 | 333 / 20 | 100 | 0 | 95 | 185 |

The bank is a stand-in written for the test, the "person" is simulated by asking that bank, and the workers were separate processes on one computer, not separate machines. The simple script was killed less often (about 200 times).

## The screen

    npm run screen

It prints a link with a key in it. Open that link to see every job and its steps, approve or decline the ones that wait, and answer "did this happen?" for the ones Agent Engine is not sure about. The office, vendors and bank in this example are invented. Set `AGENT_PG` to run it on Postgres.

- Every request to the data needs the key. It listens on this computer only, unless you set `HOST`. It speaks plain HTTP, so put HTTPS in front before using it over a network.
- Anyone with the key can approve and answer. The name recorded with an answer is what the screen sends; there are no separate user accounts yet.
- "Yes, it happened" stores no result for that action. A workflow that uses the result must allow for that.

`node scripts/build-demo.js` makes `dist/demo.html`, a single page with no server for showing the screen.

## The product page

    npm install
    npm run live      # builds dist/live.html

One file: what the engine is, how it works, its test results and limits, and a side-by-side demo that runs the real engine in the browser. The bank, the accidents and the ordinary agent are simulated.

## What it does not promise

- No tool can give "exactly once" alone. It depends on the other service honouring keys, or on a `check` that tells the truth.
- With `check`, a worker that is frozen (not dead) for longer than its lease could still send after another worker has checked. A slow service that applies a request after being checked has the same effect. Idempotent tools are not affected.
- `step` work can run again if the crash came before its result was saved.
- The journal is one database. If it is down, work waits. Await ctx calls one at a time.
- Changing a workflow while runs are in progress stops those runs; there is no version migration yet.
