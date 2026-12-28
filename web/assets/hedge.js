// Rate locks (/app#lock, or app.pappus.dev): price a hedge with the FX Hedge contract, draw what it
// settles at any rate on the day, and open and settle it from the business's wallet.
// Money and rates stay decimal strings or BigInt; plain numbers only place the chart.

import { wallets, walletById, varial, checkNetwork, WalletError } from '/assets/wallet.js';

const NETWORK = 'testnet';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (s, n = 4) => (s && s.length > n * 2 + 1 ? `${s.slice(0, n)}…${s.slice(-n)}` : s);

const state = {
  markets: null,
  quote: null,
  quoting: false,
  error: null,
  found: {},
  wallet: null, // a wallet id from wallet.js, or 'manual'
  account: '',
  phase: 'idle', // idle | building | signing | submitting | confirming | locked
  built: null,
  quotedTerms: null, // the terms the shown quote is for; a lock uses exactly these
  locked: null,
  locks: null,
  settling: null,
  scrub: 10,
};

// --- Decimal strings ------------------------------------------------------------------

/** "1627.82" at `decimals` places, as BigInt units. */
function units(value, decimals) {
  const [whole, fraction = ''] = String(value).replace('-', '').split('.');
  const n = BigInt(whole || '0') * 10n ** BigInt(decimals) + BigInt((fraction + '0'.repeat(decimals)).slice(0, decimals) || '0');
  return String(value).startsWith('-') ? -n : n;
}
const RATE = 14;
const USDC = 7;

/** USDC from a decimal string or stroops, to two places, rounded half away from zero. */
function money(value) {
  const stroops = typeof value === 'bigint' ? value : units(value, USDC);
  const neg = stroops < 0n;
  const cents = (neg ? -stroops : stroops) / 100_000n; // cut, never rounded up
  const whole = new Intl.NumberFormat('en-US').format(cents / 100n);
  return `${neg && cents > 0n ? '−' : ''}${whole}.${String(cents % 100n).padStart(2, '0')}`;
}

/** A rate for reading: more places for small rates. */
function rate(value) {
  const n = Number(value);
  const digits = n >= 100 ? 2 : n >= 1 ? 4 : 5;
  return new Intl.NumberFormat('en-US', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
}

/** Dollars times a rate, in the currency, to two places. */
function local(amount, r) {
  const cents = (units(amount, USDC) * units(r, RATE)) / 10n ** 19n; // 7 + 14 decimals down to 2
  return `${new Intl.NumberFormat('en-US').format(cents / 100n)}.${String(cents % 100n).padStart(2, '0')}`;
}

/** What the business receives beyond its margin at `fixing`: the contract's settlement. */
function settlement(side, notional, locked, fixing, margin) {
  const diff = side === 'buy_usd' ? fixing - locked : locked - fixing;
  const num = notional * diff;
  const raw = num >= 0n ? num / fixing : -((-num + fixing - 1n) / fixing);
  return raw > margin ? margin : raw < -margin ? -margin : raw;
}

const when = (iso) => {
  const d = new Date(iso);
  const sameYear = d.getFullYear() === new Date().getFullYear();
  return d.toLocaleString(undefined, { month: 'short', day: 'numeric', ...(sameYear ? {} : { year: 'numeric' }), hour: '2-digit', minute: '2-digit' });
};

// --- API ------------------------------------------------------------------------------

async function api(path, body) {
  const res = await fetch(path, body ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) } : {});
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(json.error?.message ?? `HTTP ${res.status}`), { code: json.error?.code ?? 'HTTP_ERROR', status: res.status, details: json.error?.details });
  return json;
}

/** Runs a read again, twice at most, when the network or a Stellar service hiccups. */
async function retried(task, stillWanted = () => true) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await task();
    } catch (error) {
      const transient = !error.status || error.status >= 500;
      if (!transient || attempt >= 2 || !stillWanted()) throw error;
      await new Promise((resolve) => setTimeout(resolve, 800 * 2 ** attempt));
    }
  }
}

function terms() {
  const f = $('terms');
  return {
    network: NETWORK,
    currency: state.currency,
    side: f.side.value,
    amount: f.amount.value.trim().replace(/,/g, ''),
    tenor: f.tenor.value,
    capPercent: f.cap.value,
  };
}

