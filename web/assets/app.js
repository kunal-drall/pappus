// The Pappus app shell (app.pappus.dev): five views over one account.
//
//   Home        what the account holds, in dollars at the oracle's rate; rates; recent activity
//   Convert     the swap desk (swap.js), for the account itself
//   Pay         the same desk with a recipient first and the amount they receive fixed
//   Rate locks  the rate-lock desk (hedge.js)
//   Activity    everything the account did lately, in plain terms
//
// The account is shared with swap.js and hedge.js through localStorage and the
// `pappus:account` event. The one thing this file asks the wallet to sign is the
// trustlines "Get test money" needs; swaps and locks are signed in their desks.

import { wallets, walletById, varial, checkNetwork } from '/assets/wallet.js';
import { formatAmount } from '/assets/money.js';
import { setPurpose } from '/assets/swap.js';

const NETWORK = 'testnet';
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const VIEWS = { home: 'Home', convert: 'Convert', pay: 'Pay', lock: 'Rate locks', activity: 'Activity' };
const ALIASES = { swap: 'convert' };
const PAYEES_KEY = 'pappus-payees';

const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
const amount = (v) => formatAmount(String(v ?? '0'), { max: 2, min: 2 });
const usd = (v) => `$${formatAmount(String(v ?? '0'), { max: 2, min: 2 })}`;

const state = {
  view: 'home',
  account: '',
  wallet: null,
  overview: null,
  overviewError: null,
  loading: false,
  markets: null,
  found: {},
};

// --- Views ------------------------------------------------------------------------------

function viewFromHash() {
  const name = location.hash.replace(/^#/, '');
  const view = ALIASES[name] ?? name;
  return Object.hasOwn(VIEWS, view) ? view : 'home';
}

function show(view) {
  state.view = view;
  for (const name of Object.keys(VIEWS)) $(`view-${name}`).hidden = name !== view;
  for (const link of document.querySelectorAll('.rail-nav a')) {
    if (link.dataset.view === view) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  $('view-title').textContent = VIEWS[view];
  document.title = view === 'home' ? 'Pappus' : `${VIEWS[view]} · Pappus`;
  // One swap desk serves Convert and Pay.
  if (view === 'convert' || view === 'pay') {
    const desk = document.querySelector('.swap-desk');
    const slot = $(view === 'pay' ? 'pay-slot' : 'convert-slot');
    if (desk.parentElement !== slot) slot.append(desk);
    setPurpose(view);
  }
  if (view === 'pay') renderPayees();
  // The rate-lock chart sizes itself to its box, which is empty while hidden.
  if (view === 'lock') window.dispatchEvent(new Event('resize'));
  if (view === 'home' || view === 'activity') refresh();
  window.scrollTo(0, 0);
}

// --- The account ------------------------------------------------------------------------

function setAccount(wallet, account) {
  const changed = account !== state.account;
  Object.assign(state, { wallet, account });
  if (changed) {
    state.overview = null;
    state.overviewError = null;
    faucetNote('');
  }
  render();
  if (account) refresh();
}

async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(body?.error?.message ?? `HTTP ${res.status}`), { code: body?.error?.code, status: res.status });
  return body;
}

async function postJson(path, body) {
  const res = await fetch(path, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error?.message ?? `HTTP ${res.status}`), { code: data?.error?.code, status: res.status, details: data?.error?.details });
  return data;
}

// --- Test money -------------------------------------------------------------------------

async function signWithWallet(xdr, networkPassphrase, what) {
  const wallet = walletById(state.wallet);
  if (!wallet) {
    await navigator.clipboard?.writeText(xdr).catch(() => undefined);
    const signed = window.prompt(`The ${what} transaction is copied. Sign it for testnet in your wallet and paste it here.`) ?? '';
    if (!signed.trim()) throw Object.assign(new Error('Nothing was signed.'), { code: 'CANCELLED' });
    return signed.trim();
  }
  await checkNetwork(wallet, networkPassphrase);
  return wallet.sign(xdr, { networkPassphrase, address: state.account });
}

