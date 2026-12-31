// Swaps (/app, or app.pappus.dev): quote a swap with the FX Pool contracts (one against
// USDC, or two through the FX Router between currencies) and the Stellar order book, show
// which fills and what each gives, each pool's breakers and limits, and sign the swap in
// the trader's wallet, for the trader or for someone it pays. Shares the connected account
// with the rate-lock desk (hedge.js) through a `pappus:account` event.
// Amounts stay decimal strings; plain numbers only size the limit gauges.

import { wallets, walletById, varial, checkNetwork } from '/assets/wallet.js';
import { formatAmount } from '/assets/money.js';

const NETWORK = 'testnet';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const state = {
  pools: [],
  router: null,
  poolError: null,
  sell: 'USDC',
  buy: 'ARS',
  /** The amount typed: what's paid ('sell'), or exactly what's got ('buy'), as for an invoice. */
  exact: 'sell',
  quote: null,
  quoting: false,
  error: null,
  found: {},
  wallet: null,
  account: '',
  /** The Treasury coin's price: RedStone's record and what the FX Feed publishes (GET /v1/treasury). */
  treasury: null,
  phase: 'idle', // idle | building | trustline | signing | submitting | confirming | done
  done: null,
  actionError: null,
};

const poolFor = (code) => state.pools.find((p) => p.currency === code) ?? null;
/** The pool of the Treasury coin, a tokenized Treasury fund held instead of idle dollars. */
const treasuryPool = () => state.pools.find((p) => p.kind === 'treasury') ?? null;
const isTreasury = (code) => poolFor(code)?.kind === 'treasury';
/** The pools a swap runs through: one against USDC, or the sold coin's then the bought coin's. */
const legs = () =>
  [state.sell, state.buy]
    .filter((code) => code !== 'USDC')
    .map((code) => ({ pool: poolFor(code), dollarsIn: code === state.buy }))
    .filter((leg) => leg.pool);
/** Units of a coin per US dollar, for keeping an amount's value when the coin changes. */
const perDollar = (code) => (code === 'USDC' ? 1 : Number(poolFor(code)?.rate) || null);

// --- Formatting -------------------------------------------------------------------------

/** An amount of `asset`: two places for USDC and the currency alike, more when tiny. */
const amount = (value) => {
  const text = String(value ?? '');
  return /^0\.00/.test(text) && /[1-9]/.test(text.slice(0, 9)) ? formatAmount(text, { max: 7, min: 2 }) : formatAmount(text, { max: 2, min: 2 });
};
/** A rate for reading: more places the smaller it is, so a peso-to-real rate still says something. */
const rate = (value) => formatAmount(value, { max: Number(value) >= 100 ? 2 : Number(value) >= 1 ? 4 : 6, min: 2 });
const ago = (iso) => {
  const sec = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
  return sec < 90 ? `${sec} s ago` : sec < 5400 ? `${Math.round(sec / 60)} min ago` : `${Math.round(sec / 3600)} h ago`;
};
/** Dollars for one unit of a coin priced per dollar: a Treasury coin's price. */
const dollarsEach = (perUsd) => (Number(perUsd) ? 1 / Number(perUsd) : null);
const dollars = (value) => (value === null ? '–' : `$${formatAmount(String(value), { max: 4, min: 4 })}`);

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
    INSUFFICIENT_BALANCE: 'Get test money on <a href="#home">Home</a> (dollars, pesos, reais and the Treasury coin), or swap a smaller amount.',
    SOURCE_NOT_FOUND: 'This account isn’t on testnet yet. <a href="#home">Get test money</a> on Home opens it.',
    TRADING_LIMIT: 'The pool caps how many dollars move in or out per 5 minutes and per day. Try a smaller amount, or wait for the window to reset.',
    INSUFFICIENT_LIQUIDITY: 'Try a smaller amount.',
    DESTINATION_NO_TRUSTLINE: 'Only they can add it: ask them to add the coin in their wallet, then try again.',
    DESTINATION_NOT_FOUND: 'Check the account, or ask them to fund it on testnet first.',
    RATE_MOVED: 'The rate moved further than you allowed. The quote has been refreshed: try again, or accept a wider move.',
    BREAKER_OPEN: 'This protects you from a price that jumped. It clears on its own within minutes.',
    PRICE_STALE: 'Swaps resume when the oracle next publishes, within five minutes.',
  };
  // Failures that aren't about the request get plain words, not a server's.
  const message = !error.status || error.status >= 500 ? 'The Stellar testnet didn’t answer just now.' : error.message;
  const hint = hints[error.code] ?? (!error.status || error.status >= 500 ? 'Try again in a moment.' : '');
  return `<div class="problem" role="alert"><p>${esc(message)}</p>${hint ? `<p class="hint">${hint}</p>` : ''}</div>`;
}