function problem(error) {
  if (!error) return '';
  const hints = {
    INSUFFICIENT_BALANCE: 'Lower the amount or the margin to fit what you hold, or get more test USDC: <a href="#home">Get test money</a> on Home (once an hour), or <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com</a> (Stellar testnet).',
    SOURCE_NOT_FOUND: 'This account isn’t on testnet yet. <a href="#home">Get test money</a> on Home opens it.',
    POOL_EXHAUSTED: 'The pool can’t reserve that much right now. Try a smaller amount or margin.',
    RATE_MOVED: 'The oracle moved the rate past your limit. The quote has been refreshed: try again.',
  };
  // Failures that aren't about the request get plain words, not a server's.
  const message = !error.status || error.status >= 500 ? 'The Stellar testnet didn’t answer just now.' : error.message;
  const hint = hints[error.code] ?? (!error.status || error.status >= 500 ? 'Try again in a moment.' : '');
  return `<div class="problem" role="alert"><p>${esc(message)}</p>${hint ? `<p class="hint">${hint}</p>` : ''}</div>`;
}

// --- Markets and quote ----------------------------------------------------------------

async function loadMarkets() {
  try {
    state.markets = await retried(() => api(`/v1/hedges/markets?network=${NETWORK}`));
  } catch (error) {
    $('quote').innerHTML = problem(error);
    return;
  }
  state.currency ??= 'ARS';
  const box = $('currencies');
  box.insertAdjacentHTML(
    'beforeend',
    state.markets.markets
      .map(
        (m) => `<label><input type="radio" name="currency" value="${esc(m.currency)}"${m.currency === state.currency ? ' checked' : ''}>
          <span>${esc(m.currency)}<small>${m.spot ? rate(m.spot) : 'no rate'}</small></span></label>`,
      )
      .join(''),
  );
  box.addEventListener('change', (e) => {
    state.currency = e.target.value;
    names();
    requote();
  });
  names();
  requote();
}

const NAMES = { ARS: 'peso', BRL: 'real', MXN: 'peso', EUR: 'euro' };
function names() {
  for (const el of document.querySelectorAll('[data-currency-name]')) el.textContent = NAMES[state.currency] ?? 'currency';
}

let timer = 0;
let seq = 0;
function requote() {
  clearTimeout(timer);
  state.quoting = true;
  state.built = null;
  timer = setTimeout(async () => {
    const mine = ++seq;
    const asked = terms();
    try {
      const q = await retried(() => api('/v1/hedges/quote', asked), () => mine === seq);
      if (mine !== seq) return;
      state.quote = q;
      state.quotedTerms = asked;
      state.error = null;
    } catch (error) {
      if (mine !== seq) return;
      state.quote = null;
      state.error = error;
    }
    state.quoting = false;
    renderQuote();
    renderAct();
  }, 250);
  renderQuote();
  // The lock button names the shown rate, so it waits for the new quote.
  renderAct();
}

function renderQuote() {
  const q = state.quote;
  const box = $('quote');
  if (!q) {
    box.innerHTML = state.error ? problem(state.error) : '<p class="muted">Pricing…</p>';
    $('chart').hidden = true;
    document.querySelector('.scrub').hidden = true;
    return;
  }
  const buying = q.side === 'buy_usd';
  box.classList.toggle('stale', state.quoting);
  box.innerHTML = `
    <p class="quote-label">Your rate on ${esc(when(q.maturesAt))}</p>
    <p class="quote-rate"><span class="num">${esc(rate(q.rate))}</span> <span class="unit">${esc(q.currency)} per US dollar</span></p>
    <dl class="quote-facts">
      <div><dt>Today</dt><dd>${esc(rate(q.spot))}</dd></div>
      <div><dt>You put up</dt><dd>${esc(money(q.margin))} USDC</dd></div>
      <div><dt>${esc(money(q.amount))} USD ${buying ? 'costs you' : 'brings you'}</dt><dd>${esc(local(q.amount, q.rate))} ${esc(q.currency)}</dd></div>
    </dl>`;
  $('chart').hidden = false;
  document.querySelector('.scrub').hidden = false;
  draw();
}

// --- The payoff chart -----------------------------------------------------------------

