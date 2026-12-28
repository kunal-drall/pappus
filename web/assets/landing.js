// Landing page: live data from the Pappus API.

import { formatAmount } from '/assets/money.js';

const SVG = 'http://www.w3.org/2000/svg';
const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const EXPLORER = 'https://stellar.expert/explorer/testnet';

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

async function getJson(path, init) {
  const res = await fetch(path, init);
  const body = await res.json();
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

const number = (value, digits = 2) =>
  Number(value).toLocaleString('en-US', { maximumFractionDigits: digits, minimumFractionDigits: 0 });
// Amounts are cut, never rounded up: a floor must not read higher than it is.
const money = (value) => formatAmount(value, { max: 2, min: 2 });

function percent(bps) {
  const abs = Math.abs(bps);
  if (abs >= 9950) return 'over 99%';
  return `${(abs / 100).toFixed(abs < 100 ? 2 : 1)}%`;
}

function el(name, attrs = {}, parent) {
  const node = document.createElementNS(SVG, name);
  for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
  if (parent) parent.appendChild(node);
  return node;
}

function whenVisible(node) {
  return new Promise((resolve) => {
    if (!('IntersectionObserver' in window)) return resolve();
    const io = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) {
        io.disconnect();
        resolve();
      }
    }, { threshold: 0.25 });
    io.observe(node);
  });
}

// --- Seeds on the wind ------------------------------------------------------

function renderDrift() {
  const host = $('drift');
  let s = 7;
  const rand = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  const seeds = [];
  for (let i = 0; i < 14; i++) {
    const size = 14 + rand() * 34;
    const style = [
      `--x:${(-8 + rand() * 70).toFixed(1)}%`,
      `--y:${(28 + rand() * 72).toFixed(1)}%`,
      `--s:${size.toFixed(0)}px`,
      `--o:${(0.12 + (size / 48) * 0.3).toFixed(2)}`,
      `--d:${(30 + rand() * 26).toFixed(0)}s`,
      `--delay:-${(rand() * 40).toFixed(0)}s`,
    ].join(';');
    seeds.push(`<svg viewBox="0 0 32 32" style="${style}"><use href="/assets/seed.svg#seed"/></svg>`);
  }
  host.innerHTML = seeds.join('');
}

// --- Live send widget -------------------------------------------------------

const send = { to: 'EURC', request: 0, timer: 0 };

function setVerdict(cls, html) {
  const verdict = $('send-verdict');
  verdict.className = `send-verdict ${cls}`;
  verdict.innerHTML = html;
}

async function quoteWidget() {
  const id = ++send.request;
  const raw = $('send-amount').value.replace(/[,\s]/g, '');
  const amount = Number(raw);
  const to = send.to;
  $('send-coin').textContent = to;
  $('send-coin-dot').className = `coin-dot ${to.toLowerCase()}`;
  if (!raw || !Number.isFinite(amount) || amount <= 0 || amount > 1_000_000) {
    $('send-min').textContent = '—';
    setVerdict('', 'Enter an amount up to 1,000,000 USDC.');
    return;
  }
  setVerdict('', 'Asking Stellar mainnet…');
  try {
    const q = await getJson('/v1/quotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ network: 'mainnet', from: 'USDC', to, amount: String(amount) }),
    });
    if (id !== send.request) return;
    const top = q.best ?? q.routes?.[0] ?? null;
    const rate = Number(q.reference.rate);
    $('send-min').textContent = q.minOut ? money(q.minOut) : '—';
    $('send-ref').textContent = `1 USDC = ${number(rate, rate < 10 ? 4 : 2)} ${to}`;
    $('send-ref').title = q.reference.basis === 'market' ? 'What the coins trade at, checked against the official rate' : 'The official exchange rate';
    $('send-floor-rule').textContent = `Reference less ${(q.toleranceBps / 100).toLocaleString('en-US')}%`;
    $('send-best').textContent = top
      ? `${money(top.amountOut)} ${to} (${top.deviationBps >= 0 ? '+' : '−'}${percent(top.deviationBps)})`
      : 'No route';
    const row = $('send-min').closest('.send-row');
    const when = new Date(q.quotedAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
    if (q.verdict === 'ok') {
      row.classList.remove('refused');
      const margin = ((Number(top.amountOut) - Number(q.minOut)) / Number(q.minOut)) * 100;
      setVerdict('ok', `Settles: the best route clears the floor by ${margin.toFixed(2)}%.<small>Live from Stellar mainnet at ${when} UTC.</small>`);
    } else {
      row.classList.add('refused');
      const why = top
        ? `the best route pays ${percent(top.deviationBps)} under the reference rate`
        : 'no route on the exchange can deliver it';
      const safe = Number(q.maxSafe?.amount ?? 0);
      const retry =
        safe >= 1
          ? ` <button type="button" class="send-retry" data-amount="${Math.floor(safe)}">Try ${number(Math.floor(safe), 0)} USDC</button>`
          : '';
      setVerdict('bad', `Refused: ${why}, below the floor. Nothing would change hands.<small>Live from Stellar mainnet at ${when} UTC.${safe >= 1 ? ` Up to ${number(safe, 2)} USDC clears the floor right now.` : ' No size clears the floor right now.'}</small>${retry}`);
    }
  } catch (error) {
    if (id !== send.request) return;
    $('send-min').textContent = '—';
    setVerdict('bad', `Could not quote just now: ${esc(error.message)}`);
  }
}