/** The field the amount was typed in; the other shows the quote's figure. */
const typed = () => $(state.exact === 'buy' ? 'swap-out' : 'swap-amount');

function terms() {
  const value = typed().value.trim().replace(/,/g, '');
  return { network: NETWORK, sell: state.sell, buy: state.buy, ...(state.exact === 'buy' ? { buyAmount: value } : { amount: value }) };
}

/** Who receives the swap when it isn't the trader: the account in the open "send to" box, or ''. */
const recipient = () => ($('swap-send-to').open ? $('swap-to').value.trim() : '');
const validAccount = (value) => /^G[A-Z2-7]{55}$/.test(value);
const short = (account) => `${account.slice(0, 4)}…${account.slice(-4)}`;

// --- The pools --------------------------------------------------------------------------

async function loadPool() {
  try {
    const markets = await retried(() => api(`/v1/swaps/markets?network=${NETWORK}`));
    state.pools = markets.pools;
    state.router = markets.router;
    state.poolError = state.pools.length ? null : { message: 'No swap pool is open on testnet right now.' };
    // A coin whose pool is gone, or two currencies with no router to join them, falls back to USDC.
    if (state.sell !== 'USDC' && !poolFor(state.sell)) state.sell = 'USDC';
    if (state.buy !== 'USDC' && !poolFor(state.buy)) state.buy = state.sell === 'USDC' ? (state.pools[0]?.currency ?? 'USDC') : 'USDC';
    if (state.sell !== 'USDC' && state.buy !== 'USDC' && !state.router) state.sell = 'USDC';
    if (treasuryPool()) state.treasury = await api(`/v1/treasury?network=${NETWORK}`).catch(() => state.treasury);
  } catch (error) {
    state.poolError = error;
  }
  renderCoins();
  renderPool();
  renderTreasury();
}

/**
 * Under what you pay: when paying, an offer to pay from the Treasury coin; once it's chosen,
 * the price it sells at and where that price comes from.
 */
function renderTreasury() {
  const box = $('swap-treasury');
  const pool = treasuryPool();
  const paying = $('swap-form').dataset.purpose === 'pay';
  if (!pool || (!paying && state.sell !== pool.currency)) {
    box.hidden = true;
    return;
  }
  box.hidden = false;
  if (state.sell === pool.currency) {
    const t = state.treasury;
    const source = t?.feed?.publishedAt ? `RedStone’s USDY price, published ${esc(ago(t.feed.publishedAt))}` : 'RedStone’s USDY price';
    box.innerHTML = `Sold at ${esc(dollars(dollarsEach(pool.rate)))} each (${source}), less the pool’s ${esc(pool.spreadPercent)}%.`;
  } else {
    box.innerHTML = `Holding the Treasury coin? <button class="inline-link" type="button" data-swap="treasury">Pay from it</button>: it’s sold for dollars, and the dollars for what they receive, in one transaction.`;
  }
  bind();
}