function draw() {
  const q = state.quote;
  if (!q) return;
  const svg = $('chart-svg');
  const W = Math.max(280, Math.round(svg.clientWidth || 600));
  const H = Math.max(200, Math.round(svg.clientHeight || 260));
  svg.setAttribute('viewBox', `0 0 ${W} ${H}`);
  const pad = { l: 14, r: 14, t: 26, b: 34 };
  const R = units(q.rate, RATE);
  const M = units(q.margin, USDC);
  const N = units(q.amount, USDC);
  const lo = 0.75;
  const hi = 1.25;
  const at = (k) => (R * BigInt(Math.round(k * 10_000))) / 10_000n; // a rate k times the locked rate
  const x = (k) => pad.l + ((k - lo) / (hi - lo)) * (W - pad.l - pad.r);
  const y = (received) => pad.t + (1 - Number(received) / Number(2n * M)) * (H - pad.t - pad.b);
  const received = (k) => M + settlement(q.side, N, R, at(k), M);

  const pts = [];
  for (let i = 0; i <= 120; i++) {
    const k = lo + ((hi - lo) * i) / 120;
    pts.push(`${x(k).toFixed(1)},${y(received(k)).toFixed(1)}`);
  }
  const spotK = Number(units(q.spot, RATE) * 10_000n / R) / 10_000;
  const k = 1 + state.scrub / 100;
  const r = received(k);
  const narrow = W < 480;
  const grid = [0n, M, 2n * M]
    .map((v) => `<line class="grid${v === M ? ' even' : ''}" x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}"/>
      <text class="ylab" x="${pad.l}" y="${y(v) - 6}">${v === M ? 'your margin back' : v === 0n ? '0' : `${money(v)} USDC`}</text>`)
    .join('');
  const ticks = (narrow ? [0.8, 1, 1.2] : [0.8, 0.9, 1, 1.1, 1.2])
    .map((t) => `<text class="xlab" x="${x(t)}" y="${H - 10}" text-anchor="middle">${rate(Number(at(t)) / 1e14)}</text>`)
    .join('');
  svg.innerHTML = `
    ${grid}
    <polygon class="area" points="${x(lo)},${y(0n)} ${pts.join(' ')} ${x(hi)},${y(0n)}"/>
    <polyline class="curve" points="${pts.join(' ')}"/>
    <line class="mark locked" x1="${x(1)}" x2="${x(1)}" y1="${pad.t - 14}" y2="${H - pad.b}"/>
    <text class="mlab" x="${x(1) + 6}" y="${pad.t - 4}">your rate</text>
    ${spotK > lo && spotK < hi ? `<line class="mark spot" x1="${x(spotK)}" x2="${x(spotK)}" y1="${pad.t + 8}" y2="${H - pad.b}"/>
      <text class="mlab spot" x="${x(spotK) - 6}" y="${pad.t + 20}" text-anchor="end">today</text>` : ''}
    ${ticks}
    <line class="probe" x1="${x(k)}" x2="${x(k)}" y1="${pad.t}" y2="${H - pad.b}"/>
    <circle class="dot" cx="${x(k)}" cy="${y(r)}" r="5.5"/>`;

  const payout = r - M;
  const fixing = rate(Number(at(k)) / 1e14);
  const move = state.scrub === 0 ? 'your rate' : `${Math.abs(state.scrub)}% ${state.scrub > 0 ? 'above' : 'below'} your rate`;
  const capped = payout === M || payout === -M;
  $('readout').innerHTML = `If 1 USD = <strong>${esc(fixing)} ${esc(q.currency)}</strong> on the day (${esc(move)}), you get back
    <strong class="${payout > 0n ? 'gain' : payout < 0n ? 'loss' : ''}">${esc(money(r))} USDC</strong>:
    ${payout === 0n ? 'your margin, no more and no less' : payout > 0n ? `your margin plus ${esc(money(payout))} you're owed` : `your margin less ${esc(money(-payout))} you owe`}${capped ? ', the most it can move' : ''}.`;
  $('scrub').setAttribute('aria-valuetext', `${move}: you get back ${money(r)} USDC`);
}

