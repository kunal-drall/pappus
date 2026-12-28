// The hosted checkout at /pay/{id}: connect a wallet, pick a coin, sign, done.
// Pappus builds a payment whose floor is the price; the payer's wallet signs it.

import { wallets, walletById, varial, checkNetwork, WalletError } from '/assets/wallet.js';
import { formatAmount } from '/assets/money.js';

const $ = (id) => document.getElementById(id);
const id = location.pathname.split('/').pop();
const EXPLORER = { testnet: 'https://stellar.expert/explorer/testnet/tx/', mainnet: 'https://stellar.expert/explorer/public/tx/' };
const CHECK = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
const CROSS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true"><path d="M7 7l10 10M17 7L7 17"/></svg>';

const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (text, n = 6) => (text && text.length > n * 2 + 1 ? `${text.slice(0, n)}…${text.slice(-n)}` : text);
const money = (value, dp = 7) => esc(formatAmount(value, { max: dp, min: Math.min(2, dp) }));
const POLL_MS = 4000;

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error?.code ?? 'ERROR';
    this.details = body?.error?.details;
  }
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

const state = {
  link: null,
  coins: [],
  wallet: null, // a wallet id from wallet.js, or 'manual'
  account: '',
  from: '',
  built: null,
  phase: 'choose', // choose | building | signing | submitting | confirming | unknown | paid
  error: null,
  outcome: null,
  watching: 0, // the poll timer while a sent payment's outcome is unknown
  found: Object.fromEntries(wallets.map((w) => [w.id, null])), // installed in this browser? null while looking
  tick: 0,
};

// --- The order --------------------------------------------------------------------------

function renderOrder() {
  const l = state.link;
  document.title = `${l.label} · ${l.merchant ?? 'Checkout'}`;
  $('merchant').querySelector('.monogram').textContent = (l.merchant ?? 'P').trim().charAt(0).toUpperCase();
  $('merchant').querySelector('.merchant-name').textContent = l.merchant ?? 'Checkout';
  $('order-title').textContent = l.label;
  if (l.description) {
    $('order-desc').textContent = l.description;
    $('order-desc').hidden = false;
  }
  $('price').innerHTML = `<span class="price-num">${money(l.amount)}</span><span class="price-code">${esc(l.currency)}</span>`;
  if (l.network === 'testnet') {
    $('order-net').innerHTML = '<span class="status testnet">Testnet</span> A test payment: nothing here has value.';
    $('order-net').hidden = false;
  }
}

// --- The wallet panel ----------------------------------------------------------------------

function render() {
  const body = $('pay-body');
  const l = state.link;
  if (!l.active) {
    body.innerHTML = `<p class="problem"><strong>This link is switched off</strong>${esc(l.merchant ?? 'The merchant')} isn't taking payments through it any more. Ask them for a new one.</p>`;
    return;
  }
  if (state.phase === 'paid') return void (body.innerHTML = paidView());
  if (['signing', 'submitting', 'confirming'].includes(state.phase)) return void (body.innerHTML = progressView());
  if (state.phase === 'unknown') {
    body.innerHTML = unknownView();
    return bind();
  }
  if (!state.account) {
    body.innerHTML = connectView();
  } else {
    body.innerHTML = payView();
  }
  bind();
}

const walletName = () => walletById(state.wallet)?.name ?? 'your wallet';

function walletButtons() {
  const net = state.link.network;
  const usable = wallets.filter((w) => w.networks.includes(net));
  const ready = usable.filter((w) => state.found[w.id]);
  if (ready.length) {
    return ready
      .map((w, i) => `<button class="btn ${i === 0 ? 'accent' : 'quiet'} wide" type="button" data-act="connect" data-wallet="${w.id}">Connect ${esc(w.name)}</button>`)
      .join('');
  }
  if (usable.some((w) => state.found[w.id] === null)) return '<button class="btn accent wide" type="button" disabled>Looking for your wallet…</button>';
  const names = usable.map((w) => w.name).join(' and ');
  return `<a class="btn accent wide" href="${varial.install}" target="_blank" rel="noopener">Install Varial</a>
    <p class="hint">${usable.length > 1 ? `${names} are Stellar wallets` : 'Varial is a Stellar wallet'} for your browser. Install one, then reload this page.</p>`;
}