/** Both pickers list USDC and every pool's currency; built once, then only kept in step. */
function renderCoins() {
  const codes = ['USDC', ...state.pools.map((p) => p.currency)];
  for (const [id, chosen] of [
    ['swap-sell', state.sell],
    ['swap-buy', state.buy],
  ]) {
    const select = $(id);
    if ([...select.options].map((o) => o.value).join() !== codes.join()) {
      select.innerHTML = codes
        .map((code) => `<option value="${esc(code)}" title="${esc(code === 'USDC' ? 'US dollar (USDC)' : poolFor(code)?.name ?? code)}">${esc(code)}</option>`)
        .join('');
    }
    select.value = chosen;
  }
  const leg = legs();
  const contract = leg.length > 1 ? state.router?.contract : leg[0]?.pool.contract;
  if (contract) $('pool-link').href = `https://stellar.expert/explorer/testnet/contract/${contract}`;
}

/** Picks the coin paid or got; picking the other side's coin swaps the two. */
function choose(side, code) {
  const other = side === 'sell' ? 'buy' : 'sell';
  if (state[side] === code) return;
  if (state[other] === code) return flip();
  if (code !== 'USDC' && state[other] !== 'USDC' && !state.router) state[other] = 'USDC';
  // A new coin for the amount typed: keep about the same value in it.
  const input = typed();
  const value = Number(input.value.replace(/,/g, ''));
  if (side === state.exact && perDollar(state[side]) && perDollar(code) && value) {
    input.value = ((value / perDollar(state[side])) * perDollar(code)).toFixed(2);
  }
  state[side] = code;
  state.quote = null;
  renderCoins();
  renderPool();
  renderTreasury();
  requote();
}

function flip() {
  [state.sell, state.buy] = [state.buy, state.sell];
  // Keep roughly the same value: what you'd have got becomes what you pay.
  if (state.quote) $('swap-amount').value = String(Number(state.quote.buy.amount).toFixed(2));
  state.exact = 'sell';
  $('swap-out').value = '';
  state.quote = null;
  renderCoins();
  renderPool();
  renderTreasury();
  requote();
}

function gauge(label, flow, dollarsIn) {
  // Flow the other way frees room, so what's left can exceed the limit itself.
  const left = dollarsIn ? flow.dollarsInLeft : flow.dollarsOutLeft;
  const share = Math.max(0, Math.min(1, Number(left) / Number(flow.limit)));
  return `<div class="gauge">
    <p><span>${esc(label)}</span><span>${esc(amount(left))} USDC can ${dollarsIn ? 'come in' : 'go out'}</span></p>
    <span class="bar" role="img" aria-label="${Math.round(share * 100)}% left"><span style="width:${(share * 100).toFixed(1)}%"></span></span>
  </div>`;
}

/** The limit closer to running out: the 5-minute window's, or the day's. */
function tighter(p, dollarsIn) {
  const left = (flow) => Number(dollarsIn ? flow.dollarsInLeft : flow.dollarsOutLeft);
  return left(p.limits.day) < left(p.limits.window) ? ['Today, UTC', p.limits.day] : ['Next few minutes', p.limits.window];
}

const holds = (p) =>
  Object.entries(p.reserves)
    .map(([code, v]) => `${esc(amount(v))} ${esc(code)}`)
    .join(' and ');