function scrubFromPointer(e) {
  const svg = $('chart-svg');
  const box = svg.getBoundingClientRect();
  const f = Math.min(1, Math.max(0, (e.clientX - box.left - 14) / (box.width - 28)));
  state.scrub = Math.round((-25 + 50 * f) * 2) / 2;
  $('scrub').value = String(state.scrub);
  draw();
}

// --- Wallet and actions ---------------------------------------------------------------

function renderAccount() {
  $('account').innerHTML = state.account
    ? `<span class="acct"><span class="hash">${esc(short(state.account, 5))}</span><button class="linklike" type="button" data-act="disconnect">Disconnect</button></span>`
    : '';
}

function walletChoices() {
  const usable = wallets.filter((w) => w.networks.includes(NETWORK));
  const ready = usable.filter((w) => state.found[w.id]);
  const buttons = ready.length
    ? ready.map((w, i) => `<button class="btn ${i ? 'quiet' : 'accent'} wide" type="button" data-act="connect" data-wallet="${w.id}">Connect ${esc(w.name)} to lock this rate</button>`).join('')
    : usable.some((w) => state.found[w.id] === null)
      ? '<button class="btn accent wide" type="button" disabled>Looking for your wallet…</button>'
      : `<a class="btn accent wide" href="${varial.install}" target="_blank" rel="noopener">Install Varial to lock this rate</a>`;
  const metamask = state.found.metamask ? '<p class="hint">MetaMask signs on Stellar mainnet only, and rate locks are on testnet. Use Varial or another wallet.</p>' : '';
  return `${buttons}${metamask}
    <button class="linklike" type="button" data-act="manual">Use another wallet</button>
    <form id="manual" class="manual" hidden novalidate>
      <label for="address">Your Stellar testnet account</label><input id="address" placeholder="G…" autocomplete="off" spellcheck="false">
      <p class="hint">You'll sign in your own wallet (Lobstr, xBull, Stellar Laboratory) and paste the signed transaction back.</p>
      <button class="btn quiet" type="submit">Continue</button>
    </form>`;
}

function renderAct() {
  const box = $('act');
  const q = state.quote;
  if (state.phase === 'locked' && state.locked) {
    const l = state.locked;
    box.innerHTML = `<div class="done"><p><strong>Locked.</strong> ${esc(rate(l.rate))} ${esc(l.currency)} per dollar on ${esc(money(l.amount))} USD, settling ${esc(when(l.maturesAt))}.</p>
      <p class="hint"><a href="${esc(l.explorer)}" target="_blank" rel="noopener">See the transaction</a>. It’s in your rate locks below.</p>
      <button class="btn quiet" type="button" data-act="again">Lock another rate</button></div>`;
    return bind();
  }
  if (['building', 'signing', 'submitting', 'confirming'].includes(state.phase)) {
    const say = {
      building: 'Preparing the transaction…',
      signing: `Approve it in ${esc(walletById(state.wallet)?.name ?? 'your wallet')}…`,
      submitting: 'Sending it to Stellar…',
      confirming: 'Stellar hasn’t confirmed it yet. Checking…',
    };
    box.innerHTML = `<p class="progress">${say[state.phase]}</p>`;
    return;
  }
  if (!q) {
    box.innerHTML = '';
    return;
  }
  if (!state.account) {
    box.innerHTML = walletChoices();
    return bind();
  }
  if (state.wallet === 'manual' && state.built) {
    box.innerHTML = `<div class="manual-sign">
      <label for="unsigned">1. Copy this transaction into your wallet and sign it for testnet</label>
      <textarea id="unsigned" readonly rows="3">${esc(state.built.xdr)}</textarea>
      <button class="btn quiet small" type="button" data-act="copy">Copy</button>
      <label for="signed">2. Paste the signed transaction</label>
      <textarea id="signed" rows="3" spellcheck="false"></textarea>
      <button class="btn accent wide" type="button" data-act="send">Lock the rate</button>
      ${problem(state.error)}</div>`;
    return bind();
  }
  box.innerHTML = `<button class="btn accent wide" type="button" data-act="lock"${state.quoting ? ' disabled' : ''}>Lock ${esc(rate(q.rate))} ${esc(q.currency)} per dollar</button>
    <p class="hint">Your wallet signs. ${esc(money(q.margin))} USDC moves from your account to the contract as margin, and the pool sets aside as much.</p>
    ${state.phase === 'idle' ? problem(state.actionError) : ''}`;
  bind();
}

