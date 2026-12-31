// pappus.dev: the few live pieces on the landing page.
//
//   the hero's Pay screen and the big rate   GET /v1/swaps/markets  (Reflector's rate, the pools' prices)
//   the app's home, small                    GET /v1/wallets/{demo payer}
//   the contracts and the proof              GET /v1/proof  (the testnet deployment and recorded runs)

import { formatAmount } from '/assets/money.js';

const EXPLORER = 'https://stellar.expert/explorer/testnet';
const INVOICE = { ARS: 2_500_000, BRL: 8_500, MXN: 30_000 };
const UNITS = { ARS: 'pesos per US dollar', BRL: 'reais per US dollar', MXN: 'pesos per US dollar' };

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const money = (value, max = 2) => formatAmount(String(value), { max, min: 2 });
const short = (a) => (a ? `${a.slice(0, 4)}…${a.slice(-4)}` : '');
const tx = (hash, label = short(hash)) => `<a href="${EXPLORER}/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(label)}</a>`;

async function getJson(path) {
  const res = await fetch(path, { headers: { accept: 'application/json' } });
  const body = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(body?.error?.message ?? `HTTP ${res.status}`);
  return body;
}

/** A rate to a sensible number of places: 1,629.63 / 5.6491 / 19.9364. */
const rate = (value) => money(value, Number(value) >= 100 ? 2 : 4);
/** Decimal division for display only: what `amount` of a currency costs in dollars at `perDollar`. */
const dollars = (amount, perDollar) => (amount / Number(perDollar)).toFixed(2);

function ago(iso) {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60_000));
  return min < 1 ? 'Just now' : min === 1 ? 'A minute ago' : min < 60 ? `${min} minutes ago` : `At ${new Date(iso).toUTCString().slice(17, 22)} UTC`;
}

// --- Rates ------------------------------------------------------------------------------

let pools = [];
let chosen = 'ARS';

function renderHero() {
  const pool = pools.find((p) => p.currency === 'ARS');
  if (!pool) return;
  const invoice = INVOICE.ARS;
  // Buying exactly: the pools sell a dollar for `dollarBuys` pesos, so the invoice costs invoice ÷ dollarBuys.
  $('hero-pay').textContent = money(dollars(invoice, pool.dollarBuys));
  $('hero-rate').textContent = `${rate(pool.rate)} ARS per USD`;
  $('hero-spread').textContent = `${pool.spreadPercent}%${pool.weekend ? ', weekend' : ''}`;
  $('hero-when').textContent = `Oracle rate from ${ago(pool.rateAt).toLowerCase()}.`;
}

function renderRate() {
  const pool = pools.find((p) => p.currency === chosen);
  for (const b of $('rate-pick').querySelectorAll('button')) b.setAttribute('aria-pressed', String(b.dataset.ccy === chosen));
  if (!pool) {
    $('rate-figure').textContent = '…';
    return;
  }
  $('rate-figure').textContent = rate(pool.rate);
  $('rate-unit').textContent = UNITS[chosen] ?? `${chosen} per US dollar`;
  $('rate-source').textContent = `Reflector FX oracle on Stellar, ${ago(pool.rateAt).toLowerCase()}`;
  $('use-convert').textContent = `A dollar buys ${rate(pool.dollarBuys)} and costs ${rate(pool.dollarCosts)}`;
  $('use-pay').textContent = `Never under ${rate(pool.dollarBuys)} ${chosen} per dollar`;
}

async function loadRates() {
  try {
    pools = (await getJson('/v1/swaps/markets?network=testnet')).pools ?? [];
    renderHero();
    renderRate();
  } catch {
    $('rate-source').textContent = 'The oracle didn’t answer just now. Trying again shortly.';
    setTimeout(loadRates, 20_000);
  }
}

$('rate-pick').addEventListener('click', (e) => {
  const button = e.target.closest('button[data-ccy]');
  if (!button) return;
  chosen = button.dataset.ccy;
  renderRate();
});

// --- The app, small ------------------------------------------------------------------------

function activityLine(a) {
  const f = (x) => (x ? `${money(x.amount)} ${x.asset}` : '');
  switch (a.kind) {
    case 'convert':
      return [`Converted ${a.sent?.asset} to ${a.received?.asset}`, a.venue === 'fx_pool' ? 'Through the FX Pools' : 'On the order book', `+${f(a.received)}`, true];
    case 'pay':
      return [`Paid ${short(a.counterparty)}`, a.delivered ? `They received ${f(a.delivered)}` : '', `−${f(a.sent)}`, false];
    case 'receive':
      return [`Received from ${short(a.counterparty)}`, '', `+${f(a.received)}`, true];
    default:
      return null;
  }
}

async function renderMini(payer) {
  try {
    const w = await getJson(`/v1/wallets/${encodeURIComponent(payer)}?network=testnet`);
    $('mini-total').textContent = `$${money(w.totalUsd)}`;
    $('mini-balances').innerHTML = w.balances
      .filter((b) => b.usd !== null || b.asset === 'XLM')
      .slice(0, 3)
      .map((b) => `<li><span class="left"><span>${esc(b.asset)}</span><small>${esc(b.name)}</small></span><span class="right">${esc(money(b.amount))}</span></li>`)
      .join('');
    const lines = w.activity.map(activityLine).filter(Boolean).slice(0, 3);
    $('mini-feed').innerHTML = lines.length
      ? lines
          .map(([title, note, figure, incoming]) => `<li><span class="left"><span>${esc(title)}</span>${note ? `<small>${esc(note)}</small>` : ''}</span><span class="right${incoming ? ' in' : ''}">${esc(figure)}</span></li>`)
          .join('')
      : '<li class="muted">Nothing yet.</li>';
  } catch {
    $('mini-feed').innerHTML = '<li class="muted">Stellar testnet didn’t answer just now.</li>';
  }
}