const listSent = (sent) => sent.map((s) => `${formatAmount(s.amount, { max: 2, min: 0 })} ${s.asset}`).join(', ').replace(/, ([^,]*)$/, ' and $1');

function faucetNote(text, error = false) {
  const note = $('faucet-note');
  note.textContent = text;
  note.classList.toggle('error', error);
}

/** Opens a new wallet, adds the trustlines it lacks (signed in the wallet), and fills it with test coins. */
async function getTestMoney(button) {
  const account = state.account;
  button.disabled = true;
  faucetNote(state.overview?.exists === false ? 'Opening the account on testnet…' : 'Asking the faucet…');
  try {
    let sent;
    try {
      sent = await postJson('/v1/faucet', { network: NETWORK, account });
    } catch (error) {
      if (error.code !== 'TRUSTLINE_REQUIRED') throw error;
      faucetNote(`Approve ${error.details.assets.join(', ')} in your wallet, so the account can hold them…`);
      const signed = await signWithWallet(error.details.xdr, error.details.networkPassphrase, 'trustline');
      faucetNote('Adding them on Stellar…');
      await postJson('/v1/transactions', { network: NETWORK, xdr: signed });
      faucetNote('Sending the test money…');
      sent = await postJson('/v1/faucet', { network: NETWORK, account });
    }
    if (account !== state.account) return;
    faucetNote(`Added ${listSent(sent.sent)}.${sent.note ? ` ${sent.note}` : ''}`);
    state.overview = null;
    refresh();
  } catch (error) {
    if (error.code === 'CANCELLED') return faucetNote('');
    const wait = error.details?.retryAfterSec;
    faucetNote(
      error.code === 'RATE_LIMITED'
        ? `This account got test money within the hour. Try again in ${Math.ceil((wait ?? 3600) / 60)} min.`
        : error.message || 'The faucet didn’t answer. Try again shortly.',
      true,
    );
  } finally {
    button.disabled = false;
  }
}

async function refresh() {
  if (!state.account || state.loading) return;
  state.loading = true;
  const asked = state.account;
  try {
    const overview = await getJson(`/v1/wallets/${encodeURIComponent(asked)}?network=${NETWORK}`);
    if (asked !== state.account) return;
    state.overview = overview;
    state.overviewError = null;
  } catch (error) {
    if (asked === state.account) state.overviewError = error;
  } finally {
    state.loading = false;
  }
  render();
}

async function loadMarkets() {
  try {
    state.markets = await getJson(`/v1/swaps/markets?network=${NETWORK}`);
  } catch {
    // Testnet RPC hiccups: keep what we had, and try again shortly.
    state.markets = state.markets ?? { pools: [], failed: true };
    setTimeout(loadMarkets, 15_000);
  }
  renderRates();
}

// --- Home -------------------------------------------------------------------------------

function render() {
  renderWorth();
  renderBalances();
  renderFeed($('home-feed'), 6);
  renderFeed($('activity-feed'), Infinity);
}

function renderWorth() {
  const o = state.overview;
  const connect = $('home-connect');
  // Without a wallet there's no balance to show: the connect card leads instead.
  document.querySelector('.worth').hidden = !state.account;
  if (!state.account) {
    connect.hidden = false;
    connect.innerHTML = connectCard();
    return bindConnect();
  }
  connect.hidden = true;
  if (!o) {
    $('home-total').textContent = state.overviewError ? '–' : '…';
    $('home-note').textContent = state.overviewError ? 'Stellar testnet didn’t answer just now. Trying again shortly.' : `Reading ${short(state.account)} on Stellar testnet…`;
    return;
  }
  $('home-total').textContent = usd(o.totalUsd);
  $('home-note').textContent = o.exists
    ? 'Everything you hold, in US dollars at the oracle’s rates.'
    : `${short(o.account)} isn’t on Stellar testnet yet. Get test money opens it and fills it with test dollars, pesos and reais.`;
  $('home-explorer').href = o.explorer;
  $('home-explorer').hidden = false;
}

