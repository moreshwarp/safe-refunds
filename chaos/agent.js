// The workflow under test, shaped like an invoice-paying agent.
export function agent(bank) {
  const post = async (kind, body, key) => (await fetch(`${bank}/${kind}`, { method: 'POST', headers: { 'content-type': 'application/json', ...(key && { 'idempotency-key': key }) }, body: JSON.stringify(body), signal: AbortSignal.timeout(3000) })).json();
  return {
    tools: {
      pay: { idempotent: true, run: (a, { key }) => post('pay', a, key) },
      transfer: { run: (a) => post('transfer', a), check: async (a) => ({ ...(await (await fetch(`${bank}/transfer?id=${a.id}`)).json()) }) },
      sms: { run: (a) => post('sms', a) },          // no key, no way to look it up
    },
    workflows: {
      invoice: async (ctx, { id }) => {
        const bill = await ctx.step('read invoice', () => ({ id, amount: 100 + Number(id) }));
        if (!(await ctx.waitFor('approval')).yes) return 'declined';
        await ctx.call('pay', bill);
        await ctx.call('transfer', bill);
        await ctx.sleep(20);
        await ctx.call('sms', { id });
        return 'settled';
      },
    },
  };
}
