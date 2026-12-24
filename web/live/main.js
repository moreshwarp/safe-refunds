import { play, BILL, STEPS } from './world.js';

const $ = (s, root = document) => root.querySelector(s);
const rupees = (n) => `₹${n.toLocaleString('en-IN')}`;
const lane = (L) => $(`#${L}`);
const INTRO = {
  crash: 'The computer crashes just after the money is sent.',
  lost: 'The money is sent, but the bank’s reply never arrives.',
  ask: 'The reply is lost, and this bank has no way to check.',
  normal: 'Nothing goes wrong.',
};
let turn = 0;

const ui = {
  step(L, name, state) { $(`[data-step="${name}"]`, lane(L)).className = state; },
  say(L, text) { $('.say', lane(L)).textContent = text; },
  trouble(L, text) { const t = $('.trouble', lane(L)); t.textContent = text ?? ''; lane(L).classList.toggle('hit', Boolean(text)); },
  clear(L) { lane(L).querySelectorAll('li').forEach((li) => (li.className = '')); },
  money(L, times) {
    const box = $('.account', lane(L));
    $('output', box).textContent = rupees(BILL.amount * times);
    box.classList.toggle('double', times > 1);
    const coin = document.createElement('i'); coin.className = 'coin'; coin.textContent = '₹'; box.append(coin); setTimeout(() => coin.remove(), 900);
  },
  verdict(L, good, text) { const v = $('.verdict', lane(L)); v.textContent = text; v.className = `verdict ${good ? 'good' : 'bad'}`; $('.say', lane(L)).textContent = ''; },
  ask(L) {
    const box = $('.ask', lane(L)); box.hidden = false;
    return new Promise((done) => box.querySelectorAll('button').forEach((b) => (b.onclick = () => { box.hidden = true; done(b.value === 'yes'); })));
  },
};

function run(kind) {
  const mine = ++turn;
  for (const L of ['plain', 'engine']) {
    ui.clear(L); ui.trouble(L, null); ui.say(L, '');
    $('.verdict', lane(L)).className = 'verdict'; $('.verdict', lane(L)).textContent = '';
    $('.ask', lane(L)).hidden = true;
    $('.account output', lane(L)).textContent = '₹0'; $('.account', lane(L)).classList.remove('double');
  }
  document.querySelectorAll('#cases button').forEach((b) => b.setAttribute('aria-pressed', b.value === kind));
  $('#intro').textContent = INTRO[kind];
  play(kind, ui, () => mine === turn).catch((e) => { console.error(e); $('#intro').textContent = 'Something went wrong. Reload the page.'; });
}

for (const L of ['plain', 'engine']) $('ol', lane(L)).replaceChildren(...STEPS.map(([name, label]) => { const li = document.createElement('li'); li.dataset.step = name; li.textContent = label; return li; }));
document.querySelectorAll('#cases button').forEach((b) => (b.onclick = () => run(b.value)));
// Start the story when it comes into view, so it is not over before anyone sees it.
const watch = new IntersectionObserver(([e]) => { if (e.isIntersecting) { watch.disconnect(); if (!turn) run('crash'); } }, { threshold: 0.15 });
watch.observe($('.lanes'));