function bindWidget() {
  $('send-to').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-to]');
    if (!button) return;
    send.to = button.dataset.to;
    for (const b of $('send-to').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b === button));
    quoteWidget();
  });
  $('send-amount').addEventListener('blur', (event) => {
    const n = Number(event.target.value.replace(/[,\s]/g, ''));
    if (Number.isFinite(n) && n > 0) event.target.value = n.toLocaleString('en-US', { maximumFractionDigits: 7 });
  });
  $('send-amount').addEventListener('input', () => {
    clearTimeout(send.timer);
    send.timer = setTimeout(quoteWidget, 450);
  });
  $('send-verdict').addEventListener('click', (event) => {
    const button = event.target.closest('.send-retry');
    if (!button) return;
    $('send-amount').value = number(Number(button.dataset.amount), 0);
    quoteWidget();
  });
  $('send').addEventListener('submit', (event) => {
    event.preventDefault();
    quoteWidget();
  });
  quoteWidget();
}

// --- The floor ---------------------------------------------------------------

function describe(probe) {
  const settles = probe.verdict === 'ok';
  const title = `${number(probe.amount, 0)} ${probe.from} to ${probe.to}`;
  let detail;
  if (probe.verdict === 'error') detail = 'no answer from the network';
  else if (probe.offered === null) detail = 'refused: no route at all';
  else if (settles) detail = `${probe.deviationBps >= 0 ? '+' : '−'}${percent(probe.deviationBps)} vs reference`;
  else detail = `refused: ${percent(probe.deviationBps)} under`;
  const sentence =
    probe.offered === null
      ? 'No route on the exchange, so nothing is offered.'
      : `Offered ${number(probe.offered)} ${probe.to} against a floor of ${number(probe.floor)}, ${
          settles ? `${probe.deviationBps >= 0 ? 'above' : 'below'} the reference by ${percent(probe.deviationBps)}` : `${percent(probe.deviationBps)} under the reference`
        }.`;
  return { settles, title, detail, sentence };
}

const W = 1400;
const H = 470;
const REF_Y = 205;
const FLOOR_BPS = -50;
const scale = (bps) => Math.sign(bps) * Math.log10(1 + Math.abs(bps) / 5);
const yOf = (bps) => REF_Y - Math.max(-3.4, Math.min(2.4, scale(bps))) * 42;

function drawSeed(parent) {
  const g = el('g', {}, parent);
  const filaments = el('g', { class: 'filament' }, g);
  el('path', { d: 'M0 14 V-12', class: 'filament' }, filaments);
  for (let i = 0; i < 11; i++) {
    const a = (-160 + i * 14) * (Math.PI / 180);
    const x = Math.cos(a) * 27;
    const y = -12 + Math.sin(a) * 27;
    el('path', { d: `M0 -12 L${x.toFixed(1)} ${y.toFixed(1)}`, class: 'filament' }, filaments);
    el('circle', { cx: x.toFixed(1), cy: y.toFixed(1), r: 1.3, class: 'filament' }, filaments);
  }
  el('ellipse', { cx: 0, cy: 22, rx: 3.6, ry: 8.5, class: 'achene' }, g);
  return g;
}