function connectCard() {
  const usable = wallets.filter((w) => w.networks.includes(NETWORK));
  const ready = usable.filter((w) => state.found[w.id]);
  const primary = ready.length
    ? ready.map((w, i) => `<button class="btn ${i ? 'quiet' : 'accent'}" type="button" data-connect="${w.id}">Connect ${esc(w.name)}</button>`).join('')
    : usable.some((w) => state.found[w.id] === null)
      ? '<button class="btn accent" type="button" disabled>Looking for your wallet…</button>'
      : `<a class="btn accent" href="${varial.install}" target="_blank" rel="noopener">Install Varial</a>`;
  return `<div class="connect-copy">
      <h2>Connect a Stellar wallet</h2>
      <p>Your wallet keeps the keys and signs every transaction. Pappus prices it, builds it and shows you what you hold.</p>
    </div>
    <div class="connect-do">
      <div class="connect-buttons">${primary}<button class="btn quiet" type="button" data-connect="manual">Enter an address</button></div>
      <form class="manual" id="home-manual" hidden novalidate>
        <label for="home-address">Stellar testnet account</label>
        <input id="home-address" placeholder="G…" autocomplete="off" spellcheck="false">
        <p class="hint">Sign in any wallet (Lobstr, xBull, Stellar Laboratory) and paste the signed transaction back when asked.</p>
        <button class="btn ink" type="submit">Continue</button>
      </form>
    </div>`;
}

function bindConnect() {
  for (const el of document.querySelectorAll('[data-connect]')) {
    el.addEventListener('click', async () => {
      if (el.dataset.connect === 'manual') {
        $('home-manual').hidden = false;
        return $('home-address').focus();
      }
      el.disabled = true;
      try {
        announce(el.dataset.connect, await walletById(el.dataset.connect).connect());
      } catch {
        el.disabled = false;
      }
    });
  }
  $('home-manual')?.addEventListener('submit', (e) => {
    e.preventDefault();
    const input = $('home-address');
    const value = input.value.trim();
    if (!/^G[A-Z2-7]{55}$/.test(value)) {
      input.setCustomValidity('A Stellar account starts with G and has 56 characters.');
      return input.reportValidity();
    }
    announce('manual', value);
  });
}

function announce(wallet, account) {
  localStorage.setItem('pappus-hedge-account', JSON.stringify({ wallet, account }));
  window.dispatchEvent(new CustomEvent('pappus:account', { detail: { wallet, account, from: 'app' } }));
  setAccount(wallet, account);
}

/** A coin's mark: its code in a round chip, coloured by family. */
const mark = (code) => `<span class="coin-mark c-${esc(code.toLowerCase())}" aria-hidden="true">${esc(code.slice(0, 1))}</span>`;

function renderBalances() {
  const box = $('home-balances');
  const o = state.overview;
  if (!state.account) return (box.innerHTML = '<p class="empty-line">No wallet connected.</p>');
  if (!o) return (box.innerHTML = '<p class="empty-line">…</p>');
  if (!o.balances.length) return (box.innerHTML = '<p class="empty-line">Nothing yet.</p>');
  box.innerHTML = `<table class="holdings"><caption class="sr-only">What the account holds</caption>
    <thead><tr><th scope="col">Asset</th><th scope="col" class="num">Balance</th><th scope="col" class="num">In dollars</th></tr></thead>
    <tbody>${o.balances
      .map(
        (b) => `<tr>
          <th scope="row"><span class="asset">${mark(b.asset)}<span><span class="coin-code">${esc(b.asset)}</span><span class="coin-name">${esc(b.name)}</span></span></span></th>
          <td class="num">${esc(amount(b.amount))}</td>
          <td class="num">${b.usd === null ? '<span class="muted">–</span>' : esc(usd(b.usd))}</td>
        </tr>`,
      )
      .join('')}</tbody></table>`;
}