function bind() {
  for (const el of document.querySelectorAll('[data-act]')) {
    if (el.dataset.bound) continue;
    el.dataset.bound = '1';
    el.addEventListener('click', () => act(el.dataset.act, el));
  }
  const manual = $('manual');
  if (manual && !manual.dataset.bound) {
    manual.dataset.bound = '1';
    manual.addEventListener('submit', (e) => {
      e.preventDefault();
      const value = $('address').value.trim();
      if (!/^G[A-Z2-7]{55}$/.test(value)) {
        $('address').setCustomValidity('A Stellar account starts with G and has 56 characters.');
        return $('address').reportValidity();
      }
      connect('manual', value);
    });
  }
}

function connect(wallet, account) {
  Object.assign(state, { wallet, account, actionError: null });
  localStorage.setItem('pappus-hedge-account', JSON.stringify({ wallet, account }));
  // The swap desk on the same page (swap.js) uses the same account.
  window.dispatchEvent(new CustomEvent('pappus:account', { detail: { wallet, account, from: 'lock' } }));
  renderAccount();
  renderAct();
  loadLocks();
}

async function act(what, el) {
  state.actionError = null;
  if (what === 'connect') {
    el.disabled = true;
    try {
      connect(el.dataset.wallet, await walletById(el.dataset.wallet).connect());
    } catch (error) {
      el.disabled = false;
      state.actionError = error;
      renderAct();
    }
    return;
  }
  if (what === 'manual') {
    $('manual').hidden = false;
    return $('address').focus();
  }
  if (what === 'disconnect') {
    Object.assign(state, { wallet: null, account: '', built: null, locks: null, phase: 'idle' });
    localStorage.removeItem('pappus-hedge-account');
    window.dispatchEvent(new CustomEvent('pappus:account', { detail: { wallet: null, account: '', from: 'lock' } }));
    renderAccount();
    renderAct();
    return renderLocks();
  }
  if (what === 'again') {
    Object.assign(state, { phase: 'idle', locked: null, built: null });
    return requote();
  }
  if (what === 'copy') {
    await navigator.clipboard?.writeText(state.built.xdr).catch(() => undefined);
    el.textContent = 'Copied';
    return;
  }
  if (what === 'lock') return lock();
  if (what === 'send') return send($('signed').value.trim(), state.built);
  if (what === 'settle') return settle(el.dataset.id, el);
  if (what === 'claim') return claim(el);
}

async function lock() {
  if (state.phase !== 'idle' || state.quoting || !state.quotedTerms) return;
  state.phase = 'building';
  renderAct();
  try {
    state.built = await api('/v1/hedges', { ...state.quotedTerms, account: state.account });
  } catch (error) {
    state.phase = 'idle';
    state.actionError = error;
    if (error.code === 'RATE_MOVED') requote();
    return renderAct();
  }
  if (state.wallet === 'manual') {
    state.phase = 'idle';
    return renderAct();
  }
  try {
    const wallet = walletById(state.wallet);
    await checkNetwork(wallet, state.built.networkPassphrase);
    state.phase = 'signing';
    renderAct();
    const signed = await wallet.sign(state.built.xdr, { networkPassphrase: state.built.networkPassphrase, address: state.account });
    await send(signed, state.built);
  } catch (error) {
    state.phase = 'idle';
    state.actionError = error instanceof WalletError && error.declined ? { message: 'You declined in the wallet. Nothing was sent.' } : error;
    renderAct();
  }
}

