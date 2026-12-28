// Swaps (/app, or app.pappus.dev): quote a swap with the FX Pool contract, show the pool's
// breakers and limits, and sign the swap in the trader's wallet. Shares the connected
// account with the rate-lock desk (hedge.js) through a `pappus:account` event.
// Amounts stay decimal strings; plain numbers only size the limit gauges.

import { wallets, walletById, varial, checkNetwork } from '/assets/wallet.js';
import { formatAmount } from '/assets/money.js';

const NETWORK = 'testnet';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  pools: [],
  pool: null,
  poolError: null,
  usdIn: true, // selling USDC for the currency
  quote: null,
  quoting: false,
  error: null,
  found: {},
  wallet: null,
  account: '',
  phase: 'idle', // idle | building | trustline | signing | submitting | confirming | done
  done: null,
  actionError: null,
};

// --- Formatting -------------------------------------------------------------------------

/** An amount of `asset`: two places for USDC and the currency alike, more when tiny. */
const amount = (value) => {
  const text = String(value ?? '');
  return /^0\.00/.test(text) && /[1-9]/.test(text.slice(0, 9)) ? formatAmount(text, { max: 7, min: 2 }) : formatAmount(text, { max: 2, min: 2 });
};
/** A rate for reading. */
const rate = (value) => formatAmount(value, { max: Number(value) >= 100 ? 2 : 4, min: 2 });
const ago = (iso) => {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return sec < 90 ? `${sec} s ago` : `${Math.round(sec / 60)} min ago`;
};

// --- API --------------------------------------------------------------------------------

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

function problem(error) {
  if (!error) return '';
  const hints = {
    INSUFFICIENT_BALANCE: 'Get test USDC at <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com</a> (choose Stellar testnet), or swap a smaller amount.',
    SOURCE_NOT_FOUND: 'This account isn’t on testnet yet. Fund it with Friendbot from your wallet or Stellar Laboratory.',
    TRADING_LIMIT: 'The pool caps how many dollars move in or out per 5 minutes and per day. Try a smaller amount, or wait for the window to reset.',
    INSUFFICIENT_LIQUIDITY: 'Try a smaller amount.',
    RATE_MOVED: 'The rate moved further than you allowed. The quote has been refreshed: try again, or accept a wider move.',
    BREAKER_OPEN: 'This protects you from a price that jumped. It clears on its own within minutes.',
    PRICE_STALE: 'Swaps resume when the oracle next publishes, within five minutes.',
  };
  // Failures that aren't about the request get plain words, not a server's.
  const message = !error.status || error.status >= 500 ? 'The Stellar testnet didn’t answer just now.' : error.message;
  const hint = hints[error.code] ?? (!error.status || error.status >= 500 ? 'Try again in a moment.' : '');
  return `<div class="problem" role="alert"><p>${esc(message)}</p>${hint ? `<p class="hint">${hint}</p>` : ''}</div>`;
}

function terms() {
  const currency = state.pool?.currency ?? 'ARS';
  return {
    network: NETWORK,
    sell: state.usdIn ? 'USDC' : currency,
    buy: state.usdIn ? currency : 'USDC',
    amount: $('swap-amount').value.trim().replace(/,/g, ''),
  };
}

// --- The pool ---------------------------------------------------------------------------

async function loadPool() {
  try {
    const markets = await retried(() => api(`/v1/swaps/markets?network=${NETWORK}`));
    state.pools = markets.pools;
    state.pool = markets.pools.find((p) => p.currency === state.pool?.currency) ?? markets.pools[0] ?? null;
    state.poolError = state.pool ? null : { message: 'No swap pool is open on testnet right now.' };
    if (state.pool) $('pool-link').href = `https://stellar.expert/explorer/testnet/contract/${state.pool.contract}`;
  } catch (error) {
    state.poolError = error;
  }
  renderCurrencies();
  renderPool();
}