function renderRates() {
  const box = $('home-rates');
  const pools = state.markets?.pools ?? [];
  if (!pools.length) return (box.innerHTML = `<li class="empty-line">${state.markets?.failed ? 'The oracle didn’t answer just now. Trying again…' : 'No rates right now.'}</li>`);
  box.innerHTML = pools
    .map((p) => {
      const open = p.status === 'open';
      return `<li>
        <span class="asset">${mark(p.currency)}<span><span class="coin-code">${esc(p.currency)}</span><span class="coin-name">${esc(p.name)}</span></span></span>
        <span class="rate num">${!p.rate ? '–' : p.kind === 'treasury' ? `$${esc(formatAmount(String(1 / Number(p.rate)), { max: 4, min: 4 }))}` : esc(formatAmount(p.rate, { max: Number(p.rate) >= 100 ? 2 : 4, min: 2 }))}</span>
        <span class="pool-state ${open ? 'open' : 'held'}">${open ? (p.weekend ? 'Open, weekend spread' : 'Open') : esc(p.status === 'paused' ? 'Paused' : 'Holding: oracle')}</span>
      </li>`;
    })
    .join('');
}

// --- Activity ---------------------------------------------------------------------------

const GLYPHS = {
  convert: '<path d="M5 9h12m0 0-3-3m3 3-3 3M19 15H7m0 0 3-3m-3 3 3 3"/>',
  pay: '<path d="M6 12h11m0 0-4-4m4 4-4 4"/>',
  send: '<path d="M6 12h11m0 0-4-4m4 4-4 4"/>',
  receive: '<path d="M18 12H7m0 0 4-4m-4 4 4 4"/>',
  rate_lock: '<rect x="7" y="11" width="10" height="8" rx="1.5"/><path d="M9.5 11V9a2.5 2.5 0 0 1 5 0v2"/>',
  trustline: '<path d="M12 7v10M7 12h10"/>',
  funded: '<path d="M12 7v10M7 12h10"/>',
  contract: '<path d="M9 8l-4 4 4 4M15 8l4 4-4 4"/>',
};