function renderFloor(pulse) {
  const band = $('floor-band');
  const list = $('floor-list');
  const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, preserveAspectRatio: 'xMidYMid meet', role: 'presentation' });
  const floorY = yOf(FLOOR_BPS);
  el('rect', { x: 0, y: floorY, width: W, height: H - floorY, class: 'zone-refused' }, svg);
  el('line', { x1: 0, x2: W, y1: floorY, y2: floorY, class: 'line-floor' }, svg);
  const axis = (y, lines, cls) =>
    lines.forEach((line, i) => (el('text', { x: 28, y: y + i * 17, class: `axis-label ${cls}` }, svg).textContent = line));
  axis(floorY - 44, ['Clears its', 'floor: settles'], '');
  axis(floorY + 24, ['Guard floor:', 'reference less', "the pair's tolerance"], 'floor-label');

  const probes = pulse.probes;
  const left = 260;
  const step = (W - left - 80) / Math.max(1, probes.length - 1);
  const animations = [];
  probes.forEach((probe, i) => {
    const { settles, title, detail, sentence } = describe(probe);
    const x = left + i * step;
    // Height is the margin over the probe's own floor (pairs differ: 0.5%, or 2% for ARS),
    // so every seed above the line settles and every seed below it is refused.
    const overFloor = (probe.deviationBps ?? -10000) + (probe.toleranceBps ?? -FLOOR_BPS);
    const y = probe.offered === null ? H - 120 : yOf(FLOOR_BPS + overFloor);
    const seedLayer = el('g', { class: settles ? 'settled' : 'refused' }, svg);
    const seed = drawSeed(seedLayer);
    const tilt = settles ? 0 : 28;
    seed.style.transform = `translate(${x}px, ${y}px) rotate(${tilt}deg)`;
    const label = el('g', {}, seedLayer);
    const ly = settles ? Math.max(y - 70, 26) : Math.min(y + 50, H - 26);
    el('text', { x, y: ly, 'text-anchor': 'middle', class: 'seed-label' }, label).textContent = title;
    el('text', { x, y: ly + 18, 'text-anchor': 'middle', class: 'seed-detail' }, label).textContent = detail;

    if (!reduceMotion) {
      // The seeds ride in on the wind; the refused ones fall through the floor.
      const startY = settles ? y - 50 : Math.min(y, floorY - 40);
      const frames = settles
        ? [
            { transform: `translate(${x - 320}px, ${startY}px) rotate(-14deg)`, opacity: 0 },
            { transform: `translate(${x - 60}px, ${y - 18}px) rotate(5deg)`, opacity: 1, offset: 0.7 },
            { transform: `translate(${x}px, ${y}px) rotate(0deg)`, opacity: 1 },
          ]
        : [
            { transform: `translate(${x - 320}px, ${startY - 50}px) rotate(-14deg)`, opacity: 0 },
            { transform: `translate(${x - 20}px, ${startY}px) rotate(0deg)`, opacity: 1, offset: 0.55 },
            { transform: `translate(${x}px, ${y}px) rotate(${tilt}deg)`, opacity: 1 },
          ];
      seed.style.opacity = '0';
      label.style.opacity = '0';
      animations.push(() => {
        seed.style.opacity = '';
        label.style.opacity = '';
        seed.animate(frames, { duration: 2200, delay: 100 + i * 150, easing: 'cubic-bezier(.22,.7,.25,1)', fill: 'backwards' });
        label.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 500, delay: 1800 + i * 150, fill: 'backwards' });
      });
    }

    const li = document.createElement('li');
    li.innerHTML = `<strong>${esc(title)}</strong><span class="status ${settles ? 'settles' : 'refused'}">${settles ? 'Settles' : 'Refused'}</span><span class="fine">${esc(sentence)}</span>`;
    list.appendChild(li);
  });
  band.replaceChildren(svg);
  if (animations.length) whenVisible(band).then(() => animations.forEach((run) => run()));

  const settled = probes.filter((p) => p.verdict === 'ok').length;
  const when = new Date(pulse.measuredAt).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', timeZone: 'UTC' });
  $('floor-status').textContent = `Measured on Stellar mainnet at ${when} UTC: ${settled} of ${probes.length} quotes clear the floor.`;
}

// --- Guard sample ------------------------------------------------------------