// --- Contracts and proof -------------------------------------------------------------------

function linkContracts(d, account) {
  const ids = {
    'FX Pools': d.pools?.ARS?.contract ?? Object.values(d.pools ?? {})[0]?.contract,
    'FX Reserve': d.reserves?.pMXN?.contract,
    'FX Router': d.router?.contract,
    'FX Guard': d.guard?.contract,
    'FX Hedge': d.hedge?.contract,
    'FX Feed': d.treasury?.feed?.contract,
    'Pappus Account': account,
  };
  for (const b of $('contracts').querySelectorAll('b')) {
    const id = ids[b.textContent];
    if (id) b.innerHTML = `<a href="${EXPLORER}/contract/${esc(id)}" target="_blank" rel="noopener">${esc(b.textContent)}</a>`;
  }
}

async function renderProof() {
  const list = $('proof-list');
  try {
    const [p, live] = await Promise.all([getJson('/v1/proof'), getJson('/v1/reserves?network=testnet').catch(() => null)]);
    linkContracts(p.deployment ?? {}, p.demo?.account?.address);
    const rows = [];
    const reserveRows = [];
    const reserve = p.deployment?.reserves?.pMXN;
    const backing = live?.reserves?.find((r) => r.code === 'pMXN');
    if (reserve?.lock_tx) {
      reserveRows.push([
        'Locked the pMXN issuer, so only the FX Reserve can mint it',
        backing?.issuer?.locked ? 'Read from the ledger just now: the issuing key has weight zero and no other signer.' : 'The issuer handed the coin to the reserve, then set its own key’s weight to zero.',
        reserve.lock_tx,
      ]);
    }
    if (reserve?.mint_tx && reserve.minted) {
      const b = backing?.backing;
      reserveRows.push([
        `Minted ${money(reserve.minted)} pMXN for 10 USDC`,
        b?.ratioPercent
          ? `The reserve holds ${'$'}${money(b.usd)} against ${'$'}${money(b.liabilities)} of pMXN outstanding: ${money(b.ratioPercent)}%, over its ${money(b.floorPercent)}% floor.`
          : 'Paid in dollars, minted at the oracle’s rate less the spread, and redeemable the same way.',
        reserve.mint_tx,
      ]);
    }
    const best = p.swaps?.bestExecution;
    if (best) {
      rows.push([
        `Converted ${money(best.sold.amount)} ${best.sold.asset} to ${money(best.received)} ARS`,
        `The order book paid more than the pools’ ${money(best.pool)}, so it filled there, with the pools’ price as its minimum.`,
        best.tx,
      ]);
    }
    for (const pay of p.swaps?.payInTheirCurrency ?? []) {
      rows.push([
        `Paid a supplier ${money(pay.delivered)} BRL from ${money(pay.sold.amount)} ${pay.sold.asset}`,
        pay.via ? 'Through both pools in one transaction: pesos to dollars to reais.' : 'Converted and paid in one transaction.',
        pay.tx,
      ]);
    }
    const fromTreasury = p.treasury?.paid;
    if (fromTreasury?.tx) {
      rows.push([
        `Paid a supplier ${money(fromTreasury.delivered)} BRL from ${money(fromTreasury.sold.amount)} ${fromTreasury.sold.asset}, a Treasury coin`,
        `Sold at ${'$'}${money(fromTreasury.price.tUSDY)} each, RedStone’s USDY price from mainnet, then the dollars for reais, in one transaction.`,
        fromTreasury.tx,
      ]);
    }
    const agent = p.agentSwaps?.agentPaysSupplier;
    if (agent?.tx && agent.delivered) {
      rows.push([
        `An agent key paid a supplier ${money(agent.delivered.amount)} ${agent.delivered.asset} from ${money(agent.sold.amount)} ${agent.sold.asset}`,
        'Within the daily limit its owner set, to the one payee on its list. It was refused for anyone else, and for the eleventh dollar of the day.',
        agent.tx,
      ]);
    }
    rows.push(...reserveRows);
    const refused = p.demo?.guardRefusal;
    if (refused) rows.push([`Refused a payment under its floor`, `The exchange offered less than ${money(refused.floor)} EURC, so Stellar failed it and nothing moved.`, refused.tx]);
    if (p.deployment?.hedge?.create_tx) rows.push(['Deployed rate locks for ARS, BRL, MXN and EUR', 'The FX Hedge contract, settled by a keeper at the oracle’s fixing.', p.deployment.hedge.create_tx]);
    if (p.demo?.account?.created) rows.push(['Opened a Pappus Account', 'A smart account with a post-quantum owner key and a capped agent key.', p.demo.account.created]);
    list.innerHTML = rows
      .map(([what, note, hash]) => `<li><span class="what">${esc(what)}<small>${esc(note)}</small></span>${tx(hash)}</li>`)
      .join('');
    if (p.swaps?.payer) renderMini(p.swaps.payer);
  } catch {
    list.innerHTML = '<li class="muted">The record didn’t load just now. It’s in the repository under deployments/.</li>';
  }
}

// --- Chrome ------------------------------------------------------------------------------------

// The bar is night over the hero and turns to paper once the hero scrolls away.
function bindTopbar() {
  const bar = $('topbar');
  const hero = document.querySelector('.hero');
  if (!('IntersectionObserver' in window)) return;
  new IntersectionObserver(([entry]) => bar.classList.toggle('night', entry.isIntersecting), { rootMargin: '-72px 0px 0px 0px' }).observe(hero);
}

bindTopbar();
loadRates();
renderProof();
setInterval(() => document.visibilityState === 'visible' && loadRates(), 60_000);