function connectView() {
  const testnetOnlyNote =
    state.link.network !== 'mainnet' && state.found.metamask
      ? '<p class="hint">MetaMask signs on Stellar mainnet only. For this test payment, use Varial or another wallet.</p>'
      : '';
  return `<div class="stack">
      ${walletButtons()}
      ${testnetOnlyNote}
      <button class="linklike" type="button" data-act="manual">Use another wallet</button>
      <form id="manual" class="stack" hidden novalidate>
        <div><label for="address">Your Stellar account</label><input id="address" placeholder="G…" autocomplete="off" spellcheck="false" required>
        <p class="hint">You'll copy the payment into your wallet (Lobstr, xBull, Stellar Laboratory or any other), sign it there, and paste it back.</p></div>
        <button class="btn quiet" type="submit">Continue</button>
      </form>
      ${problem()}
    </div>`;
}

function payView() {
  const l = state.link;
  const b = state.built;
  const wallet = `<div class="wallet"><div><strong>${esc(walletById(state.wallet)?.name ?? 'Your wallet')}</strong><span class="hash">${esc(short(state.account, 6))}</span></div>
    <button class="linklike" type="button" data-act="disconnect">Change</button></div>`;
  const coins =
    state.coins.length > 1
      ? `<fieldset class="coins"><legend>Pay with</legend>${state.coins
          .map((c) => `<button type="button" data-coin="${esc(c)}" aria-pressed="${c === state.from}"${state.phase === 'building' ? ' disabled' : ''}>${esc(c)}</button>`)
          .join('')}</fieldset>`
      : '';
  let terms = '';
  if (state.phase === 'building') terms = '<p class="muted">Pricing the payment…</p>';
  else if (!b) terms = '<button class="btn quiet wide" type="button" data-act="reprice">Get a new price</button>';
  else {
    const converts = b.pays.coin !== l.currency;
    const left = Math.max(0, Math.round((Date.parse(b.expiresAt) - Date.now()) / 1000));
    terms = `<dl class="terms">
        <div><dt>You send</dt><dd>${money(b.pays.amount)} ${esc(b.pays.coin)}</dd></div>
        <div class="floor"><dt>${esc(l.merchant ?? 'The merchant')} receives at least</dt><dd>${money(b.receives.atLeast)} ${esc(l.currency)}</dd></div>
        ${converts ? `<div><dt>Expected at today's price</dt><dd>${money(b.receives.expected)} ${esc(l.currency)}</dd></div>` : ''}
        <div><dt>To</dt><dd class="hash">${esc(l.destinationHint)}</dd></div>
      </dl>
      <p class="held" id="held"${left > 0 ? '' : ' data-expired="1"'}>${left > 0 ? `Price held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` : 'The price has expired.'}</p>`;
    if (left <= 0) {
      terms += '<button class="btn quiet wide" type="button" data-act="reprice">Get a new price</button>';
    } else if (walletById(state.wallet)) {
      terms += `<button class="btn accent wide" type="button" data-act="pay">Pay ${money(b.pays.amount)} ${esc(b.pays.coin)}</button>`;
    } else {
      terms += `<div><span class="label">Sign this in your wallet</span><pre class="code">${esc(b.xdr)}</pre>
          <button class="linklike" type="button" data-act="copy">Copy transaction</button></div>
        <form id="signed" class="stack" novalidate>
          <div><label for="signed-xdr">Signed transaction</label><textarea id="signed-xdr" rows="3" spellcheck="false" required></textarea></div>
          <button class="btn accent wide" type="submit">Send payment</button>
        </form>`;
    }
  }
  return `<div class="stack">${wallet}${coins}${terms}${problem()}</div>`;
}

function progressView() {
  const steps = [
    ['signing', walletById(state.wallet) ? `Approve in ${walletName()}` : 'Signed in your wallet'],
    ['submitting', 'Sending to Stellar'],
    ['confirming', 'Confirming the payment'],
  ];
  const at = steps.findIndex(([p]) => p === state.phase);
  return `<ol class="steps">${steps.map(([, label], i) => `<li class="${i < at ? 'done' : i === at ? 'now' : ''}">${esc(label)}</li>`).join('')}</ol>`;
}

/** The payment was sent but Pappus couldn't confirm it: paying again could pay twice. */
function unknownView() {
  const l = state.link;
  const hash = state.outcome?.hash;
  return `<div class="stack">
      <p class="problem" role="alert"><strong>We couldn’t confirm the payment yet</strong>It may still have reached ${esc(l.network === 'mainnet' ? 'Stellar' : 'the test network')}. Check the transaction before you pay again, so you don’t pay twice.</p>
      ${hash ? `<a class="btn quiet wide" href="${EXPLORER[l.network]}${esc(hash)}" target="_blank" rel="noopener">Look up the transaction</a>` : ''}
      <button class="btn accent wide" type="button" data-act="recheck">Check again</button>
    </div>`;
}

function paidView() {
  const l = state.link;
  const o = state.outcome;
  const back = l.returnUrl ? returnUrl(l.returnUrl, o.hash) : null;
  return `<div class="outcome">
      <span class="outcome-mark">${CHECK}</span>
      <h3>Paid</h3>
      <p>${esc(l.merchant ?? 'The merchant')} received <strong>${money(o.delivered ?? l.amount)} ${esc(l.currency)}</strong>${o.sent ? ` for ${money(o.sent.amount)} ${esc(o.sent.asset)}` : ''}.</p>
      <dl class="terms">
        <div><dt>Transaction</dt><dd><a href="${EXPLORER[l.network]}${esc(o.hash)}" target="_blank" rel="noopener">${esc(short(o.hash, 6))}</a></dd></div>
        ${o.ledger ? `<div><dt>Ledger</dt><dd>${esc(o.ledger)}</dd></div>` : ''}
      </dl>
      <div class="stack">
        ${back ? `<a class="btn accent wide" href="${esc(back)}">Return to ${esc(l.merchant ?? 'the merchant')}</a>` : ''}
        <a class="btn quiet wide" href="/t/${esc(o.hash)}?network=${esc(l.network)}" target="_blank" rel="noopener">View the receipt</a>
      </div>
    </div>`;
}

function returnUrl(base, hash) {
  try {
    const url = new URL(base);
    url.searchParams.set('pappus_payment', hash);
    url.searchParams.set('pappus_link', id);
    return url.toString();
  } catch {
    return null;
  }
}

function problem() {
  const e = state.error;
  if (!e) return '';
  const l = state.link;
  const coin = state.from || l.currency;
  const known = {
    SOURCE_NO_TRUSTLINE: ['Your account can’t hold ' + coin + ' yet', `Add ${coin} in your wallet first, or pay with another coin.`],
    INSUFFICIENT_BALANCE: [`Not enough ${coin}`, e.message],
    SOURCE_NOT_FOUND: [
      'This account isn’t on the network yet',
      `A new Stellar address needs at least 1 XLM before it can pay on ${l.network}.${state.wallet === 'metamask' ? ' Send XLM to your MetaMask Stellar address first.' : ''}`,
    ],
    NO_SAFE_ROUTE: ['No fair price right now', `The market can’t convert ${coin} to ${l.currency} at or above the floor, so Pappus won’t build the payment. Pay in ${l.currency}, or try again in a minute.`],
    NO_REFERENCE: ['No reference price right now', `Pappus can’t check a fair price for ${coin} at the moment. Pay in ${l.currency}, or try again in a minute.`],
    TRANSACTION_FAILED: ['The network refused the payment', 'Nothing moved. The market may have moved below the floor; get a new price and try again.'],
    EXPIRED: ['The payment expired', `${e.message} Get a new price to try again.`],
    LINK_INACTIVE: ['This link is switched off', 'Ask the merchant for a new one.'],
    DECLINED: ['You declined in the wallet', 'Nothing was signed.'],
  }[e.code];
  const [title, text] = known ?? ['Something went wrong', e.message];
  return `<p class="problem" role="alert"><strong>${esc(title)}</strong>${esc(text)}</p>`;
}

// --- Actions -----------------------------------------------------------------------------------

function bind() {
  for (const el of document.querySelectorAll('#pay-body [data-act]')) el.addEventListener('click', () => act(el.dataset.act, el));
  for (const el of document.querySelectorAll('#pay-body [data-coin]')) {
    el.addEventListener('click', () => {
      if (el.dataset.coin === state.from) return;
      state.from = el.dataset.coin;
      price();
    });
  }
  $('manual')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const value = $('address').value.trim();
    if (!/^G[A-Z2-7]{55}$/.test(value)) {
      state.error = { code: 'INVALID_ACCOUNT', message: 'That isn’t a Stellar account. It starts with G and has 56 characters.' };
      return render();
    }
    connected('manual', value);
  });
  $('signed')?.addEventListener('submit', (e) => {
    e.preventDefault();
    send($('signed-xdr').value.trim());
  });
}

async function act(what, el) {
  state.error = null;
  if (what === 'connect') {
    const wallet = walletById(el.dataset.wallet);
    el.disabled = true;
    try {
      connected(wallet.id, await wallet.connect());
    } catch (error) {
      el.disabled = false;
      fail(error);
    }
    return;
  }
  if (what === 'manual') {
    $('manual').hidden = false;
    $('address').focus();
    return;
  }
  if (what === 'disconnect') {
    Object.assign(state, { wallet: null, account: '', built: null, phase: 'choose' });
    return render();
  }
  if (what === 'reprice') return price();
  if (what === 'recheck') {
    state.phase = 'confirming';
    render();
    return watch(state.outcome.hash, Date.now() + 30_000);
  }
  if (what === 'copy') {
    await navigator.clipboard?.writeText(state.built.xdr).catch(() => undefined);
    el.textContent = 'Copied';
    return;
  }
  if (what === 'pay') return payWithWallet();
}

function connected(wallet, account) {
  Object.assign(state, { wallet, account, error: null });
  price();
}

async function price() {
  state.phase = 'building';
  state.built = null;
  state.error = null;
  render();
  try {
    state.built = await api(`/v1/payment_links/${encodeURIComponent(id)}/payments`, { source: state.account, from: state.from });
  } catch (error) {
    state.error = error;
  }
  state.phase = 'choose';
  render();
}

async function payWithWallet() {
  const b = state.built;
  const wallet = walletById(state.wallet);
  if (state.phase !== 'choose' || !b) return; // a second click while the first is under way
  // The phase changes before any await, so the Pay button is gone before a second click can land.
  state.phase = 'signing';
  render();
  try {
    await checkNetwork(wallet, b.networkPassphrase);
    const signed = await wallet.sign(b.xdr, { networkPassphrase: b.networkPassphrase, address: state.account });
    await send(signed);
  } catch (error) {
    state.phase = 'choose';
    fail(error);
  }
}

async function send(xdr) {
  const b = state.built;
  if (!b || state.phase === 'submitting' || state.phase === 'confirming') return;
  state.phase = 'submitting';
  state.error = null;
  state.outcome = { hash: b.hash };
  render();
  let sent;
  try {
    sent = await api('/v1/transactions', { network: b.network, xdr });
  } catch (error) {
    // Refused before or by the network: nothing moved, and a new price is needed.
    if (error.code === 'TRANSACTION_FAILED' || (error.status >= 400 && error.status < 500)) return refused(error);
    // Anything else (SUBMISSION_PENDING, a timeout, a dropped connection) leaves the outcome
    // unknown. The transaction may still land, so watch for it until its time limit has
    // passed instead of offering to pay again.
    state.phase = 'confirming';
    render();
    return watch(b.hash, Date.parse(b.expiresAt) + 15_000);
  }
  state.phase = 'confirming';
  render();
  const tx = await confirm(sent.hash);
  paid(sent.hash, tx, sent.ledger);
}

function refused(error) {
  stopWatching();
  state.phase = 'choose';
  state.built = null; // a failed or expired payment needs a fresh price
  fail(error);
}

function paid(hash, tx, ledger = null) {
  stopWatching();
  state.outcome = { hash, ledger: tx?.ledger ?? ledger ?? null, delivered: tx?.payment?.delivered ?? null, sent: tx?.payment?.sent ?? null };
  state.phase = 'paid';
  render();
  $('pay').focus({ preventScroll: true });
}

async function confirm(hash) {
  for (let i = 0; i < 6; i++) {
    try {
      return await api(`/v1/transactions/${hash}?network=${state.link.network}`);
    } catch (error) {
      if (error.code !== 'NOT_FOUND') return null;
      await new Promise((r) => setTimeout(r, 1500));
    }
  }
  return null;
}

/** Looks for a sent payment on the network until it lands, fails, or can no longer land. */
function watch(hash, until) {
  stopWatching();
  const poll = async () => {
    let tx = null;
    let readable = true;
    try {
      tx = await api(`/v1/transactions/${hash}?network=${state.link.network}`);
    } catch (error) {
      readable = error.code === 'NOT_FOUND';
    }
    if (state.phase !== 'confirming') return;
    if (tx?.successful) return paid(hash, tx);
    if (tx) return refused({ code: 'TRANSACTION_FAILED', message: tx.payment?.resultCode ?? 'the transaction failed' });
    if (Date.now() <= until) return void (state.watching = setTimeout(poll, POLL_MS));
    // Past its time limit and not on the ledger: it can never land, so nothing moved.
    if (readable) return refused({ code: 'EXPIRED', message: 'The payment didn’t reach the network before its time limit, so nothing moved.' });
    state.phase = 'unknown';
    render();
  };
  state.watching = setTimeout(poll, POLL_MS);
}

function stopWatching() {
  clearTimeout(state.watching);
  state.watching = 0;
}

function fail(error) {
  if (error instanceof WalletError) state.error = error.declined ? { code: 'DECLINED' } : { code: 'WALLET', message: error.message };
  else state.error = error;
  render();
}

// Keep the "price held" line current without redrawing the form; redraw once, when it runs out.
setInterval(() => {
  const held = $('held');
  const b = state.built;
  if (!held || !b) return;
  const left = Math.max(0, Math.round((Date.parse(b.expiresAt) - Date.now()) / 1000));
  if (left === 0) {
    if (!held.dataset.expired) render();
    return;
  }
  held.textContent = `Price held for ${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}`;
}, 1000);

// --- Start ------------------------------------------------------------------------------------------

async function start() {
  try {
    state.link = await api(`/v1/payment_links/${encodeURIComponent(id)}`);
  } catch (error) {
    $('order-title').textContent = 'Payment link not found';
    $('price').hidden = true;
    $('pay-body').innerHTML = `<p class="problem"><strong>${error.status === 404 ? 'There’s no payment link here' : 'This link can’t be read right now'}</strong>${error.status === 404 ? 'Check the address with whoever sent it.' : 'Try again in a moment.'}</p>`;
    return;
  }
  renderOrder();
  state.from = state.link.currency;
  render();
  try {
    const pairs = await api(`/v1/pairs?network=${state.link.network}`);
    const into = pairs.pairs.filter((p) => p.to === state.link.currency).map((p) => p.from);
    state.coins = [state.link.currency, ...new Set(into)];
  } catch {
    state.coins = [state.link.currency];
  }
  await Promise.all(
    wallets.map(async (w) => {
      state.found[w.id] = await w.available();
    }),
  );
  if (!state.account) render();
}

start();