function highlight(json) {
  return esc(json)
    .replace(/(&quot;[^&]*?&quot;)(\s*:)/g, '<span class="k">$1</span>$2')
    .replace(/:\s(&quot;[^&]*?&quot;)/g, ': <span class="s">$1</span>')
    .replace(/:\s(-?\d+(?:\.\d+)?)/g, ': <span class="s">$1</span>');
}

async function renderQuoteSample() {
  const target = $('quote-sample');
  try {
    const q = await getJson('/v1/quotes', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ network: 'mainnet', from: 'USDC', to: 'EURC', amount: '1000' }),
    });
    const sample = {
      verdict: q.verdict,
      minOut: q.minOut,
      best: q.best && { venue: q.best.venue, amountOut: q.best.amountOut, deviationBps: q.best.deviationBps },
      reference: {
        rate: q.reference.rate,
        officialRate: q.reference.officialRate,
        basisBps: q.reference.basisBps,
        feedsUsed: q.reference.feedsUsed,
        source: q.reference.source,
      },
    };
    target.innerHTML = `<span class="c">// live response, ${esc(new Date(q.quotedAt).toUTCString().slice(17, 22))} UTC</span>\n${highlight(JSON.stringify(sample, null, 2))}`;
  } catch (error) {
    target.textContent = `// could not reach mainnet just now: ${error.message}`;
  }
}

// --- Corridors ---------------------------------------------------------------

async function renderCorridors() {
  const body = $('corridor-rows');
  try {
    const { corridors } = await getJson('/v1/corridors?network=mainnet');
    body.innerHTML = corridors
      .map((c) => {
        const safe = c.onChain ? Number(c.onChain.maxSafeUsdc) : null;
        const cash = c.cashOut;
        const fee =
          cash.feeFixed !== null || cash.feePercent !== null
            ? `${number(cash.feeFixed ?? 0, Number(cash.feeFixed ?? 0) % 1 ? 2 : 0)} ${esc(c.currency)} + ${cash.feePercent ?? 0}%`
            : 'Not published';
        const limits =
          cash.minAmount !== null ? `${number(cash.minAmount, 0)} to ${number(cash.maxAmount, 0)} ${esc(c.currency)} per payout` : '';
        return `<tr>
          <td><span class="country">${esc(c.country)}</span><span class="sub">${c.currency === c.token.code ? `${esc(c.currency)} on Stellar` : `${esc(c.currency)} as ${esc(c.token.code)} on Stellar`}</span></td>
          <td class="num" data-label="Official rate, per USD"><span class="figure">${c.reference.perUsd ? number(c.reference.perUsd, 2) : '—'}</span><span class="sub">Reflector FX</span></td>
          <td class="num" data-label="Converts safely now"><span class="figure safe ${safe ? '' : 'zero'}">${safe === null ? 'Unknown' : safe ? `${number(safe, 0)} USDC` : 'None now'}</span><span class="sub">${safe ? 'on the Stellar exchange' : 'liquidity is below the floor'}</span></td>
          <td data-label="Cash-out">${esc(cash.anchor)}, ${esc(cash.payout.toLowerCase())}<span class="sub"><span class="status ${cash.live ? 'settles' : 'refused'}">${cash.live ? 'Payouts open' : 'Payouts closed'}</span></span></td>
          <td data-label="Anchor fee">${fee}<span class="sub">${limits}</span></td>
        </tr>`;
      })
      .join('');
  } catch (error) {
    body.innerHTML = `<tr><td colspan="5" class="muted">Could not reach mainnet just now (${esc(error.message)}). Reload to try again.</td></tr>`;
  }
}

// --- Cross-chain route -------------------------------------------------------

