const $ = (s) => document.querySelector(s);
const el = (tag, cls, ...kids) => { const n = document.createElement(tag); if (cls) n.className = cls; n.append(...kids.filter((k) => k !== null && k !== undefined && k !== false)); return n; };
const button = (text, cls, on) => { const b = el('button', cls, text); b.type = 'button'; b.onclick = on; return b; };

// The demo page supplies its own data source; the real screen talks to the server.
const key = () => { try { const k = new URLSearchParams(location.hash.slice(1)).get('key'); if (k) { sessionStorage.setItem('agent-key', k); history.replaceState(null, '', location.pathname); } return sessionStorage.getItem('agent-key') ?? k ?? ''; } catch { return ''; } };
let saved;
const api = window.agentDemo ?? (() => {
  saved = key();
  const call = async (path, body) => {
    const r = await fetch(path, { method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${saved}` }, body: body && JSON.stringify(body) });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error ?? `The server answered ${r.status}`);
    return data;
  };
  return {
    runs: () => call('/api/runs'),
    run: (id) => call(`/api/runs/${encodeURIComponent(id)}`),
    resolve: (id, body) => call(`/api/runs/${encodeURIComponent(id)}/resolve`, body),
    approve: (id, body) => call(`/api/runs/${encodeURIComponent(id)}/approve`, body),
  };
})();

const STATE = { blocked: 'Needs your answer', waiting: 'Needs approval', ready: 'Running', sleeping: 'Running', done: 'Done', failed: 'Failed' };
const TABS = [['you', 'For you', ['blocked', 'waiting']], ['run', 'Running', ['ready', 'sleeping']], ['done', 'Done', ['done']], ['failed', 'Failed', ['failed']]];
let tab = 'you', open = null, data = { runs: [], counts: {} }, job = null, busy = false, seen = '';

const money = (n) => (typeof n === 'number' ? `₹${n.toLocaleString('en-IN')}` : '');
const title = (r) => r.input?.title ?? r.id;
const words = (name) => name.replace(/[-_]/g, ' ').replace(/^./, (c) => c.toUpperCase());
const clock = (t) => new Date(t).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });

function say(text) { const t = $('#toast'); t.textContent = text; t.hidden = false; clearTimeout(say.timer); say.timer = setTimeout(() => (t.hidden = true), 3500); }

async function refresh() {
  try {
    data = await api.runs();
    job = open ? await api.run(open) : null;
    $('#live').textContent = window.agentDemo ? 'Demo data' : 'Live';
    $('#live').className = '';
  } catch (e) {
    $('#live').textContent = 'Not connected';
    $('#live').className = 'off';
    if (!data.runs.length) say(e.message);
  }
  // Redraw only on change, so a button never moves under a finger.
  const now = JSON.stringify([data, job, tab, open, busy]);
  if (now !== seen) { seen = now; draw(); }
}

function draw() {
  const count = (states) => states.reduce((n, s) => n + (data.counts[s] ?? 0), 0);
  const you = count(TABS[0][2]);
  $('#headline').textContent = you ? `${you} ${you === 1 ? 'job needs' : 'jobs need'} you` : 'Nothing needs you';
  $('#tabs').replaceChildren(...TABS.map(([id, name, states]) => {
    const b = button(`${name} ${count(states)}`, id === tab ? 'on' : '', () => { tab = id; refresh(); });
    b.setAttribute('aria-pressed', id === tab);
    return b;
  }));
  const shown = data.runs.filter((r) => TABS.find((t) => t[0] === tab)[2].includes(r.status));
  $('#jobs').replaceChildren(...shown.map((r) => {
    const b = button('', `job ${r.status}${r.id === open ? ' open' : ''}`, () => { open = r.id; location.hash = 'job'; refresh(); });
    b.append(el('span', 'what', title(r)), el('span', 'sum', money(r.input?.amount)), el('span', 'state', STATE[r.status]), el('span', 'ref', r.id));
    return el('li', '', b);
  }));
  if (!shown.length) $('#jobs').append(el('li', 'empty', tab === 'you' ? 'All caught up. New questions appear here by themselves.' : 'No jobs here yet.'));
  document.body.classList.toggle('reading', Boolean(open && job));
  drawJob();
}

async function act(fn, done) {
  if (busy) return;
  busy = true; refresh();
  try { await fn(); say(done); } catch (e) { say(e.message); }
  busy = false; seen = ''; refresh();
}

function drawJob() {
  const box = $('#detail');
  if (!job) return box.replaceChildren(el('p', 'empty', 'Pick a job to see every step it has taken.'));
  const unsure = job.status === 'blocked' && job.history.find((h) => h.state === 'intent');
  const steps = job.history.map((h) => {
    const kind = h.state === 'done' ? 'sure' : h.state === 'error' ? 'no' : 'unsure';
    const label = h.state === 'done' ? (h.kind === 'signal' && h.result?.yes === false ? 'Declined' : 'Done') : h.state === 'error' ? 'Refused' : h.kind === 'signal' ? 'Waiting' : h.kind === 'sleep' ? 'Pausing' : job.status === 'blocked' ? 'Not sure' : 'Trying';
    const name = h.kind === 'signal' ? `Wait for ${h.name}` : h.kind === 'sleep' ? 'Short pause' : words(h.name);
    const note = h.kind === 'call' ? [money(h.args?.amount), h.args?.to && `to ${h.args.to}`, h.attempts > 1 && `tried ${h.attempts} times`].filter(Boolean).join(', ') : h.state === 'error' ? String(h.result) : '';
    const said = job.decisions.find((d) => d.seq === h.seq);
    return el('li', `step ${kind}`, el('div', '', el('strong', '', name), note && el('small', '', note), said && el('small', 'said', `${said.who} answered ${said.answer ? 'it happened' : 'it did not happen'} at ${clock(said.at)}`)), el('span', 'stamp', label));
  });
  if (!steps.length) steps.push(el('li', 'empty', 'No steps yet.'));

  let ask = null;
  if (unsure) {
    const answer = (happened) => act(() => api.resolve(job.id, { happened, seq: unsure.seq, by: 'You' }), happened ? 'Marked as happened. It will not be sent again.' : 'Marked as not happened. Sending it now.');
    ask = el('div', 'ask',
      el('h3', '', `Did this ${words(unsure.name).toLowerCase()} happen?`),
      el('p', '', 'The connection broke before an answer came. Check with the other side, then tell the engine. It will not guess.'),
      el('div', 'row', button('Yes, it happened', 'primary', () => answer(true)), button('No, send it', 'plain', () => answer(false))),
      el('p', 'fine', `Reference to search for: ${job.id}:${unsure.seq}`));
  } else if (job.status === 'waiting') {
    const approve = (yes) => act(() => api.approve(job.id, { name: job.waitingFor, yes, by: 'You' }), yes ? 'Approved.' : 'Declined. Nothing will be sent.');
    ask = el('div', 'ask',
      el('h3', '', `Approve ${money(job.input?.amount) || 'this job'}${job.input?.to ? ` to ${job.input.to}` : ''}?`),
      el('p', '', 'Nothing is sent until you answer.'),
      el('div', 'row', button('Approve', 'primary', () => approve(true)), button('Decline', 'plain', () => approve(false))));
  } else if (job.error) ask = el('div', 'ask', el('h3', '', 'What went wrong'), el('p', '', job.error));
  if (ask && busy) ask.querySelectorAll('button').forEach((b) => (b.disabled = true));

  box.replaceChildren(...[
    button('All jobs', 'back', () => { open = null; refresh(); }),
    el('h2', '', title(job)),
    el('p', 'meta', `${STATE[job.status]}. ${job.id}`),
    ask,
    el('ol', 'register', ...steps),
  ].filter(Boolean));
}

addEventListener('popstate', () => { if (open && !location.hash) { open = null; refresh(); } });
await refresh();
setInterval(() => { if (!busy) refresh(); }, 1500);