function when(iso) {
  const t = new Date(iso);
  const s = Math.max(0, (Date.now() - t.getTime()) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)} h ago`;
  return t.toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

const fig = (f, sign = '') => (f ? `${sign}${amount(f.amount)} ${f.asset}` : '');

function describe(a) {
  const venue = a.venue === 'stellar_dex' ? 'On the order book' : a.venue === 'fx_pool' ? 'Through the FX Pools' : '';
  switch (a.kind) {
    case 'convert':
      return { title: `Converted ${a.sent?.asset ?? ''} to ${a.received?.asset ?? ''}`, note: venue, main: fig(a.received, '+'), side: fig(a.sent, '−') };
    case 'pay':
      return { title: `Paid ${short(a.counterparty)}`, note: a.delivered ? `They received ${fig(a.delivered)}` : venue, main: fig(a.sent, '−'), side: venue };
    case 'send':
      return { title: `Sent to ${short(a.counterparty)}`, note: '', main: fig(a.sent, '−'), side: '' };
    case 'receive':
      return { title: `Received from ${short(a.counterparty)}`, note: '', main: fig(a.received, '+'), side: '' };
    case 'rate_lock':
      return a.received
        ? { title: 'Rate lock paid out', note: '', main: fig(a.received, '+'), side: '' }
        : { title: 'Locked a rate', note: 'Margin to the FX Hedge contract', main: fig(a.sent, '−'), side: '' };
    case 'trustline':
      return { title: `Added ${a.delivered?.asset ?? 'a coin'}`, note: 'The account can now hold it', main: '', side: '' };
    case 'funded':
      return { title: 'Account opened', note: '', main: fig(a.received, '+'), side: '' };
    default:
      return { title: 'Contract call', note: short(a.counterparty), main: fig(a.sent, '−') || fig(a.received, '+'), side: '' };
  }
}

function renderFeed(box, limit) {
  const o = state.overview;
  if (!state.account) return (box.innerHTML = `<li class="empty-line">${box.id === 'home-feed' ? 'Nothing yet.' : 'Connect a wallet to see its activity.'}</li>`);
  if (!o) return (box.innerHTML = '<li class="empty-line">…</li>');
  const items = o.activity.slice(0, limit);
  if (!items.length) return (box.innerHTML = '<li class="empty-line">Nothing yet. Convert or pay, and it shows here.</li>');
  box.innerHTML = items
    .map((a) => {
      const d = describe(a);
      const note = [a.successful ? d.note : 'Failed: nothing moved', when(a.at)].filter(Boolean).join(', ');
      return `<li class="item kind-${esc(a.kind)}${a.successful ? '' : ' failed'}">
        <a href="${EXPLORER}/tx/${esc(a.hash)}" target="_blank" rel="noopener">
          <span class="glyph" aria-hidden="true"><svg viewBox="0 0 24 24">${GLYPHS[a.kind] ?? GLYPHS.contract}</svg></span>
          <span class="what"><span class="title">${esc(d.title)}</span><span class="note">${esc(note)}</span></span>
          <span class="figures"><span class="main num">${esc(d.main)}</span>${d.side ? `<span class="side num">${esc(d.side)}</span>` : ''}</span>
        </a></li>`;
    })
    .join('');
}

// --- Pay: people paid before ------------------------------------------------------------

const payees = () => JSON.parse(localStorage.getItem(PAYEES_KEY) ?? '[]');

function remember(account, asset) {
  const list = payees().filter((p) => p.account !== account);
  list.unshift({ account, asset, at: Date.now() });
  localStorage.setItem(PAYEES_KEY, JSON.stringify(list.slice(0, 6)));
}

function renderPayees() {
  const box = $('payees');
  const list = payees();
  box.hidden = !list.length;
  if (!list.length) return;
  box.innerHTML = `<p class="payees-label">Paid before</p><div class="payee-list">${list
    .map((p) => `<button type="button" class="payee" data-account="${esc(p.account)}" data-asset="${esc(p.asset)}">${mark(p.asset)}<span>${esc(short(p.account))}</span><small>${esc(p.asset)}</small></button>`)
    .join('')}</div>`;
  for (const el of box.querySelectorAll('.payee')) {
    el.addEventListener('click', () => {
      const to = $('swap-to');
      to.value = el.dataset.account;
      to.dispatchEvent(new Event('input', { bubbles: true }));
      const buy = $('swap-buy');
      if ([...buy.options].some((o) => o.value === el.dataset.asset) && buy.value !== el.dataset.asset) {
        buy.value = el.dataset.asset;
        buy.dispatchEvent(new Event('input', { bubbles: true }));
      }
      $('swap-out').focus();
    });
  }
}

// --- Start ------------------------------------------------------------------------------

window.addEventListener('hashchange', () => show(viewFromHash()));
$('home-faucet').addEventListener('click', (e) => getTestMoney(e.currentTarget));
window.addEventListener('pappus:account', (e) => {
  if (e.detail?.from === 'app') return;
  setAccount(e.detail?.wallet ?? null, e.detail?.account ?? '');
});
window.addEventListener('pappus:swapped', (e) => {
  const done = e.detail;
  if (done?.to) remember(done.to, done.buy?.asset ?? '');
  setTimeout(refresh, 4000);
});

const saved = JSON.parse(localStorage.getItem('pappus-hedge-account') ?? 'null');
if (saved?.account) Object.assign(state, { wallet: saved.wallet ?? null, account: saved.account });
for (const w of wallets) {
  state.found[w.id] = null;
  w.available()
    .then((ok) => (state.found[w.id] = ok))
    .catch(() => (state.found[w.id] = false))
    .finally(() => !state.account && renderWorth());
}
render();
show(viewFromHash());
loadMarkets();
setInterval(() => document.visibilityState === 'visible' && (state.view === 'home' || state.view === 'activity') && refresh(), 30_000);
setInterval(() => document.visibilityState === 'visible' && state.view === 'home' && loadMarkets(), 60_000);