function renderRoute() {
  const svg = $('route');
  const node = (x, y, w, title, sub, cls = '') => {
    const g = el('g', { class: `node ${cls}` }, svg);
    el('rect', { x, y, width: w, height: 58, rx: 14 }, g);
    el('text', { x: x + 16, y: y + 25 }, g).textContent = title;
    el('text', { x: x + 16, y: y + 43, class: 'sub' }, g).textContent = sub;
    return { x, y, w, h: 58 };
  };
  const wire = (d) => el('path', { d, class: 'wire' }, svg);
  const sources = [
    node(16, 36, 150, 'Ethereum', 'USDC burned'),
    node(16, 171, 150, 'Base', 'USDC burned'),
    node(16, 306, 150, 'Arc', 'USDC burned'),
  ];
  const circle = { x: 212, y: 171, w: 132 };
  const stellar = { x: 368, y: 92, w: 136 };
  const account = { x: 368, y: 250, w: 136 };
  for (const s of sources) wire(`M${s.x + s.w} ${s.y + 29} C ${s.x + s.w + 30} ${s.y + 29}, ${circle.x - 30} 200, ${circle.x} 200`);
  wire(`M${circle.x + circle.w} 200 C ${circle.x + circle.w + 20} 200, ${stellar.x - 26} 121, ${stellar.x} 121`);
  wire(`M${stellar.x + stellar.w / 2} ${stellar.y + 58} L ${account.x + account.w / 2} ${account.y}`);
  node(circle.x, circle.y, circle.w, 'Circle', 'attests the burn');
  node(stellar.x, stellar.y, stellar.w, 'Stellar', 'USDC minted', 'stellar');
  node(account.x, account.y, account.w, 'Pappus Account', 'hook delivers', 'account');
  for (const [cx, cy] of [
    [circle.x, 200],
    [stellar.x, 121],
    [account.x + account.w / 2, account.y],
  ]) el('circle', { cx, cy, r: 4, class: 'pulse-dot' }, svg);
}

// --- Proof and the recorded run ----------------------------------------------

const txLink = (hash, text = 'View transaction') => `<a href="${EXPLORER}/tx/${esc(hash)}">${esc(text)}</a>`;
const isHash = (value) => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value);
const sentenceCase = (s) => s.charAt(0).toUpperCase() + s.slice(1);
const REFUSAL_LABELS = { PER_TX_LIMIT_EXCEEDED: 'Over per-payment cap', RECIPIENT_NOT_ALLOWED: 'Payee not allowed' };