/** One choice per pool, built once; later loads only refresh the rates. */
function renderCurrencies() {
  const box = $('swap-currencies');
  for (const p of state.pools) {
    const shown = p.rate ? rate(p.rate) : 'paused';
    const existing = box.querySelector(`input[value="${CSS.escape(p.currency)}"]`);
    if (existing) {
      existing.nextElementSibling.querySelector('small').textContent = shown;
      continue;
    }
    box.insertAdjacentHTML(
      'beforeend',
      `<label title="${esc(p.name)}"><input type="radio" name="currency" value="${esc(p.currency)}"${p === state.pool ? ' checked' : ''}>
        <span>${esc(p.currency)}<small>${esc(shown)}</small></span></label>`,
    );
  }
}

function choose(currency) {
  const next = state.pools.find((p) => p.currency === currency);
  if (!next || next === state.pool) return;
  // Paying in the currency: keep about the same value in the new one.
  const input = $('swap-amount');
  if (!state.usdIn && state.pool?.rate && next.rate && Number(input.value)) {
    input.value = ((Number(input.value) / Number(state.pool.rate)) * Number(next.rate)).toFixed(2);
  }
  state.pool = next;
  state.quote = null;
  $('pool-link').href = `https://stellar.expert/explorer/testnet/contract/${next.contract}`;
  renderPool();
  requote();
}

function gauge(label, flow, usdIn) {
  // Flow the other way frees room, so what's left can exceed the limit itself.
  const left = usdIn ? flow.dollarsInLeft : flow.dollarsOutLeft;
  const share = Math.max(0, Math.min(1, Number(left) / Number(flow.limit)));
  return `<div class="gauge">
    <p><span>${esc(label)}</span><span>${esc(amount(left))} USDC can ${usdIn ? 'come in' : 'go out'}</span></p>
    <span class="bar" role="img" aria-label="${Math.round(share * 100)}% left"><span style="width:${(share * 100).toFixed(1)}%"></span></span>
  </div>`;
}

function renderPool() {
  const box = $('swap-pool');
  const p = state.pool;
  if (!p) {
    box.innerHTML = state.poolError ? problem(state.poolError) : '';
    return;
  }
  const open = p.status === 'open';
  box.innerHTML = `
    <p class="pool-status ${open ? 'open' : 'held'}"><span class="dot" aria-hidden="true"></span>${esc(p.statusText)}${p.weekend ? ' Weekend spread.' : ''}</p>
    ${gauge('Next few minutes', p.limits.window, state.usdIn)}
    ${gauge('Today, UTC', p.limits.day, state.usdIn)}
    <p class="hint">The pool holds ${Object.entries(p.reserves)
      .map(([code, v]) => `${esc(amount(v))} ${esc(code)}`)
      .join(' and ')}.</p>`;
}

// --- The quote --------------------------------------------------------------------------

