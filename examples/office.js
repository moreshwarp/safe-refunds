// A pretend office for trying the screen: invented vendors, invented bank, a connection that sometimes breaks.
import { Rejected } from '../src/engine.js';

export const JOBS = [
  ['INV-301', 'Sharma Paper Supplies', 18400, 'drop'],
  ['INV-302', 'Deccan Courier Co', 2650, 'wait'],
  ['INV-303', 'Nimbus Cloud Hosting', 41200, 'ok'],
  ['INV-304', 'Kulkarni Electricals', 9300, 'drop'],
  ['INV-305', 'Green Leaf Caterers', 12750, 'wait'],
  ['INV-306', 'Metro Water Services', 6100, 'ok'],
  ['INV-307', 'Orbit Security Agency', 33000, 'no-account'],
  ['INV-308', 'Lotus Print House', 4480, 'ok'],
].map(([id, to, amount, mode]) => ({ id, mode, input: { title: to, to, amount } }));

const modes = new Map(JOBS.map((j) => [j.input.to, j.mode]));

export const office = {
  maxAttempts: 1, backoffMs: 10,
  tools: {
    // No idempotency key and no way to look it up: when the line drops, only a person can know.
    payment: { run: async ({ to }) => {
      if (modes.get(to) === 'no-account') throw new Rejected('The bank says this account is closed');
      if (modes.get(to) === 'drop') throw new Error('connection reset');
      return 'paid';
    } },
    receipt: { idempotent: true, run: async () => 'sent' },
  },
  workflows: {
    invoice: async (ctx, bill) => {
      await ctx.step('read-invoice', () => ({ total: bill.amount }));
      if (modes.get(bill.to) !== 'ok' && modes.get(bill.to) !== 'no-account') {
        if (!(await ctx.waitFor('approval')).yes) return 'declined';
      }
      await ctx.call('payment', { amount: bill.amount, to: bill.to });
      await ctx.call('receipt', { to: bill.to });
      return 'paid';
    },
  },
};

/** Create the jobs and give the ones that should hit a dropped line their approval. */
export async function fill(engine) {
  for (const j of JOBS) {
    await engine.start('invoice', j.input, { id: j.id });
    const run = await engine.get(j.id);
    if (j.mode === 'drop' && !run.decisions.length && run.status !== 'done') await engine.signal(j.id, 'approval', { yes: true }, { by: 'Asha' });
  }
}