async function renderProof() {
  const transcript = $('transcript');
  const rows = $('proof-rows');
  try {
    const { deployment, demo, swaps } = await getJson('/v1/proof');
    const a = demo?.account;
    if (a) {
      const R = ['R', 'Relayer', ''];
      const F = ['F', 'Faucet', ''];
      const O = ['O', 'Owner, ML-DSA-44', 'owner'];
      const A = ['A', 'Agent, Ed25519', 'agent'];
      const steps = [
        [R, 'Creates the account from the owner’s public key', a.created],
        [F, 'Sends 25 test USDC and 5 XLM', a.faucet],
        [O, 'Adds an agent key: 10 USDC a day, at most 5 a payment, one payee, 7 days', a.addAgent],
        [A, 'Pays 4 USDC', a.agentSpend4],
        [A, 'Pays 5 USDC', a.agentSpend5],
        [A, 'Tries 3 more USDC, past its daily 10', a.agentOverLimit],
        [A, 'Tries one 6 USDC payment, over its cap of 5', a.agentOverPerTx],
        [A, 'Tries 1 USDC to an address not on its list', a.agentWrongRecipient],
        [A, 'Tries 1 XLM, a token it was not given', a.agentWrongToken],
        [O, 'Pays 3 USDC with no limit', a.ownerSpend3],
        [O, 'Revokes every agent at once', a.revokeAll ?? a.removeAgent],
        [A, 'Tries 1 USDC after the revoke', a.revokedAgent],
      ];
      transcript.innerHTML = steps
        .filter(([, , result]) => result !== undefined && result !== null)
        .map(
          ([[mark, who, cls], what, result]) => `<li><span class="who-mark ${cls}" aria-hidden="true">${mark}</span><span class="what"><small>${esc(who)}</small>${esc(what)}</span>${
            isHash(result)
              ? `<a href="${EXPLORER}/tx/${esc(result)}"><span class="status settles">Settled</span></a>`
              : `<span class="status refused" title="Refused by the account contract">${esc(REFUSAL_LABELS[result] ?? sentenceCase(String(result).replaceAll('_', ' ').toLowerCase()))}</span>`
          }</li>`,
        )
        .join('');
    }
    const proof = [];
    if (deployment?.guard) {
      proof.push(['FX Guard contract', `<a class="hash" href="${EXPLORER}/contract/${esc(deployment.guard.contract)}">${esc(deployment.guard.contract)}</a>`]);
      proof.push(['Guard pairs set, reading Reflector testnet oracles', Object.values(deployment.guard.set_pair_txs ?? {}).map((h) => txLink(h, h.slice(0, 12))).join(', ')]);
    }
    if (deployment?.wasm) {
      proof.push(['Pappus Account contract code (wasm sha-256)', `<span class="hash">${esc(deployment.wasm.pq_account)}</span> ${txLink(deployment.pq_account_upload_tx, 'upload')}`]);
    }
    if (demo?.guardRefusal?.tx) {
      const codes = demo.guardRefusal.resultCodes?.operations?.join(', ') ?? '';
      proof.push(['A payment the network refused below the floor', `${txLink(demo.guardRefusal.tx, demo.guardRefusal.tx.slice(0, 16))} <span class="fine">${esc(codes)}</span>`]);
      $('refusal-proof').innerHTML = `On testnet the exchange offered almost nothing for 10 USDC, so the payment carried a floor of ${esc(demo.guardRefusal.floor)} EURC and the network refused it: ${txLink(demo.guardRefusal.tx, 'see the failed transaction')}.`;
    }
    if (a?.address) {
      proof.push(['A post-quantum account from the recorded run', `<a class="hash" href="${EXPLORER}/contract/${esc(a.address)}">${esc(a.address)}</a>`]);
      if (isHash(a.addAgent)) proof.push(['Owner authorization signed with ML-DSA-44, verified on-chain', txLink(a.addAgent, a.addAgent.slice(0, 16))]);
    }
    const contract = (id) => `<a class="hash" href="${EXPLORER}/contract/${esc(id)}">${esc(id.slice(0, 8))}…${esc(id.slice(-4))}</a>`;
    const pools = Object.entries(deployment?.pools ?? {});
    if (pools.length) proof.push(['FX Pool contracts: USDC against each currency at the oracle’s rate', pools.map(([code, p]) => `${esc(code)} ${contract(p.contract)}`).join(', ')]);
    if (deployment?.router?.contract) proof.push(['FX Router: one currency for another, paid to any account', contract(deployment.router.contract)]);
    if (deployment?.hedge?.contract) proof.push(['FX Hedge contract: rate locks settled at the oracle’s fixing', contract(deployment.hedge.contract)]);
    const best = swaps?.bestExecution;
    if (isHash(best?.tx)) {
      proof.push([
        best.venue === 'stellar_dex' ? 'A swap the order book filled because it beat the pool, floored at the pool’s price' : 'A swap at the oracle’s rate',
        `${txLink(best.tx, best.tx.slice(0, 16))} <span class="fine">${esc(Number(best.sold.amount))} ${esc(best.sold.asset)} for ${esc(Number(best.received).toLocaleString('en-US', { maximumFractionDigits: 2 }))} ARS; pool ${esc(Number(best.pool).toLocaleString('en-US', { maximumFractionDigits: 2 }))}</span>`,
      ]);
    }
    for (const paid of swaps?.payInTheirCurrency ?? []) {
      if (!isHash(paid.tx)) continue;
      proof.push([
        `${Number(paid.sold.amount).toLocaleString('en-US')} ${paid.sold.asset} paid a supplier in reais, in one transaction`,
        `${txLink(paid.tx, paid.tx.slice(0, 16))} <span class="fine">${esc(Number(paid.delivered).toLocaleString('en-US', { maximumFractionDigits: 2 }))} BRL delivered</span>`,
      ]);
    }
    rows.innerHTML = proof.map(([k, v]) => `<tr><th scope="row">${esc(k)}</th><td>${v}</td></tr>`).join('') || '<tr><td class="muted">Nothing deployed yet: run npm run deploy.</td></tr>';
  } catch (error) {
    rows.innerHTML = `<tr><td class="muted">${esc(error.message)}</td></tr>`;
  }
}

// The bar is night over the hero and turns to paper once the hero scrolls away.
function bindTopbar() {
  const bar = document.querySelector('.topbar');
  const hero = document.querySelector('.hero');
  if (!('IntersectionObserver' in window)) return;
  new IntersectionObserver(([entry]) => bar.classList.toggle('night', entry.isIntersecting), { rootMargin: '-72px 0px 0px 0px' }).observe(hero);
}

bindTopbar();
renderDrift();
bindWidget();
renderRoute();
getJson('/v1/pulse')
  .then(renderFloor)
  .catch((error) => {
    $('floor-status').textContent = `Could not measure mainnet just now (${error.message}).`;
  });
renderQuoteSample();
renderCorridors();
renderProof();