function renderPool() {
  const box = $('swap-pool');
  const route = legs();
  if (!route.length) {
    box.innerHTML = state.poolError ? problem(state.poolError) : '';
    return;
  }
  const status = (p, named) =>
    `<p class="pool-status ${p.status === 'open' ? 'open' : 'held'}"><span class="dot" aria-hidden="true"></span>${
      named ? `${esc(p.currency)} pool, ${!p.rate ? 'no rate' : p.kind === 'treasury' ? `${esc(dollars(dollarsEach(p.rate)))} each` : `${esc(rate(p.rate))} per dollar`}. ` : ''
    }${esc(p.statusText)}${p.weekend ? ' Weekend spread.' : ''}</p>`;
  if (route.length === 1) {
    const { pool: p, dollarsIn } = route[0];
    box.innerHTML = `${status(p, false)}
      ${gauge('Next few minutes', p.limits.window, dollarsIn)}
      ${gauge('Today, UTC', p.limits.day, dollarsIn)}
      <p class="hint">The pool holds ${holds(p)}.</p>`;
    return;
  }
  // Two pools: the sold coin's pays out dollars, the bought coin's takes them in.
  box.innerHTML = `${route
    .map(({ pool: p, dollarsIn }) => {
      const [label, flow] = tighter(p, dollarsIn);
      return `${status(p, true)}${gauge(`${p.currency} pool, ${label.toLowerCase()}`, flow, dollarsIn)}`;
    })
    .join('')}
    <p class="hint">${route.map(({ pool: p }, i) => `${i ? 'the' : 'The'} ${esc(p.currency)} pool holds ${holds(p)}`).join('; ')}.</p>`;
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

const stroops = (value) => {
  const [w, f = ''] = String(value).split('.');
  return BigInt(w) * 10_000_000n + BigInt((f + '0000000').slice(0, 7));
};

/** The quote, unless it answers the other side than the one now typed (switched mid-quote). */
const current = () => (state.quote && state.quote.exact === state.exact ? state.quote : null);

const decimal = (n) => `${n / 10_000_000n}.${String(n % 10_000_000n).padStart(7, '0')}`;
const buying = (q) => q.exact === 'buy';

/** The least the swap will accept: what's written into the transaction from maxSlippagePercent.
 *  On the order book it is never below the pools' price. Buying exactly, all of it. */
function minimum(q) {
  if (buying(q)) return q.asked.buyAmount;
  const bps = BigInt(Math.round(Number(slip()) * 100));
  let min = (stroops(q.buy.amount) * (10_000n - bps)) / 10_000n;
  if (q.venue === 'stellar_dex') {
    const floor = stroops(q.compared.fxPool.amount);
    if (floor > min) min = floor;
  }
  return decimal(min);
}

/** Buying exactly, the most the swap may spend: on the order book the quote plus the slippage allowed,
 *  never more than the pools charge; on the pools, the quote itself. */
function maximum(q) {
  if (q.venue !== 'stellar_dex') return q.sell.amount;
  const bps = BigInt(Math.round(Number(slip()) * 100));
  const max = (stroops(q.sell.amount) * (10_000n + bps)) / 10_000n;
  const cap = stroops(q.compared.fxPool.amount);
  return decimal(max < cap ? max : cap);
}

/** Why a venue can't fill, in a few words. */
const shortReason = (reason) =>
  /limit/.test(reason)
    ? 'past its trading limit'
    : /holds/.test(reason)
      ? 'short of inventory'
      : /paused/.test(reason)
        ? 'paused'
        : /below/.test(reason)
          ? 'below the pool’s price'
          : /costs more/.test(reason)
            ? 'costs more than the pool'
            : 'no path for this amount';

/** Each venue's figure for the same amount, the one that fills marked. */
function venues(q) {
  const between = q.sell.asset !== 'USDC' && q.buy.asset !== 'USDC';
  const rows = [
    ['stellar_dex', 'Stellar order book', q.compared.stellarDex],
    ['fx_pool', between ? 'FX Pools, via USDC' : 'FX Pool', q.compared.fxPool],
  ];
  const items = rows
    .filter(([, , v]) => v)
    .map(([id, name, v]) => {
      const on = q.venue === id;
      const note = on
        ? id === 'fx_pool'
          ? 'fills at the oracle’s rate less the spread'
          : buying(q)
            ? 'costs less, so it fills'
            : 'pays more, so it fills'
        : v.available
          ? id === 'fx_pool'
            ? buying(q)
              ? 'the most it may cost'
              : 'the floor'
            : ''
          : shortReason(v.reason ?? '');
      return `<li${on ? ' class="on"' : ''}><span class="dot" aria-hidden="true"></span><span>${esc(name)}${note ? `<small>${esc(note)}</small>` : ''}</span><span class="num">${
        v.amount ? `${esc(amount(v.amount))} ${esc(v.asset ?? q.buy.asset)}` : '–'
      }</span></li>`;
    })
    .join('');
  return `<div class="venues"><ul aria-label="${buying(q) ? 'What each venue charges' : 'What each venue gives'}">${items}</ul>
    <p class="hint">${
      buying(q)
        ? 'The cheaper fills. Nothing costs more than the pool’s price, the oracle’s rate plus its spread.'
        : 'The better price fills. Nothing fills below the pool’s price, the oracle’s rate less its spread.'
    }</p></div>`;
}

function renderQuote() {
  const q = current();
  const box = $('swap-quote');
  const faucet = 'Need test money? <a href="#home">Get some on Home</a>.';
  const exactly = state.exact === 'buy';
  // The field not typed in shows the quote's figure, quieter than the one typed.
  const shownIn = $(exactly ? 'swap-amount' : 'swap-out');
  $('swap-amount').closest('.amount-input').classList.toggle('quoted', exactly);
  for (const chip of document.querySelectorAll('#swap-form input[name="slip"]')) chip.nextElementSibling.textContent = `${chip.value}% ${exactly ? 'more' : 'less'}`;
  document.querySelector('#swap-form .legend-note').textContent = exactly ? 'pay up to' : 'accept up to';
  box.classList.toggle('stale', state.quoting);
  if (!q) {
    if (document.activeElement !== shownIn) {
      shownIn.value = '';
      shownIn.placeholder = state.error ? '–' : '…';
    }
    $('swap-amount-hint').innerHTML = faucet;
    $('swap-min').textContent = exactly ? '' : 'Type here to pay an exact amount, such as an invoice.';
    box.innerHTML = state.error ? problem(state.error) : '<p class="muted">Pricing…</p>';
    return;
  }
  if (document.activeElement !== shownIn) shownIn.value = amount(exactly ? q.sell.amount : q.buy.amount);
  $('swap-buy-said').textContent = exactly ? `It costs ${amount(q.sell.amount)} ${q.sell.asset}.` : `You get ${amount(q.buy.amount)} ${q.buy.asset}.`;
  $('swap-amount-hint').innerHTML = exactly ? `At most ${esc(amount(maximum(q)))} ${esc(q.sell.asset)}, or nothing moves. ${faucet}` : faucet;
  $('swap-min').textContent = exactly
    ? `All ${amount(minimum(q))} ${q.buy.asset} arrives, or nothing moves.`
    : `At least ${amount(minimum(q))} ${q.buy.asset}, or nothing moves. Type here to pay an exact amount instead.`;
  $('swap-to-hint').textContent = `They receive the ${q.buy.asset} and you pay in ${q.sell.asset}, in one transaction. Their account needs a trustline for ${q.buy.asset}.`;
  const onBook = q.venue === 'stellar_dex';
  const between = q.sell.asset !== 'USDC' && q.buy.asset !== 'USDC';
  const local = q.sell.asset === 'USDC' ? q.buy.asset : q.sell.asset;
  // Between two currencies, say the rate whichever way round gives a number above one.
  const inverted = between && Number(q.rate) < 1;
  const shown = (value) => rate(inverted ? (1 / Number(value)).toFixed(8) : value);
  const per = inverted
    ? `${q.sell.asset} for each ${q.buy.asset} you get`
    : between
      ? `${q.buy.asset} for each ${q.sell.asset}`
      : q.sell.asset === 'USDC'
        ? `${local} for each USDC`
        : `${local} for each USDC you get`;
  const spreads = onBook
    ? `${(Number(q.fee.amount) / (Number(q.fee.amount) + Number(q.buy.amount)) * 100).toFixed(2)}%`
    : between
      ? q.route.map((l) => `${l.spreadPercent}%`).join(' + ')
      : `${q.spreadPercent}%`;
  box.innerHTML = `
    <p class="quote-label">Your rate</p>
    <p class="quote-rate"><span class="num">${esc(shown(q.effectiveRate))}</span> <span class="unit">${esc(per)}</span></p>
    <dl class="quote-facts">
      <div><dt>Oracle rate</dt><dd>${esc(shown(q.rate))}</dd><dd class="sub">${between ? 'from two rates, ' : ''}${esc(ago(q.rateAt))}</dd></div>
      <div><dt>${onBook ? 'Under the oracle' : 'Spread'}</dt><dd>${esc(spreads)}${q.weekend && !onBook ? ' (weekend)' : ''}</dd><dd class="sub">${esc(amount(q.fee.amount))} ${esc(q.fee.asset)}</dd></div>
      <div><dt>Arrives</dt><dd>In about 5 seconds</dd><dd class="sub">${
        onBook ? 'one path payment on the order book' : between ? `one transaction, via ${esc(amount(q.via.amount))} USDC` : 'one Stellar transaction'
      }</dd></div>
    </dl>
    ${venues(q)}`;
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

/** A payment from the Treasury coin, line by line: what was sold, at what price, and what arrived. */
function receipt(d) {
  const route = d.route ?? [];
  if (!route.length || !isTreasury(d.sell.asset)) return '';
  const [first, second] = route;
  const rows = [
    ['Treasury sold', `${amount(d.sell.amount)} ${d.sell.asset} at ${dollars(dollarsEach(first.rate))} each`],
    ['Price from', 'RedStone’s USDY/USD feed, through the FX Feed'],
  ];
  if (second) {
    rows.push(['Dollars between', `${amount(first.buy.amount)} USDC, pool to pool, never in your account`]);
    rows.push([d.to ? 'Delivered' : 'Bought', `${amount(d.buy.amount)} ${d.buy.asset} at ${rate(second.rate)} per dollar`]);
  } else {
    rows.push([d.to ? 'Delivered' : 'Bought', `${amount(d.buy.amount)} ${d.buy.asset}`]);
  }
  rows.push(['Spreads', route.map((leg) => `${leg.spreadPercent}%`).join(' and ')]);
  return `<dl class="receipt-rows">${rows.map(([k, v]) => `<div><dt>${esc(k)}</dt><dd>${esc(v)}</dd></div>`).join('')}</dl>
    <p class="hint">Amounts as quoted. The transaction shows each transfer exactly.</p>`;
}

function renderAct() {
  const box = $('swap-act');
  const q = current();
  if (state.phase === 'done' && state.done) {
    const d = state.done;
    box.innerHTML = `<div class="done"><p>${
      d.to
        ? `<strong>Paid.</strong> ${esc(short(d.to))} gets about ${esc(amount(d.buy.amount))} ${esc(d.buy.asset)} for your ${esc(amount(d.sell.amount))} ${esc(d.sell.asset)}.`
        : `<strong>Swapped.</strong> ${esc(amount(d.sell.amount))} ${esc(d.sell.asset)} for about ${esc(amount(d.buy.amount))} ${esc(d.buy.asset)}.`
    }</p>
      ${receipt(d)}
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
  // A pool that can't swap blocks only a swap through it; the order book may still fill.
  const blocked = q.venue === 'fx_pool' && legs().some(({ pool }) => pool.status !== 'open');
  const to = recipient();
  if ($('swap-form').dataset.purpose === 'pay' && !validAccount(to)) {
    // Paying needs someone to pay: the button waits for a valid account.
    box.innerHTML = `<button class="btn accent wide" type="button" disabled>${to ? 'Check the account you’re paying' : 'Enter who you’re paying'}</button>
      <p class="hint">Paste their Stellar account (G…). They receive exactly ${esc(amount(buying(q) ? minimum(q) : q.buy.amount))} ${esc(q.buy.asset)}.</p>`;
    return;
  }
  const got = buying(q) ? minimum(q) : q.buy.amount;
  const label = to
    ? `Pay ${buying(q) ? 'exactly ' : ''}${esc(amount(got))} ${esc(q.buy.asset)} to ${validAccount(to) ? esc(short(to)) : 'them'}`
    : buying(q)
      ? `Buy ${esc(amount(got))} ${esc(q.buy.asset)} for ${esc(amount(q.sell.amount))} ${esc(q.sell.asset)}`
      : `Swap ${esc(amount(q.sell.amount))} ${esc(q.sell.asset)} for ${esc(amount(q.buy.amount))} ${esc(q.buy.asset)}`;
  const promise = buying(q)
    ? `It spends at most ${esc(amount(maximum(q)))} ${esc(q.sell.asset)}.`
    : `${to ? 'They get at least' : 'It won’t accept less than'} ${esc(amount(minimum(q)))} ${esc(q.buy.asset)}.`;
  box.innerHTML = `<button class="btn accent wide" type="button" data-swap="swap"${state.quoting || blocked ? ' disabled' : ''}>${label}</button>
    <p class="hint">Your wallet signs. ${promise}</p>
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
    localStorage.setItem('pappus-hedge-account', JSON.stringify({ wallet, account }));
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
  if (what === 'treasury') return choose('sell', treasuryPool()?.currency ?? state.sell);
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
  const to = recipient();
  if (to && !validAccount(to)) {
    $('swap-to').setAttribute('aria-invalid', 'true');
    state.actionError = { status: 400, message: 'Their account starts with G and has 56 characters.' };
    return renderAct();
  }
  const asked = { ...state.quote.asked, account: state.account, maxSlippagePercent: slip(), ...(to && to !== state.account ? { to } : {}) };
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
    // The app refreshes balances and remembers who was paid.
    window.dispatchEvent(new CustomEvent('pappus:swapped', { detail: state.done }));
  } catch (error) {
    state.phase = 'idle';
    state.actionError = error?.code === 'CANCELLED' ? null : error;
    if (error?.code === 'RATE_MOVED') requote();
    renderAct();
  }
}

// --- Purpose: converting for yourself, or paying someone -------------------------------

/**
 * The app shows this desk under Convert and under Pay. Paying puts who's paid first, names
 * what they receive, and fixes that amount, as an invoice does; converting has no recipient.
 */
export function setPurpose(purpose) {
  const paying = purpose === 'pay';
  $('swap-form').dataset.purpose = paying ? 'pay' : 'convert';
  const box = $('swap-send-to');
  box.open = paying;
  box.hidden = !paying;
  document.querySelector('label[for="swap-out"]').textContent = paying ? 'They receive' : 'You get';
  document.querySelector('label[for="swap-to"]').textContent = paying ? 'Who you’re paying' : 'Their Stellar testnet account';
  if (paying && state.exact === 'sell') {
    // An invoice names what arrives: start from what the last quote would have delivered, rounded.
    const got = Number(current()?.buy.amount);
    state.exact = 'buy';
    $('swap-out').value = got >= 1 ? String(Math.round(got)) : '100';
  }
  state.actionError = null;
  renderTreasury();
  requote();
}

// --- Start ------------------------------------------------------------------------------

$('swap-form').addEventListener('input', (e) => {
  if (e.target.name === 'sell' || e.target.name === 'buy') return choose(e.target.name, e.target.value);
  if (e.target.name === 'slip') return renderQuote(), renderAct();
  if (e.target.name === 'to') {
    e.target.removeAttribute('aria-invalid');
    state.actionError = null;
    return renderAct();
  }
  // Typing either amount fixes that side; the other becomes the quote's.
  if (e.target.name === 'amount' || e.target.name === 'buyAmount') state.exact = e.target.name === 'buyAmount' ? 'buy' : 'sell';
  requote();
});
$('swap-send-to').addEventListener('toggle', () => {
  state.actionError = null;
  renderAct();
});
$('swap-form').addEventListener('submit', (e) => e.preventDefault());
$('swap-flip').addEventListener('click', flip);
// Someone to pay when you have no second account: the simulator's test anchor, which trusts every test coin.
$('swap-to-test').addEventListener('click', async (e) => {
  const button = e.currentTarget;
  button.disabled = true;
  try {
    const sim = await retried(() => api('/v1/simulations'));
    const input = $('swap-to');
    input.value = sim.accounts.anchor;
    input.dispatchEvent(new Event('input', { bubbles: true }));
  } catch (error) {
    state.actionError = error;
    renderAct();
  } finally {
    button.disabled = false;
  }
});
window.addEventListener('pappus:account', (e) => {
  if (e.detail?.from === 'swap') return;
  connect(e.detail?.wallet ?? null, e.detail?.account ?? '', false);
});

const saved = JSON.parse(localStorage.getItem('pappus-hedge-account') ?? 'null');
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