async function send(xdr, built) {
  if (!xdr || state.phase === 'submitting' || state.phase === 'confirming') return;
  state.phase = 'submitting';
  state.error = null;
  renderAct();
  try {
    const sent = await api('/v1/transactions', { network: NETWORK, xdr });
    return locked(built, sent.explorer);
  } catch (error) {
    if (error.code === 'TRANSACTION_FAILED' || (error.status >= 400 && error.status < 500)) {
      state.phase = 'idle';
      if (state.wallet === 'manual') state.error = error;
      else state.actionError = error;
      return renderAct();
    }
    // The outcome is unknown (SUBMISSION_PENDING, a timeout, a dropped connection): the
    // transaction may still land, so look for it rather than invite a second lock.
    state.phase = 'confirming';
    renderAct();
    const hash = error.details?.hash;
    const tx = hash ? await lookFor(hash, Date.now() + 120_000) : null;
    if (tx?.successful) return locked(built, tx.explorer);
    state.phase = 'idle';
    state.built = null;
    state.actionError = tx
      ? { code: 'TRANSACTION_FAILED', message: 'The network refused the transaction. Nothing moved.' }
      : { code: 'UNCONFIRMED', message: 'Stellar didn’t confirm the lock in time. Check your rate locks below before you lock again.' };
    renderAct();
    loadLocks();
  }
}

function locked(built, explorer) {
  state.locked = { ...built, explorer };
  state.phase = 'locked';
  state.built = null;
  renderAct();
  loadLocks();
}

/** Polls for a sent transaction until it is on a ledger or `until` passes. */
async function lookFor(hash, until) {
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 4000));
    try {
      return await api(`/v1/transactions/${encodeURIComponent(hash)}?network=${NETWORK}`);
    } catch {
      // not on a ledger yet, or a status hiccup: keep looking
    }
  }
  return null;
}

/** Build a call on the server, have the wallet sign it, and send it. */
async function signAndSend(path, el, { what, sending }) {
  const built = await api(path, { network: NETWORK, account: state.account });
  let signed = '';
  if (state.wallet === 'manual') {
    await navigator.clipboard?.writeText(built.xdr).catch(() => undefined);
    signed = window.prompt(`The ${what} is copied. Sign it for testnet in your wallet and paste it here.`) ?? '';
    if (!signed) throw new Error('Nothing was sent.');
  } else {
    const wallet = walletById(state.wallet);
    await checkNetwork(wallet, built.networkPassphrase);
    el.textContent = 'Approve in your wallet…';
    signed = await wallet.sign(built.xdr, { networkPassphrase: built.networkPassphrase, address: state.account });
  }
  el.textContent = sending;
  await api('/v1/transactions', { network: NETWORK, xdr: signed });
}

async function settle(id, el) {
  el.disabled = true;
  el.textContent = 'Preparing…';
  state.settling = null;
  try {
    await signAndSend(`/v1/hedges/${encodeURIComponent(id)}/settle`, el, { what: 'settlement', sending: 'Settling…' });
    await loadLocks();
  } catch (error) {
    // Pappus may have settled it meanwhile: re-read before showing an error.
    if (error?.code === 'HEDGE_CLOSED') return loadLocks();
    el.disabled = false;
    el.textContent = 'Settle now';
    state.settling = { id, error };
    renderLocks();
  }
}

async function claim(el) {
  el.disabled = true;
  el.textContent = 'Preparing…';
  state.claiming = null;
  try {
    await signAndSend('/v1/hedges/claim', el, { what: 'claim', sending: 'Claiming…' });
    await loadLocks();
  } catch (error) {
    if (error?.code === 'NOTHING_TO_CLAIM') return loadLocks();
    state.claiming = { error };
    renderLocks();
  }
}

// --- Rate locks -----------------------------------------------------------------------

async function loadLocks() {
  if (!state.account) return renderLocks();
  try {
    const listed = await api(`/v1/hedges?network=${NETWORK}&account=${state.account}`);
    state.locks = listed.hedges;
    state.claimable = listed.claimable ?? '0';
  } catch (error) {
    state.locks = { error };
    state.claimable = '0';
  }
  renderLocks();
}