let timer = 0;
let seq = 0;
function requote() {
  clearTimeout(timer);
  state.quoting = true;
  timer = setTimeout(async () => {
    const mine = ++seq;
    const asked = terms();
    try {
      const q = await retried(() => api('/v1/swaps/quote', asked), () => mine === seq);
      if (mine !== seq) return;
      state.quote = { ...q, asked };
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
  renderAct();
}

const slip = () => document.querySelector('input[name="slip"]:checked')?.value ?? '0.5';

/** The least the swap will accept: what the contract writes in from maxSlippagePercent. */
function minimum(out) {
  const [w, f = ''] = String(out).split('.');
  const units = BigInt(w) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
  const bps = BigInt(Math.round(Number(slip()) * 100));
  const min = (units * (10_000n - bps)) / 10_000n;
  return `${min / 10_000_000n}.${String(min % 10_000_000n).padStart(7, '0')}`;
}

function renderQuote() {
  const q = state.quote;
  const box = $('swap-quote');
  const currency = state.pool?.currency ?? 'ARS';
  $('swap-sell').textContent = state.usdIn ? 'USDC' : currency;
  $('swap-buy').textContent = state.usdIn ? currency : 'USDC';
  $('swap-amount-hint').innerHTML = state.usdIn
    ? 'Test USDC from <a href="https://faucet.circle.com" target="_blank" rel="noopener">faucet.circle.com</a> (Stellar testnet).'
    : `Test ${esc(currency)} comes from a swap the other way.`;
  box.classList.toggle('stale', state.quoting);
  if (!q) {
    $('swap-out').textContent = state.error ? '–' : '…';
    $('swap-min').textContent = '';
    box.innerHTML = state.error ? problem(state.error) : '<p class="muted">Pricing…</p>';
    return;
  }
  $('swap-out').textContent = amount(q.buy.amount);
  $('swap-min').textContent = `At least ${amount(minimum(q.buy.amount))} ${q.buy.asset}, or nothing moves.`;
  const per = state.usdIn ? `${currency} for each USDC` : `${currency} for each USDC you get`;
  box.innerHTML = `
    <p class="quote-label">Your rate</p>
    <p class="quote-rate"><span class="num">${esc(rate(q.effectiveRate))}</span> <span class="unit">${esc(per)}</span></p>
    <dl class="quote-facts">
      <div><dt>Oracle rate</dt><dd>${esc(rate(q.rate))}</dd><dd class="sub">${esc(ago(q.rateAt))}</dd></div>
      <div><dt>Spread</dt><dd>${esc(q.spreadPercent)}%${q.weekend ? ' (weekend)' : ''}</dd><dd class="sub">${esc(amount(q.fee.amount))} ${esc(q.fee.asset)}</dd></div>
      <div><dt>Arrives</dt><dd>In about 5 seconds</dd><dd class="sub">one Stellar transaction</dd></div>
    </dl>`;
}

// --- The wallet and the swap ------------------------------------------------------------

function walletChoices() {
  const usable = wallets.filter((w) => w.networks.includes(NETWORK));
  const ready = usable.filter((w) => state.found[w.id]);
  const buttons = ready.length
    ? ready.map((w, i) => `<button class="btn ${i ? 'quiet' : 'accent'} wide" type="button" data-swap="connect" data-wallet="${w.id}">Connect ${esc(w.name)} to swap</button>`).join('')
    : usable.some((w) => state.found[w.id] === null)
      ? '<button class="btn accent wide" type="button" disabled>Looking for your wallet…</button>'
      : `<a class="btn accent wide" href="${varial.install}" target="_blank" rel="noopener">Install Varial to swap</a>`;
  return `${buttons}
    <button class="linklike" type="button" data-swap="manual">Use another wallet</button>
    <form id="swap-manual" class="manual" hidden novalidate>
      <label for="swap-address">Your Stellar testnet account</label><input id="swap-address" placeholder="G…" autocomplete="off" spellcheck="false">
      <p class="hint">You'll sign in your own wallet (Lobstr, xBull, Stellar Laboratory) and paste the signed transaction back.</p>
      <button class="btn quiet" type="submit">Continue</button>
    </form>`;
}

function renderAct() {
  const box = $('swap-act');
  const q = state.quote;
  if (state.phase === 'done' && state.done) {
    const d = state.done;
    box.innerHTML = `<div class="done"><p><strong>Swapped.</strong> ${esc(amount(d.sell.amount))} ${esc(d.sell.asset)} for about ${esc(amount(d.buy.amount))} ${esc(d.buy.asset)}.</p>
      <p class="hint"><a href="${esc(d.explorer)}" target="_blank" rel="noopener">See the transaction</a>.</p>
      <button class="btn quiet" type="button" data-swap="again">Swap again</button></div>`;
    return bind();
  }
  if (state.phase !== 'idle') {
    const name = esc(walletById(state.wallet)?.name ?? 'your wallet');
    const say = {
      building: 'Preparing the swap…',
      trustline: `Your account can’t hold ${esc(q?.buy.asset ?? 'this coin')} yet. Approve adding it in ${name}…`,
      signing: `Approve the swap in ${name}…`,
      submitting: 'Sending it to Stellar…',
      confirming: 'Stellar hasn’t confirmed it yet. Checking…',
    };
    box.innerHTML = `<p class="progress">${say[state.phase] ?? ''}</p>`;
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
  const blocked = state.pool && state.pool.status !== 'open';
  box.innerHTML = `<button class="btn accent wide" type="button" data-swap="swap"${state.quoting || blocked ? ' disabled' : ''}>Swap ${esc(amount(q.sell.amount))} ${esc(q.sell.asset)} for ${esc(amount(q.buy.amount))} ${esc(q.buy.asset)}</button>
    <p class="hint">Your wallet signs. It won’t accept less than ${esc(amount(minimum(q.buy.amount)))} ${esc(q.buy.asset)}.</p>
    ${problem(state.actionError)}`;
  bind();
}

function bind() {
  for (const el of document.querySelectorAll('[data-swap]')) {
    if (el.dataset.bound) continue;
    el.dataset.bound = '1';
    el.addEventListener('click', () => act(el.dataset.swap, el));
  }
  const manual = $('swap-manual');
  if (manual && !manual.dataset.bound) {
    manual.dataset.bound = '1';
    manual.addEventListener('submit', (e) => {
      e.preventDefault();
      const input = $('swap-address');
      const value = input.value.trim();
      if (!/^G[A-Z2-7]{55}$/.test(value)) {
        input.setCustomValidity('A Stellar account starts with G and has 56 characters.');
        return input.reportValidity();
      }
      connect('manual', value, true);
    });
  }
}

function connect(wallet, account, announce) {
  Object.assign(state, { wallet, account, actionError: null });
  if (announce) {
    sessionStorage.setItem('pappus-hedge-account', JSON.stringify({ wallet, account }));
    window.dispatchEvent(new CustomEvent('pappus:account', { detail: { wallet, account, from: 'swap' } }));
  }
  renderAct();
}

async function act(what, el) {
  state.actionError = null;
  if (what === 'connect') {
    el.disabled = true;
    try {
      connect(el.dataset.wallet, await walletById(el.dataset.wallet).connect(), true);
    } catch (error) {
      el.disabled = false;
      state.actionError = error;
      renderAct();
    }
    return;
  }
  if (what === 'manual') {
    $('swap-manual').hidden = false;
    return $('swap-address').focus();
  }
  if (what === 'again') {
    Object.assign(state, { phase: 'idle', done: null });
    loadPool();
    return requote();
  }
  if (what === 'swap') return swap();
}

/** Has the wallet sign `xdr`; in manual mode the trader pastes the signed transaction. */
async function sign(xdr, networkPassphrase, what) {
  if (state.wallet === 'manual') {
    await navigator.clipboard?.writeText(xdr).catch(() => undefined);
    const signed = window.prompt(`The ${what} is copied. Sign it for testnet in your wallet and paste it here.`) ?? '';
    if (!signed.trim()) throw Object.assign(new Error('Nothing was sent.'), { code: 'CANCELLED' });
    return signed.trim();
  }
  const wallet = walletById(state.wallet);
  await checkNetwork(wallet, networkPassphrase);
  return wallet.sign(xdr, { networkPassphrase, address: state.account });
}

/** Polls for a sent transaction until it is on a ledger or `until` passes. */
async function lookFor(hash, until) {
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 4000));
    try {
      return await api(`/v1/transactions/${encodeURIComponent(hash)}?network=${NETWORK}`);
    } catch {
      // not on a ledger yet: keep looking
    }
  }
  return null;
}

/** Sends a signed transaction; on an unknown outcome, follows it rather than invite a retry. */
async function submit(xdr) {
  state.phase = 'submitting';
  renderAct();
  try {
    return await api('/v1/transactions', { network: NETWORK, xdr });
  } catch (error) {
    if (error.code === 'TRANSACTION_FAILED' || (error.status >= 400 && error.status < 500)) throw error;
    state.phase = 'confirming';
    renderAct();
    const hash = error.details?.hash;
    const tx = hash ? await lookFor(hash, Date.now() + 120_000) : null;
    if (tx?.successful) return tx;
    throw tx
      ? { code: 'TRANSACTION_FAILED', message: 'The network refused the transaction. Nothing moved.' }
      : { code: 'UNCONFIRMED', message: 'Stellar didn’t confirm it in time. Check your balance in your wallet before you swap again.' };
  }
}

async function swap() {
  if (state.phase !== 'idle' || !state.quote) return;
  const asked = { ...state.quote.asked, account: state.account, maxSlippagePercent: slip() };
  state.phase = 'building';
  renderAct();
  try {
    let built;
    try {
      built = await api('/v1/swaps', asked);
    } catch (error) {
      if (error.code !== 'TRUSTLINE_REQUIRED') throw error;
      // The account can't hold the coin it's buying: add the trustline, then build again.
      state.phase = 'trustline';
      renderAct();
      await submit(await sign(error.details.xdr, error.details.networkPassphrase, 'trustline'));
      state.phase = 'building';
      renderAct();
      built = await api('/v1/swaps', asked);
    }
    state.phase = 'signing';
    renderAct();
    const sent = await submit(await sign(built.xdr, built.networkPassphrase, 'swap'));
    state.done = { ...built, explorer: sent.explorer ?? `https://stellar.expert/explorer/testnet/tx/${sent.hash}` };
    state.phase = 'done';
    renderAct();
    loadPool();
  } catch (error) {
    state.phase = 'idle';
    state.actionError = error?.code === 'CANCELLED' ? null : error;
    if (error?.code === 'RATE_MOVED') requote();
    renderAct();
  }
}

// --- Tabs -------------------------------------------------------------------------------

const TABS = { swap: ['tab-swap', 'mode-swap'], lock: ['tab-lock', 'mode-lock'] };

function show(mode, focus) {
  for (const [name, [tab, panel]] of Object.entries(TABS)) {
    const on = name === mode;
    $(tab).setAttribute('aria-selected', String(on));
    $(tab).tabIndex = on ? 0 : -1;
    $(panel).hidden = !on;
  }
  if (focus) $(TABS[mode][0]).focus();
  // The rate-lock chart sizes itself to its box, which is empty while hidden.
  window.dispatchEvent(new Event('resize'));
}

const modeFromHash = () => (location.hash === '#lock' ? 'lock' : 'swap');
$('tab-swap').addEventListener('click', () => history.replaceState(null, '', '#swap') ?? show('swap'));
$('tab-lock').addEventListener('click', () => history.replaceState(null, '', '#lock') ?? show('lock'));
document.querySelector('.modes').addEventListener('keydown', (e) => {
  if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return;
  const next = modeFromHash() === 'swap' ? 'lock' : 'swap';
  history.replaceState(null, '', `#${next}`);
  show(next, true);
});
window.addEventListener('hashchange', () => show(modeFromHash()));
show(modeFromHash());

// --- Start ------------------------------------------------------------------------------

$('swap-form').addEventListener('input', (e) => {
  if (e.target.name === 'currency') return choose(e.target.value);
  if (e.target.name === 'slip') return renderQuote(), renderAct();
  requote();
});
$('swap-form').addEventListener('submit', (e) => e.preventDefault());
$('swap-flip').addEventListener('click', () => {
  state.usdIn = !state.usdIn;
  // Keep roughly the same value: what you'd have got becomes what you pay.
  if (state.quote) $('swap-amount').value = String(Number(state.quote.buy.amount).toFixed(2));
  renderPool();
  requote();
});
window.addEventListener('pappus:account', (e) => {
  if (e.detail?.from === 'swap') return;
  connect(e.detail?.wallet ?? null, e.detail?.account ?? '', false);
});

const saved = JSON.parse(sessionStorage.getItem('pappus-hedge-account') ?? 'null');
if (saved?.account) Object.assign(state, saved);
loadPool().then(requote);
setInterval(() => state.phase === 'idle' && loadPool(), 30_000);

for (const w of wallets) {
  state.found[w.id] = null;
  w.available()
    .then((ok) => (state.found[w.id] = ok))
    .catch(() => (state.found[w.id] = false))
    .finally(() => renderAct());
}