function lockRow(h) {
  const side = h.side === 'buy_usd' ? 'Paying' : 'Receiving';
  let now = '';
  if (h.status === 'open') {
    now = `<span class="status next">Open</span>${h.mark ? `<span class="sub">${esc(money(h.mark.payout))} USDC at today's ${esc(rate(h.mark.rate))}</span>` : ''}`;
  } else if (h.status === 'matured') {
    const late = Date.now() > Date.parse(h.settleBy);
    now = late
      ? '<span class="status next">Fixing expired</span><span class="sub">Settling returns both margins</span>'
      : `<span class="status next">Settling</span><span class="sub">Pappus settles it once the fixing is out, within minutes</span><button class="btn small" type="button" data-act="settle" data-id="${esc(h.id)}">Settle now</button>`;
  } else if (h.status === 'settled') {
    now = `<span class="status settles">Settled</span><span class="sub">${esc(money(h.received))} USDC back at ${esc(rate(h.fixing))}</span>`;
  } else {
    now = '<span class="status next">Voided</span><span class="sub">Margins returned</span>';
  }
  // A settle error belongs to a lock still waiting to settle; once it closes, the error is moot.
  const error = state.settling?.id === h.id && h.status === 'matured' ? `<span class="sub err">${esc(state.settling.error.message)}</span>` : '';
  return `<tr>
    <td><strong>${esc(h.currency)}</strong><span class="sub">${side} dollars</span><span class="sub hash">${esc(h.id)}</span></td>
    <td class="num">${esc(money(h.amount))}<span class="sub">margin ${esc(money(h.margin))}</span></td>
    <td class="num">${esc(rate(h.rate))}<span class="sub">today was ${esc(rate(h.spot))}</span></td>
    <td>${esc(when(h.maturesAt))}</td>
    <td>${now}${error}</td>
  </tr>`;
}

function renderLocks() {
  const box = $('locks');
  const note = $('locks-note');
  if (!state.account) {
    note.textContent = 'Connect a wallet to see the rates you’ve locked.';
    box.innerHTML = '';
    return;
  }
  if (!state.locks) {
    note.textContent = 'Reading the contract…';
    return;
  }
  if (state.locks.error) {
    note.textContent = '';
    box.innerHTML = problem(state.locks.error);
    return;
  }
  note.textContent = state.locks.length ? `${state.locks.length} for ${short(state.account, 5)}, newest first. Open ones show what would settle at today’s rate.` : '';
  const held = /^0*(\.0*)?$/.test(String(state.claimable ?? '0')) ? '' : `<div class="claim" role="status">
      <p><strong>${esc(money(state.claimable))} USDC is waiting for you.</strong> A settlement couldn’t pay this account when it ran, so the contract kept it. Make sure the account accepts USDC, then claim it.</p>
      <button class="btn accent small" type="button" data-act="claim">Claim ${esc(money(state.claimable))} USDC</button>
      ${state.claiming ? `<p class="sub err">${esc(state.claiming.error.message)}</p>` : ''}
    </div>`;
  box.innerHTML = held + (state.locks.length
    ? `<table class="ruled"><thead><tr><th scope="col">Currency</th><th scope="col" class="num">US dollars</th><th scope="col" class="num">Locked rate</th><th scope="col">Matures</th><th scope="col">Now</th></tr></thead>
        <tbody>${state.locks.map(lockRow).join('')}</tbody></table>`
    : '<p class="empty">No rate locks yet. Lock one above; it shows here once Stellar confirms it.</p>');
  bind();
}

// --- Start ----------------------------------------------------------------------------

$('terms').addEventListener('input', (e) => {
  if (e.target.name === 'currency') return;
  requote();
});
$('scrub').addEventListener('input', (e) => {
  state.scrub = Number(e.target.value);
  draw();
});
$('chart-svg').addEventListener('pointermove', scrubFromPointer);
$('chart-svg').addEventListener('pointerdown', scrubFromPointer);
new ResizeObserver(() => draw()).observe($('chart-svg'));

window.addEventListener('pappus:account', (e) => {
  if (e.detail?.from === 'lock') return;
  const { wallet = null, account = '' } = e.detail ?? {};
  Object.assign(state, { wallet, account, actionError: null, built: null, locks: account ? state.locks : null });
  renderAccount();
  renderAct();
  if (account) loadLocks();
  else renderLocks();
});

const saved = JSON.parse(localStorage.getItem('pappus-hedge-account') ?? 'null');
if (saved?.account) Object.assign(state, saved);
renderAccount();
loadMarkets();
loadLocks();
setInterval(() => state.account && state.phase === 'idle' && loadLocks(), 30_000);

for (const w of wallets) {
  state.found[w.id] = null;
  w.available()
    .then((ok) => (state.found[w.id] = ok))
    .catch(() => (state.found[w.id] = false))
    .finally(() => renderAct());
}
