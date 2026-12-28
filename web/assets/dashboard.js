// Pappus dashboard. Everything here talks to the same public API that integrators use.
// Owner keys (ML-DSA-44) and agent keys (Ed25519) are made and kept in this browser;
// only public keys and signatures are sent to the server.

import {
  accountCall,
  agentSecret,
  askUnlock,
  currentOwner,
  downloadBackup,
  ed,
  fingerprint,
  forgetEverything,
  hasAgentSecret,
  loadAgents,
  loadOwner,
  lockOwner,
  makeKey,
  markAgents,
  MIN_PASSPHRASE,
  ownerRecord,
  requireOwner,
  restoreBackup,
  saveAgents,
  storeAgent,
  storeOwner,
  updateOwnerRecord,
  upsertAgent,
} from '/assets/owner-key.js';
import { amount as fmtAmount, describe, explainRefusal, periodWords, shortKey, when } from '/assets/agent-terms.js';
import { formatAmount } from '/assets/money.js';

const $ = (id) => document.getElementById(id);
const ORIGIN = location.origin;
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const STORE = { owner: 'pappus.v1.owner', address: 'pappus.v1.address', agents: 'pappus.v1.agents', activity: 'pappus.v1.activity' };

export const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
/** A decimal string for display, escaped: cut to `digits` places, never rounded up. */
const number = (value, digits = 2) => (value === null || value === undefined || value === '' ? '—' : esc(formatAmount(value, { max: digits })));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const unhex = (text) => Uint8Array.from(text.match(/.{2}/g) ?? [], (b) => parseInt(b, 16));
export const short = (text, n = 6) => (text && text.length > n * 2 + 1 ? `${text.slice(0, n)}…${text.slice(-n)}` : text);
const receiptLink = (hash, label = 'Open the receipt') => `<a href="/t/${esc(hash)}?network=testnet">${esc(label)}</a>`;
const txLink = (hash, label) => `<a${label ? '' : ' class="hash"'} href="${EXPLORER}/tx/${esc(hash)}" target="_blank" rel="noopener">${esc(label ?? short(hash, 8))}</a>`;

export class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error?.code ?? 'HTTP_ERROR';
    this.details = body?.error?.details;
  }
}

export async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

export const errorBox = (error) =>
  `<div class="error-box" role="alert"><code>${esc(error.code ?? 'ERROR')}</code> ${esc(error.message)}${
    error.details?.explorer ? ` ${txLink(error.details.hash, 'See the transaction')}` : ''
  }</div>`;

export function formData(form) {
  const data = {};
  for (const [key, value] of new FormData(form)) if (String(value).trim() !== '') data[key] = String(value).trim();
  return data;
}

export async function busy(button, task) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = `${label.replace(/…$/, '')}…`;
  try {
    return await task();
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

export function copyButton(text, label = 'Copy') {
  const id = `copy-${Math.random().toString(36).slice(2)}`;
  queueMicrotask(() => {
    const button = document.getElementById(id);
    button?.addEventListener('click', async () => {
      await navigator.clipboard.writeText(text);
      button.textContent = 'Copied';
      setTimeout(() => (button.textContent = label), 1500);
    });
  });
  return `<button class="btn quiet small" type="button" id="${id}">${esc(label)}</button>`;
}

// --- Tabs ----------------------------------------------------------------------
// Routing lives in console.js; each tool panel registers a loader here, run the
// first time the panel opens (the markets panel reloads each time).

export const loaders = {};

// --- Pairs ---------------------------------------------------------------------

const pairsCache = new Map();
async function pairs(network) {
  if (!pairsCache.has(network)) pairsCache.set(network, api(`/v1/pairs?network=${network}`));
  return pairsCache.get(network);
}

async function bindPairSelects(networkSelect, fromSelect, toSelect, defaults) {
  const fill = async () => {
    const { pairs: list } = await pairs(networkSelect.value);
    const froms = [...new Set(list.map((p) => p.from))];
    const keepFrom = froms.includes(fromSelect.value) ? fromSelect.value : froms.includes(defaults.from) ? defaults.from : froms[0];
    fromSelect.innerHTML = froms.map((c) => `<option${c === keepFrom ? ' selected' : ''}>${esc(c)}</option>`).join('');
    fillTo(list);
  };
  const fillTo = (list) => {
    const tos = list.filter((p) => p.from === fromSelect.value).map((p) => p.to);
    const keep = tos.includes(toSelect.value) ? toSelect.value : tos.includes(defaults.to) ? defaults.to : tos[0];
    toSelect.innerHTML = tos.map((c) => `<option${c === keep ? ' selected' : ''}>${esc(c)}</option>`).join('');
  };
  networkSelect.addEventListener('change', fill);
  fromSelect.addEventListener('change', async () => fillTo((await pairs(networkSelect.value)).pairs));
  await fill();
}

// --- Overview ------------------------------------------------------------------

loaders.markets = async () => {
  api('/v1/pulse')
    .then(({ probes, measuredAt }) => {
      $('ov-pulse').innerHTML = probes
        .map((p) => {
          const settles = p.verdict === 'ok';
          return `<tr><td>${number(p.amount, 0)} ${esc(p.from)} to ${esc(p.to)}</td><td class="num">${p.offered === null ? 'No route' : number(p.offered)}</td><td class="num">${number(p.floor)}</td><td><span class="status ${settles ? 'settles' : 'refused'}">${settles ? 'Settles' : 'Refused'}</span></td></tr>`;
        })
        .join('');
      $('ov-pulse-time').textContent = `Stellar mainnet, measured ${new Date(measuredAt).toLocaleTimeString()}. Refreshes every minute on the server.`;
    })
    .catch((error) => ($('ov-pulse').innerHTML = `<tr><td colspan="4">${errorBox(error)}</td></tr>`));

  api('/v1/corridors?network=mainnet')
    .then(({ corridors }) => {
      $('ov-corridors').innerHTML = corridors
        .map((c) => {
          const safe = c.onChain ? Number(c.onChain.maxSafeUsdc) : null;
          return `<tr><td><strong>${esc(c.country)}</strong></td><td>${esc(c.token.code)}</td><td class="num">${safe ? `${number(safe, 0)} USDC` : '<span class="error">None now</span>'}</td><td>${esc(c.cashOut.anchor)} <span class="status ${c.cashOut.live ? 'settles' : 'refused'}">${c.cashOut.live ? 'Open' : 'Closed'}</span></td></tr>`;
        })
        .join('');
    })
    .catch((error) => ($('ov-corridors').innerHTML = `<tr><td colspan="4">${errorBox(error)}</td></tr>`));

  const address = localStorage.getItem(STORE.address);
  if (!address) {
    $('ov-account').innerHTML = `<p class="muted">No account in this browser yet.</p><p><a class="btn quiet small" href="#accounts">Create one on testnet</a></p>`;
    return;
  }
  try {
    const account = await api(`/v1/accounts/${address}?network=testnet`);
    const agents = loadAgents().filter((a) => !a.revoked);
    $('ov-account').innerHTML = `<p class="hash">${esc(address)}</p>${balancesHtml(account.balances)}<p class="fine">${agents.length} active agent key${agents.length === 1 ? '' : 's'} in this browser. <a href="#accounts">Manage</a></p>`;
  } catch (error) {
    $('ov-account').innerHTML = errorBox(error);
  }
};

// --- Quotes --------------------------------------------------------------------

const VERDICTS = {
  ok: ['settles', 'Settles: the best route clears the floor'],
  no_safe_route: ['refused', 'Refused: every route delivers less than the floor'],
  no_route: ['refused', 'Refused: the exchange has no route for this pair'],
  no_reference: ['refused', 'Refused: no trustworthy reference price right now'],
};

function renderQuote(q) {
  const [cls, text] = VERDICTS[q.verdict] ?? ['refused', q.verdict];
  const ref = q.reference;
  const feeds = ref.feeds
    .map(
      (f) =>
        `<tr><td>${esc(FEED_NAMES[f.name] ?? f.name)}<span class="sub">${f.records > 1 ? `median of ${f.records} prices, latest ${f.spot === null ? '—' : number(f.spot, 6)}` : `${esc(shortAsset(f.from))} to ${esc(shortAsset(f.to))}`}</span></td><td class="num">${f.rate === null ? '—' : number(f.rate, 6)}</td><td class="num">${f.ageSec === null ? (f.error ? esc(f.error) : '—') : `${Math.round(f.ageSec / 60)} min`}</td></tr>`,
    )
    .join('');
  const routes = q.routes
    .slice(0, 6)
    .map(
      (r) =>
        `<tr><td>${esc(r.venue)}</td><td class="num">${number(r.amountOut, 4)}</td><td class="num">${r.deviationBps > 0 ? '+' : ''}${(r.deviationBps / 100).toFixed(2)}%</td><td><span class="status ${r.safe ? 'settles' : 'refused'}">${r.safe ? 'Above floor' : 'Below floor'}</span></td></tr>`,
    )
    .join('');
  return `
    <div class="verdict"><span class="status ${cls}">${esc(text)}</span></div>
    <p class="headline-num">${
      q.best
        ? `${number(q.best.amountOut, 4)} <small>${esc(q.to.code)} offered</small>`
        : q.routes[0]
          ? `${number(q.routes[0].amountOut, 4)} <small>${esc(q.to.code)} offered, under the floor</small>`
          : `None <small>no route offered</small>`
    }</p>
    ${q.reason && q.verdict !== 'ok' ? `<p class="reason">${esc(q.reason)}</p>` : ''}
    <dl class="facts">
      <div><dt>Floor (least it must deliver)</dt><dd>${q.minOut === null ? '—' : `${number(q.minOut, 4)} ${esc(q.to.code)}`}</dd></div>
      <div><dt>Reference rate</dt><dd>${ref.rate ? `${Number(ref.rate).toFixed(6)} <span class="sub">${ref.basis === 'market' ? 'market price' : 'official rate'}</span>` : '—'}</dd></div>
      ${ref.basisBps === null ? '' : `<div><dt>Against the official rate</dt><dd>${ref.basisBps > 0 ? '+' : ''}${(ref.basisBps / 100).toFixed(2)}% <span class="sub">allowed ±${(ref.limits.maxBasisBps / 100).toFixed(0)}%</span></dd></div>`}
      ${ref.error ? `<div><dt>Why there is no reference</dt><dd>${esc(ref.error.message)}</dd></div>` : ''}
      <div><dt>Computed</dt><dd>${ref.source === 'contract' ? 'On-chain by the guard' : 'Off-chain, same rules'}</dd></div>
      ${q.fee.bps ? `<div><dt>Your fee</dt><dd>${number(q.fee.amount, 4)} ${esc(q.fee.asset)}</dd></div>` : ''}
    </dl>
    ${q.id ? quoteBuildForm(q) : ''}
    <h3>Price sources (Reflector oracles)</h3>
    <div class="table-scroll"><table class="ruled compact"><thead><tr><th scope="col">Source</th><th scope="col" class="num">Rate</th><th scope="col" class="num">Age</th></tr></thead><tbody>${feeds || '<tr><td colspan="3">None</td></tr>'}</tbody></table></div>
    <h3>Routes on the Stellar exchange</h3>
    <div class="table-scroll"><table class="ruled compact"><thead><tr><th scope="col">Route</th><th scope="col" class="num">Delivers</th><th scope="col" class="num">Against reference</th><th scope="col">Guard</th></tr></thead><tbody>${routes || '<tr><td colspan="4">No routes</td></tr>'}</tbody></table></div>`;
}

const FEED_NAMES = { fiat: 'Official exchange rate', market: 'Market price, exchanges', dex: 'Market price, Stellar exchange' };
const shortAsset = (asset) => (asset.length > 20 ? `${asset.slice(0, 4)}…${asset.slice(-4)}` : asset);

function quoteBuildForm(q) {
  return `
    <form class="quote-build" data-quote-id="${esc(q.id)}" data-network="${esc(q.network)}" data-to="${esc(q.to.code)}" data-expires="${esc(q.expiresAt)}">
      <p class="quote-lock"><span class="status settles">Floor locked</span> <span data-countdown>for 60 s</span>. Build the payment from this quote and it must deliver at least ${number(q.minOut, 4)} ${esc(q.to.code)}.</p>
      <div class="field-row">
        <div class="field"><label for="qb-source">Paying account</label><input id="qb-source" name="source" placeholder="G…" autocomplete="off" spellcheck="false" required></div>
        <div class="field"><label for="qb-dest">Recipient</label><input id="qb-dest" name="destination" placeholder="G… (empty: the paying account)" autocomplete="off" spellcheck="false"></div>
      </div>
      <button class="btn" type="submit">Build this payment</button>
      <div class="quote-build-result" aria-live="polite"></div>
    </form>`;
}

let lockTimer = null;

/** Counts down a quote's floor lock; once it lapses, offers a fresh quote instead of a stale one. */
function startQuoteLock(container) {
  clearInterval(lockTimer);
  const form = container.querySelector('.quote-build');
  if (!form) return;
  const expires = Date.parse(form.dataset.expires);
  const label = form.querySelector('[data-countdown]');
  const tick = () => {
    const left = Math.round((expires - Date.now()) / 1000);
    if (left > 0) {
      label.textContent = `for ${left} s`;
      return;
    }
    clearInterval(lockTimer);
    form.querySelector('.quote-lock').innerHTML =
      'This quote has expired, so its floor no longer holds. <button class="btn small quiet" type="button" data-requote>Quote again</button>';
    form.querySelector('button[type=submit]').disabled = true;
    form.querySelector('[data-requote]').addEventListener('click', () => $('quote-form').requestSubmit());
  };
  tick();
  lockTimer = setInterval(tick, 1000);
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const out = form.querySelector('.quote-build-result');
    busy(form.querySelector('button[type=submit]'), async () => {
      try {
        const body = { quoteId: form.dataset.quoteId, ...formData(form) };
        out.innerHTML = renderUnsigned(await api('/v1/payments', body), form.dataset.to);
      } catch (error) {
        out.innerHTML = errorBox(error);
      }
    });
  });
}

/** An unsigned payment, ready for the paying account to sign. */
function renderUnsigned(p, toCode) {
  return `
    <div class="verdict"><span class="status settles">Ready to sign</span></div>
    <p class="headline-num">${number(p.expectedOut, 4)} <small>${esc(toCode)} expected</small></p>
    <dl class="facts">
      <div><dt>Floor written into the payment</dt><dd>${number(p.destMin, 4)} ${esc(toCode)}</dd></div>
      <div><dt>Expires</dt><dd>${new Date(p.expiresAt).toLocaleTimeString()}</dd></div>
      <div><dt>Transaction hash</dt><dd class="hash">${esc(short(p.hash, 8))}</dd></div>
    </dl>
    <h3>Unsigned transaction</h3>
    <pre class="code xdr">${esc(p.xdr)}</pre>
    <div class="copy-row">${copyButton(p.xdr, 'Copy transaction')}</div>
    <p class="fine">Sign it with the paying account in your wallet (Varial, MetaMask, Lobstr or Stellar Laboratory), then submit it on the Payments page. If the market moves under the floor before it lands, the network refuses it and nothing is exchanged.</p>`;
}

function quoteBody(form) {
  const data = formData(form);
  const body = { network: data.network, from: data.from, to: data.to, amount: data.amount };
  if (data.toleranceBps) body.toleranceBps = Number(data.toleranceBps);
  if (data.feeBps && data.feeBps !== '0') body.feeBps = Number(data.feeBps);
  return body;
}

function updateCurl() {
  const body = quoteBody($('quote-form'));
  $('quote-curl').textContent = `curl -X POST ${ORIGIN}/v1/quotes \\\n  -H 'content-type: application/json' \\\n  -d '${JSON.stringify(body)}'`;
}

loaders.quotes = async () => {
  const form = $('quote-form');
  await bindPairSelects($('q-network'), $('q-from'), $('q-to'), { from: 'USDC', to: 'EURC' });
  form.addEventListener('input', updateCurl);
  form.addEventListener('change', updateCurl);
  updateCurl();
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const result = $('quote-result');
    busy(form.querySelector('button[type=submit]'), async () => {
      result.classList.add('loading');
      try {
        result.innerHTML = renderQuote(await api('/v1/quotes', quoteBody(form)));
        startQuoteLock(result);
      } catch (error) {
        result.innerHTML = errorBox(error);
      } finally {
        result.classList.remove('loading');
      }
    });
  });
};

// --- Payments ------------------------------------------------------------------

loaders.build = async () => {
  const form = $('pay-form');
  await bindPairSelects($('p-network'), $('p-from'), $('p-to'), { from: 'USDC', to: 'EURC' });
  $('p-network').addEventListener('change', () => ($('s-network').value = $('p-network').value));
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    const result = $('pay-result');
    busy(form.querySelector('button[type=submit]'), async () => {
      try {
        const data = formData(form);
        result.innerHTML = renderUnsigned(await api('/v1/payments', data), data.to)
          .replace('then submit it on the Payments page', 'then paste the signed version below');
      } catch (error) {
        result.innerHTML = errorBox(error);
      }
    });
  });

  const submit = $('submit-form');
  submit.addEventListener('submit', (event) => {
    event.preventDefault();
    busy(submit.querySelector('button[type=submit]'), async () => {
      try {
        const r = await api('/v1/transactions', formData(submit));
        $('submit-result').innerHTML = `<div class="ok-box">Settled in ledger ${esc(r.ledger)}. <a href="/t/${esc(r.hash)}?network=${esc(r.network)}">Open the receipt</a> or <a href="${esc(r.explorer)}" target="_blank" rel="noopener">view it on the explorer</a>.</div>`;
      } catch (error) {
        $('submit-result').innerHTML = errorBox(error);
      }
    });
  });
};

// --- Deposits ------------------------------------------------------------------

loaders.deposits = async () => {
  const address = localStorage.getItem(STORE.address);
  if (address) {
    $('d-use-account').hidden = false;
    $('d-use-account').addEventListener('click', () => ($('d-recipient').value = address));
  }
  const form = $('dep-form');
  form.addEventListener('submit', (event) => {
    event.preventDefault();
    busy(form.querySelector('button[type=submit]'), async () => {
      try {
        const d = await api('/v1/deposits/cctp', formData(form));
        $('m-chain').value = $('d-chain').value;
        $('dep-result').innerHTML = `
          <div class="verdict"><span class="status settles">Two calls to send</span></div>
          <p class="headline-num">${number(d.expectedOnStellar, 7)} <small>USDC arrives on Stellar ${esc(d.stellarNetwork)}</small></p>
          <dl class="facts">
            <div><dt>Route</dt><dd>${esc(d.sourceChain)} (domain ${esc(d.sourceDomain)}) to Stellar (domain ${esc(d.destinationDomain)})</dd></div>
            <div><dt>Most Circle may charge</dt><dd>${number(d.maxFee, 6)} USDC</dd></div>
            <div><dt>Recipient</dt><dd class="hash">${esc(short(d.recipient, 8))}</dd></div>
          </dl>
          ${(d.warnings ?? []).map((w) => `<div class="error-box">${esc(w)}</div>`).join('')}
          <ol class="calls">${d.calls
            .map(
              (c) => `<li><h3>${c.step === 'approve' ? 'Approve USDC' : 'Burn with a Stellar hook'}</h3>
                <p class="fine">To <span class="hash">${esc(c.to)}</span> on ${esc(c.chain)}, value ${esc(c.value)}</p>
                <pre class="code xdr">${esc(c.data)}</pre><div class="copy-row">${copyButton(c.data, 'Copy calldata')}</div></li>`,
            )
            .join('')}</ol>`;
      } catch (error) {
        $('dep-result').innerHTML = errorBox(error);
      }
    });
  });

  const mint = $('mint-form');
  mint.addEventListener('submit', (event) => {
    event.preventDefault();
    busy(mint.querySelector('button[type=submit]'), async () => {
      try {
        const r = await api('/v1/deposits/cctp/complete', formData(mint));
        $('mint-result').innerHTML =
          r.status === 'forwarded'
            ? `<div class="ok-box">Minted and forwarded on Stellar. ${txLink(r.stellarTxHash, 'View the transaction')}</div>`
            : `<div class="error-box">${esc(r.detail ?? r.next ?? r.status)}</div>`;
      } catch (error) {
        $('mint-result').innerHTML = errorBox(error);
      }
    });
  });
};

// --- Simulator -----------------------------------------------------------------

const sim = { state: null, corridor: 'ARS', history: [] };
const SIM_TOLERANCE_BPS = 50;

const simCorridor = () => sim.state?.corridors.find((c) => c.corridor === sim.corridor);

function renderSim() {
  const s = sim.state;
  const c = simCorridor();
  if (!s || !c) return;
  $('sim-corridors').innerHTML =
    '<legend>Send to</legend>' +
    s.corridors
      .map(
        (x) =>
          `<button type="button" data-corridor="${esc(x.corridor)}" aria-pressed="${x.corridor === sim.corridor}">${esc(x.country)}<small>${esc(x.currency)}, as test ${esc(x.corridor)}</small></button>`,
      )
      .join('');
  $('sim-scenarios').innerHTML = Object.entries(s.scenarios)
    .map(([key, v]) => `<button type="button" data-scenario="${esc(key)}" aria-pressed="${c.scenario === key}">${esc(v.label)}</button>`)
    .join('');
  $('sim-explain').textContent = c.error
    ? `Could not read this market: ${c.error}`
    : (s.scenarios[c.scenario]?.explain ?? 'The order book is empty. Pick a market condition to fill it.');
  const deepest = Math.max(1, ...c.book.map((t) => t.depthUsdc));
  $('sim-book').innerHTML = c.book.length
    ? `<div class="book-row"><span class="fine">Price against reference</span><span class="fine">Liquidity</span><span class="fine num">USDC</span></div>` +
      c.book
        .map(
          (t) =>
            `<div class="book-row${t.discountBps > SIM_TOLERANCE_BPS ? ' under' : ''}"><span>${(t.discountBps / 100).toFixed(2)}% under</span><span class="book-bar" style="width:${Math.max(2, (t.depthUsdc / deepest) * 100).toFixed(1)}%"></span><span class="num">${number(t.depthUsdc, 0)}</span></div>`,
        )
        .join('') +
      `<p class="book-floor">Guard floor: 0.50% under the reference, ${number(c.referencePerUsd, 2)} ${esc(c.corridor)} per USD. Liquidity priced below it shows in red.</p>`
    : '<p class="muted">No offers.</p>';
  updateSendLabel();
  const a = s.accounts;
  const acct = (label, id) => `<a href="${esc(s.explorer)}/account/${esc(id)}" target="_blank" rel="noopener">${label}</a>`;
  $('sim-accounts').innerHTML = `${esc(s.simulated)} Simulator accounts on testnet: ${acct('test asset issuer', a.issuer)}, ${acct('market maker', a.maker)}, ${acct('sender', a.sender)} (${number(s.senderUsdc, 2)} test USDC), ${acct('test anchor', a.anchor)}.`;
}

function updateSendLabel() {
  const c = simCorridor();
  const amount = $('sim-amount').value.trim() || '0';
  if (c) $('sim-send').textContent = `Send ${amount} USDC to ${c.country}`;
}

async function loadSim() {
  try {
    sim.state = await api('/v1/simulations');
    renderSim();
  } catch (error) {
    $('sim-book').innerHTML = errorBox(error);
  }
}

function simStep(cls, title, body) {
  return `<li class="${cls}"><h3>${title}</h3><p>${body}</p></li>`;
}

function renderSimResult(r, amount) {
  const q = r.quote;
  const code = esc(r.corridor);
  const best = q.best ?? q.routes[0] ?? null;
  const steps = [];
  const dev = best ? `${(Math.abs(best.deviationBps) / 100).toFixed(2)}% ${best.deviationBps >= 0 ? 'above' : 'below'} it` : '';
  steps.push(
    simStep(
      q.verdict === 'ok' ? 'ok' : 'bad',
      `Quote <span class="status ${q.verdict === 'ok' ? 'settles' : 'refused'}">${q.verdict === 'ok' ? 'Clears the floor' : 'Below the floor'}</span>`,
      best
        ? `Reflector's mainnet rate is ${number(q.reference.rate, 2)} ${code} per USD. The best route on the exchange offers <span class="big">${number(best.amountOut, 2)} ${code}</span>, ${dev}.`
        : esc(q.reason ?? 'No route on the exchange.'),
    ),
  );
  if (q.minOut !== null) {
    steps.push(
      simStep(
        'ok',
        'Floor',
        `With ${(q.toleranceBps / 100).toFixed(1)}% tolerance the payment must deliver at least <span class="big">${number(q.minOut, 2)} ${code}</span>. Pappus writes this into the transaction, so the network enforces it, not Pappus.`,
      ),
    );
  }
  const p = r.payment;
  if (p.outcome === 'settled') {
    steps.push(simStep('ok', 'Stellar testnet <span class="status settles">Settled</span>', `${number(p.delivered, 2)} ${code} reached the test anchor. ${receiptLink(p.hash)} or ${txLink(p.hash, 'view it on the explorer')}.`));
  } else if (p.outcome === 'refused') {
    const codes = (p.resultCodes?.operations ?? []).filter((c) => c !== 'op_success').join(', ');
    steps.push(
      simStep(
        'bad',
        'Stellar testnet <span class="status refused">Refused</span>',
        `The network rejected the payment (<code>${esc(codes || 'tx_failed')}</code>). Nothing was exchanged: the sender kept the USDC and paid only the network fee. ${receiptLink(p.hash)} or ${txLink(p.hash, 'view it on the explorer')}.`,
      ),
    );
  } else {
    steps.push(simStep('bad', 'Stellar testnet <span class="status refused">Not sent</span>', esc(p.reason ?? 'There was nothing safe to send.')));
  }
  const po = r.payout;
  if (po) {
    const feeText =
      po.fee !== null
        ? `after a ${number(po.fee, 2)} ${esc(po.currency)} fee modelled on ${esc(po.modelledOn ?? 'the anchor')}'s published terms`
        : `${esc(po.modelledOn ?? 'The anchor')} doesn't publish its fee, so none is deducted`;
    steps.push(
      simStep(
        'ok',
        'Bank payout <span class="status testnet">Simulated</span>',
        `The test anchor pays <span class="big">${number(po.toBank, 2)} ${esc(po.currency)}</span> to a bank account in ${esc(r.country)}, ${feeText}. Reference ${esc(po.reference)}. ${esc(po.note)}`,
      ),
    );
  } else {
    steps.push(simStep('bad', 'Bank payout', 'No payout: the money never left the sender.'));
  }
  $('sim-steps').innerHTML = steps.join('');
  const market = sim.state?.scenarios[simCorridor()?.scenario]?.label ?? '';
  sim.history.unshift({ t: Date.now(), what: `${amount} USDC to ${r.country}`, market, outcome: p.outcome, hash: p.hash });
  $('sim-history').innerHTML = sim.history
    .map(
      (h) => `<li><time>${new Date(h.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time><span><span class="who">${esc(h.market)}</span>${esc(h.what)}</span>${
        h.outcome === 'settled' ? txLink(h.hash, 'Settled') : h.hash ? `<a class="status refused" href="${EXPLORER}/tx/${esc(h.hash)}" target="_blank" rel="noopener">Refused</a>` : '<span class="status refused">Not sent</span>'
      }</li>`,
    )
    .join('');
}

loaders.simulator = async () => {
  $('sim-corridors').addEventListener('click', (event) => {
    const button = event.target.closest('button[data-corridor]');
    if (!button) return;
    sim.corridor = button.dataset.corridor;
    renderSim();
  });
  $('sim-scenarios').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-scenario]');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    const buttons = [...$('sim-scenarios').querySelectorAll('button')];
    buttons.forEach((b) => (b.disabled = true));
    $('sim-market-tx').textContent = 'Replacing the order book on testnet…';
    try {
      const r = await api('/v1/simulations/market', { corridor: sim.corridor, scenario: button.dataset.scenario });
      $('sim-market-tx').innerHTML = `${esc(r.label)} set for ${esc(r.corridor)}. ${txLink(r.hash, 'View the order book change')}`;
      await loadSim();
    } catch (error) {
      $('sim-market-tx').innerHTML = errorBox(error);
      buttons.forEach((b) => (b.disabled = false));
    }
  });
  $('sim-amount').addEventListener('input', updateSendLabel);
  $('sim-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const amount = $('sim-amount').value.trim();
    const steps = $('sim-steps');
    steps.hidden = false;
    steps.innerHTML = ['Quoting against the oracle reference…', 'Setting the floor…', 'Submitting to Stellar testnet…', 'Waiting for the payout…']
      .map((text) => `<li class="pending"><h3>${esc(text)}</h3></li>`)
      .join('');
    busy($('sim-send'), async () => {
      try {
        renderSimResult(await api('/v1/simulations/remittance', { corridor: sim.corridor, amount }), amount);
        loadSim();
      } catch (error) {
        steps.innerHTML = `<li class="bad"><h3>Could not run the remittance</h3>${errorBox(error)}</li>`;
      }
    }).then(updateSendLabel);
  });
  await loadSim();
};

// --- Accounts and agents ---------------------------------------------------------

/** The button that submitted a form; requestSubmit() and some assistive tools leave event.submitter empty. */
const submitter = (event) => event.submitter ?? event.target.querySelector('button[type="submit"], button:not([type])');
// Key storage, sealing and signing live in /assets/owner-key.js (shared with the
// approval page); grant wording lives in /assets/agent-terms.js.

/** A key made in this tab but not sealed yet: it exists only in memory. */
const keyFlow = { seed: null, publicKey: null, downloaded: false };
/** Latest GET /v1/accounts/:a/agents/:key per agent public key, or { missing: true }. */
const agentInfo = new Map();
let sinkAddress = '';
let accountVersion = null;
let revokeAllArmed = false;
/** From v4: the router and pools agents may swap through (null: none), or undefined on older accounts. */
let agentSwaps;

const PERIODS = [
  [1, 'Hour'],
  [24, 'Day'],
  [168, 'Week'],
  [720, '30 days'],
];

const balancesHtml = (b) =>
  `<div class="balances">${['USDC', 'EURC', 'XLM']
    .filter((code) => b[code] !== undefined)
    .map((code) => `<div><strong>${number(b[code], 4)}</strong><span>${code}</span></div>`)
    .join('')}</div>`;

// --- Activity ------------------------------------------------------------------

const FRIENDLY = {
  LIMIT_EXCEEDED: 'Over its limit',
  PER_TX_LIMIT_EXCEEDED: 'Payment too large',
  RECIPIENT_NOT_ALLOWED: 'Recipient not allowed',
  TOKEN_NOT_ALLOWED: 'Token not allowed',
  AGENT_REVOKED: 'Agent revoked',
  UNKNOWN_AGENT: 'Agent removed',
  AGENT_EXPIRED: 'Agent expired',
  NOT_OWN_FUNDS: 'Not this account',
  NOT_ALLOWED: 'Not allowed',
  INSUFFICIENT_BALANCE: 'Not enough money',
  DESTINATION_NO_TRUSTLINE: 'Recipient has no trustline',
  DESTINATION_NOT_FOUND: 'No such recipient',
  INVALID_SIGNATURE: "Signature didn't verify",
  ACCOUNT_OUTDATED: 'Account needs version 2',
  KEY_LOCKED: 'Key locked',
};

function logActivity(entry) {
  const list = JSON.parse(localStorage.getItem(STORE.activity) ?? '[]');
  list.unshift({ t: Date.now(), ...entry });
  localStorage.setItem(STORE.activity, JSON.stringify(list.slice(0, 40)));
  renderActivity();
}

function renderActivity() {
  const list = JSON.parse(localStorage.getItem(STORE.activity) ?? '[]');
  if (!list.length) return;
  $('activity').innerHTML = list
    .map(
      (a) => `<li><time datetime="${new Date(a.t).toISOString()}">${new Date(a.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</time>
        <span><span class="who">${esc(a.who)}</span>${esc(a.what)}${a.detail ? `<span class="detail">${esc(a.detail)}</span>` : ''}</span>
        ${a.hash ? txLink(a.hash, 'Settled') : a.local ? '<span class="status settles">Done</span>' : `<span class="status refused" title="${esc(a.message ?? '')}">${esc(FRIENDLY[a.code] ?? a.code ?? 'Refused')}</span>`}</li>`,
    )
    .join('');
}

// --- Account calls ---------------------------------------------------------------

const call = (action, signer) => accountCall(api, localStorage.getItem(STORE.address), action, signer);

/** Run an account call from a button, log the outcome, re-render. `explain(error)` may return a sentence for a refusal. */
async function runLogged(button, { who, what, task, onSuccess, explain }) {
  return busy(button, async () => {
    try {
      const result = await task();
      await onSuccess?.(result);
      logActivity({ who, what: what(true), hash: result?.hash ?? result?.txHash });
      return result;
    } catch (error) {
      const detail = (await explain?.(error).catch(() => null)) ?? (error.code ? error.message : null);
      logActivity({ who, what: what(false), code: error.code, message: error.message, detail });
      return null;
    } finally {
      renderAccounts();
    }
  });
}

// --- Step 1: the owner key ---------------------------------------------------------

const KEY_STEPS = ['Make your key in this browser', 'Lock it with a passphrase', 'Download your backup'];

function keyStage(record) {
  if (!record && !keyFlow.seed) return 0;
  if (!record?.sealed) return 1;
  if (!record.backedUpAt) return 2;
  return 3;
}

const TECH = `<details class="tech">
  <summary>Technical details</summary>
  <dl>
    <div><dt>Signature</dt><dd>ML-DSA-44 (FIPS 204), a post-quantum lattice signature. Public key 1,312 bytes, signatures 2,420 bytes.</dd></div>
    <div><dt>Checked by</dt><dd>The account contract itself, with Stellar's <code>ml_dsa_44_verify</code> host function (Protocol 30).</dd></div>
    <div><dt>Made from</dt><dd>A 32-byte seed from <code>crypto.getRandomValues</code> in this browser.</dd></div>
    <div><dt>Locked with</dt><dd>AES-256-GCM, under a key derived from your passphrase with PBKDF2-SHA-256 (600,000 rounds, random 16-byte salt).</dd></div>
    <div><dt>Backup file</dt><dd>The locked seed and its public key. It needs your passphrase to restore.</dd></div>
    <div><dt>Fingerprint</dt><dd>First 8 bytes of SHA-256 over the public key.</dd></div>
  </dl>
</details>`;

async function renderKeyStep() {
  const record = ownerRecord();
  const stage = keyStage(record);
  const unlocked = Boolean(currentOwner());
  const publicKey = record?.publicKey ?? keyFlow.publicKey;
  const print = publicKey ? await fingerprint(publicKey) : '';

  $('key-state').innerHTML = [
    '<span class="status next">Not made</span>',
    '<span class="status next">Not locked yet</span>',
    '<span class="status refused">Backup needed</span>',
    unlocked ? '<span class="status settles">Unlocked in this tab</span>' : '<span class="status testnet">Locked</span>',
  ][stage];

  const bodies = [
    `<p>The key is made here, from your browser's random number generator. It never leaves this device: Pappus only sees its public half and your signatures.</p>
     <div class="actions"><button class="btn" type="button" id="key-make">Make my key</button>
     <label class="linklike" for="key-import">Restore from a backup file</label><input id="key-import" type="file" accept="application/json,.json" hidden></div>`,
    `<p>Pick a passphrase to lock the key in this browser. You'll type it each time you approve something with this key.</p>
     ${keyFlow.seed ? '<p class="fine">Nothing is saved yet. If you leave now, the key is simply discarded; nothing uses it.</p>' : '<p class="fine">This key was saved without a passphrase by an earlier version of the dashboard. Lock it now.</p>'}
     <form class="inline-form" id="key-lock" novalidate>
       <div class="field"><label for="key-pass">Passphrase</label><input id="key-pass" type="password" autocomplete="new-password" minlength="8" required><span class="hint">At least 8 characters</span></div>
       <div class="field"><label for="key-pass2">Type it again</label><input id="key-pass2" type="password" autocomplete="new-password" required><span class="hint">&nbsp;</span></div>
       <button class="btn" type="submit">Lock my key</button>
     </form>
     <p class="error" id="key-lock-error" role="alert"></p>`,
    `<p>If this browser's data is cleared, the backup is the only way back into the account. The file is locked with your passphrase: keep both, you need the two together to restore.</p>
     <div class="actions"><button class="btn${keyFlow.downloaded ? ' quiet' : ''}" type="button" id="key-download">${keyFlow.downloaded ? 'Download again' : 'Download backup'}</button></div>
     <label class="check"><input type="checkbox" id="key-ack"> Pappus can't recover this for me</label>
     <div class="actions"><button class="btn" type="button" id="key-done" disabled>I've saved my backup</button><span class="fine" id="key-done-hint">${keyFlow.downloaded ? 'Tick the box to continue.' : 'Download the file first.'}</span></div>`,
  ];

  const steps = KEY_STEPS.map((title, i) => {
    const state = i < stage ? 'done' : i === stage ? 'active' : 'todo';
    const note =
      i === 0 && i < stage && print ? `<p class="fine">Fingerprint <code>${esc(print)}</code></p>` : i === 1 && i < stage ? '<p class="fine">Locked with AES-256-GCM.</p>' : i === 2 && i < stage ? `<p class="fine">Saved ${new Date(record.backedUpAt).toLocaleDateString()}.</p>` : '';
    return `<li class="${state}"${state === 'active' ? ' aria-current="step"' : ''}><span class="dot" aria-hidden="true">${i < stage ? '✓' : i + 1}</span>
      <div class="keystep-body"><h3>${esc(title)}<span class="sr-only">${state === 'done' ? ' (done)' : state === 'active' ? ' (current step)' : ''}</span></h3>${state === 'active' ? bodies[i] : note}</div></li>`;
  }).join('');

  const summary =
    stage === 3
      ? `<div class="key-summary">
          <p>Your key is ready. Fingerprint <code>${esc(print)}</code>.</p>
          <div class="actions">
            ${unlocked ? '<button class="btn quiet small" type="button" id="key-lock-now">Lock</button>' : '<button class="btn small" type="button" id="key-unlock">Unlock</button>'}
            <button class="btn quiet small" type="button" id="key-backup-again">Download backup again</button>
            <button class="btn quiet small" type="button" id="key-forget">Remove from this browser</button>
          </div>
        </div>`
      : '';
  $('key-body').innerHTML = `<ol class="keysteps${stage === 3 ? ' complete' : ''}">${steps}</ol>${summary}${TECH}`;
  bindKeyStep(stage);
}

function bindKeyStep(stage) {
  $('key-make')?.addEventListener('click', async (event) => {
    await busy(event.currentTarget, async () => {
      const key = await makeKey();
      Object.assign(keyFlow, key, { downloaded: false });
    });
    renderAccounts();
  });
  $('key-import')?.addEventListener('change', async (event) => {
    const file = event.target.files[0];
    if (!file) return;
    try {
      const backup = JSON.parse(await file.text());
      const pass = backup.sealed ? '' : (prompt('This older backup has no passphrase. Choose one to lock the key in this browser (at least 8 characters).') ?? '');
      await restoreBackup(backup, pass);
      logActivity({ who: 'This browser', what: 'Restored the owner key from a backup file', local: true });
    } catch (error) {
      alert(`Could not restore: ${error.message}`);
    }
    renderAccounts();
  });
  $('key-lock')?.addEventListener('submit', async (event) => {
    event.preventDefault();
    const pass = $('key-pass').value;
    const error = pass.length < MIN_PASSPHRASE ? `Use at least ${MIN_PASSPHRASE} characters.` : pass !== $('key-pass2').value ? "The two passphrases don't match." : '';
    $('key-lock-error').textContent = error;
    $('key-pass').setAttribute('aria-invalid', String(Boolean(error)));
    if (error) return;
    await busy(submitter(event), async () => {
      const seed = keyFlow.seed ?? currentOwner()?.seed;
      await storeOwner(seed, pass, { backedUpAt: ownerRecord()?.backedUpAt });
      keyFlow.seed = null;
      keyFlow.publicKey = null;
      logActivity({ who: 'This browser', what: 'Made an owner key and locked it with a passphrase', local: true });
    });
    renderAccounts();
  });
  const syncDone = () => {
    const ok = keyFlow.downloaded && $('key-ack')?.checked;
    if ($('key-done')) $('key-done').disabled = !ok;
    if ($('key-done-hint')) $('key-done-hint').textContent = ok ? '' : keyFlow.downloaded ? 'Tick the box to continue.' : 'Download the file first.';
  };
  $('key-download')?.addEventListener('click', () => {
    downloadBackup(localStorage.getItem(STORE.address));
    keyFlow.downloaded = true;
    $('key-download').textContent = 'Download again';
    $('key-download').classList.add('quiet');
    syncDone();
  });
  $('key-ack')?.addEventListener('change', syncDone);
  $('key-done')?.addEventListener('click', () => {
    updateOwnerRecord({ backedUpAt: Date.now() });
    logActivity({ who: 'This browser', what: 'Saved a backup of the owner key', local: true });
    renderAccounts();
  });
  $('key-unlock')?.addEventListener('click', async () => {
    await askUnlock();
    renderAccounts();
  });
  $('key-lock-now')?.addEventListener('click', () => {
    lockOwner();
    renderAccounts();
  });
  $('key-backup-again')?.addEventListener('click', () => downloadBackup(localStorage.getItem(STORE.address)));
  $('key-forget')?.addEventListener('click', () => {
    if (!confirm('Remove the owner key from this browser? Without your backup file and passphrase you lose control of the account and its money.')) return;
    forgetEverything();
    location.reload();
  });
  if (stage === 1) $('key-pass')?.focus({ preventScroll: true });
}

// --- Step 2: the account -------------------------------------------------------------

function renderAccountStep() {
  const record = ownerRecord();
  const address = localStorage.getItem(STORE.address);
  const ready = keyStage(record) === 3;
  const body = $('account-body');
  $('step-account').setAttribute('aria-disabled', String(!record || (!address && !ready)));

  if (!address) {
    $('account-state').innerHTML = ready ? '<span class="status next">Not made</span>' : '';
    body.innerHTML = ready
      ? `<p>Your account is a contract on Stellar testnet that only your key controls. Its address comes from your public key, so the same key always finds the same account.</p>
         <div class="actions"><button class="btn" type="button" id="account-create">Make my account</button></div><div id="account-msg"></div>`
      : '<p class="muted">Finish your key first: lock it and save the backup. Then you can make the account and add money.</p>';
    $('account-create')?.addEventListener('click', (event) => createAccountNow(event.currentTarget));
    return;
  }

  $('account-state').innerHTML = '<span class="status settles">On testnet</span>';
  body.innerHTML = `<p><a class="hash" href="${EXPLORER}/contract/${esc(address)}" target="_blank" rel="noopener">${esc(address)}</a></p>
    <div id="account-version"></div>
    <div id="balances"><p class="muted">Reading balances…</p></div>
    <div class="actions">
      <button class="btn quiet small" type="button" id="faucet"${ready ? '' : ' disabled'}>Add test money</button>
      <button class="btn quiet small" type="button" id="refresh">Refresh</button>
      ${ready ? '' : '<span class="fine">Save your key backup before adding money.</span>'}
    </div>
    <form class="inline-form" id="owner-send" novalidate>
      <h3>Send from the account <span class="fine">signed with your owner key</span></h3>
      <div class="field"><label for="os-amount">Amount</label><input id="os-amount" inputmode="decimal" value="1"></div>
      <div class="field"><label for="os-token">Token</label><select id="os-token"><option>USDC</option><option>EURC</option><option>XLM</option></select></div>
      <div class="field wide"><label for="os-to">To</label><input id="os-to" value="${esc(sinkAddress)}" spellcheck="false" autocomplete="off" placeholder="G… or C…"></div>
      <button class="btn" type="submit">Sign and send</button>
    </form>`;
  api(`/v1/accounts/${address}?network=testnet`)
    .then((a) => {
      accountVersion = a.version ?? 1;
      agentSwaps = a.agentSwaps;
      $('balances').innerHTML = balancesHtml(a.balances);
      if (accountVersion >= 4) renderAgentsStep();
      if (accountVersion < 2) {
        $('account-version').innerHTML = `<div class="notice"><p><strong>This account runs the first version of the contract.</strong> It has no spending periods, payment caps, recipient lists or kill switch. Send its money out with the form below, then make a new account with the same key.</p>
          <div class="actions"><button class="btn small" type="button" id="account-upgrade">Make a version 2 account</button></div></div>`;
        $('account-upgrade').addEventListener('click', (event) => createAccountNow(event.currentTarget, address));
        renderAgentsStep();
      }
    })
    .catch((error) => ($('balances').innerHTML = errorBox(error)));
  $('refresh').addEventListener('click', renderAccounts);
  $('faucet').addEventListener('click', (event) =>
    runLogged(event.currentTarget, {
      who: 'Pappus faucet',
      what: (ok) => (ok ? 'Sent test USDC, XLM and pesos to the account' : 'Could not add test money'),
      task: () => api('/v1/faucet', { network: 'testnet', account: address }),
      onSuccess: () => setTimeout(renderAccounts, 1500),
    }),
  );
  $('owner-send').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!(await requireOwner())) return;
    const token = $('os-token').value;
    const amount = $('os-amount').value.trim();
    const to = $('os-to').value.trim();
    runLogged(submitter(event), {
      who: 'You, owner key',
      what: (ok) => `${ok ? 'Sent' : "Didn't send"} ${amount} ${token} to ${shortKey(to, 4)}`,
      task: () => call({ type: 'transfer', token, to, amount }, { type: 'owner' }),
      explain: async (error) => explainRefusal({ code: error.code, label: 'You', token, amount, to }),
    });
  });
}

async function createAccountNow(button, previous) {
  await busy(button, async () => {
    try {
      const r = await api('/v1/accounts', { network: 'testnet', ownerPublicKey: ownerRecord().publicKey });
      localStorage.setItem(STORE.address, r.address);
      if (previous) localStorage.setItem('pappus.v1.previousAddress', previous);
      if (r.created) logActivity({ who: 'Pappus relayer', what: 'Made the account contract (Pappus paid the fee)', hash: r.txHash });
      renderAccounts();
    } catch (error) {
      ($('account-msg') ?? $('account-version')).insertAdjacentHTML('beforeend', errorBox(error));
    }
  });
}

// --- Step 3: agents ----------------------------------------------------------------------

const termsOf = (info, local) =>
  info && !info.missing
    ? {
        limits: info.limits.map((l) => ({ token: l.token, perPeriod: l.perPeriod, perTx: l.perTx })),
        periodHours: info.periodHours,
        recipients: info.recipients,
        expiresAt: info.expiresAt,
      }
    : local.terms ?? null;

function agentStatus(a, info) {
  if (info?.missing) return a.pending ? ['next', 'Waiting for approval'] : ['refused', 'Removed'];
  if (info?.status === 'active') return ['settles', 'Active'];
  if (info?.status === 'revoked') return ['refused', 'Revoked'];
  if (info?.status === 'expired') return ['testnet', 'Expired'];
  if (a.revoked) return ['refused', 'Revoked'];
  return ['testnet', 'Checking…'];
}

function agentCard(a) {
  const info = agentInfo.get(a.publicKey);
  const [cls, label] = agentStatus(a, info);
  const live = info?.status === 'active';
  const terms = termsOf(info, a);
  const words = terms ? describe(terms) : null;
  const period = periodWords(info?.periodHours ?? terms?.periodHours ?? 24);
  const id = `agent-${a.publicKey.slice(0, 16)}`;
  const meters =
    info && !info.missing
      ? info.limits
          .map((l) => {
            const used = Math.min(1, Number(l.spent) / Number(l.perPeriod));
            return `<div class="spend">
              <p><strong>${esc(fmtAmount(l.spent))}</strong> of ${esc(fmtAmount(l.perPeriod))} ${esc(l.token)} spent ${esc(period.now)}${live ? `<span class="fine"> · resets ${esc(when(info.window.end))}</span>` : ''}</p>
              <div class="meter${used >= 1 ? ' full' : ''}" role="img" aria-label="${Math.round(used * 100)}% of the ${esc(period.noun)} limit used"><span style="width:${(used * 100).toFixed(1)}%"></span></div>
            </div>`;
          })
          .join('')
      : '';
  const recipients = terms?.recipients?.length
    ? `<details class="recipients"><summary>${terms.recipients.length === 1 ? 'The recipient' : `The ${terms.recipients.length} recipients`}</summary><ul>${terms.recipients
        .map((r) => `<li class="hash">${esc(r)}</li>`)
        .join('')}</ul></details>`
    : '';
  const tryIt =
    hasAgentSecret(a) && live
      ? `<details class="try">
          <summary>Try it as this agent</summary>
          <form class="inline-form agent-pay" data-key="${esc(a.publicKey)}" novalidate>
            <div class="field"><label for="${id}-amount">Amount</label><input id="${id}-amount" inputmode="decimal" value="4"></div>
            <div class="field"><label for="${id}-token">Token</label><select id="${id}-token">${['USDC', 'EURC', 'XLM'].map((t) => `<option${t === (terms?.limits?.[0]?.token ?? 'USDC') ? ' selected' : ''}>${t}</option>`).join('')}</select></div>
            <div class="field wide"><label for="${id}-to">To</label><input id="${id}-to" value="${esc(terms?.recipients?.[0] ?? sinkAddress)}" spellcheck="false" autocomplete="off"></div>
            <button class="btn" type="submit">Pay, signed by the agent</button>
          </form>
          <div class="actions">
            <button class="btn quiet small" type="button" data-action="copy-secret" data-key="${esc(a.publicKey)}">Copy agent secret for your server</button>
            <button class="btn quiet small" type="button" data-action="self-remove" data-key="${esc(a.publicKey)}">Let the agent remove itself</button>
          </div>
          <p class="fine">The agent’s secret key is sealed in this browser with your owner key, so these ask you to unlock it first.</p>
        </details>`
      : '';
  const actions = live || info?.status === 'expired'
    ? `<button class="btn quiet small" type="button" data-action="revoke" data-key="${esc(a.publicKey)}">Revoke</button>`
    : info?.missing && a.pending && a.approveUrl
      ? `<a class="btn quiet small" href="/approve?grant=${encodeURIComponent(a.grantId)}">Open the approval</a><button class="btn quiet small" type="button" data-action="forget" data-key="${esc(a.publicKey)}">Remove from this list</button>`
      : info && (info.missing || info.status === 'revoked')
        ? `<button class="btn quiet small" type="button" data-action="forget" data-key="${esc(a.publicKey)}">Remove from this list</button>`
        : '';
  return `<article class="agent-card${live ? '' : ' inactive'}" id="${id}">
    <header class="agent-head">
      <div><h3>${esc(a.label)}</h3><p class="fine">Agent key <code>${esc(shortKey(a.publicKey, 6))}</code>${a.source === 'approval' ? ' · added from an approval link' : ''}</p></div>
      <span class="status ${cls}">${esc(label)}</span>
    </header>
    ${
      words
        ? `<dl class="cancant"><div><dt>Can</dt><dd>${esc(words.can)}</dd></div><div><dt>Can't</dt><dd>${esc(words.cant)}</dd></div></dl>`
        : ''
    }
    ${recipients}
    ${meters}
    ${info?.status === 'revoked' ? '<p class="fine">Switched off by "Revoke all agents". Add it again to give it a fresh allowance.</p>' : ''}
    ${actions ? `<div class="actions">${actions}</div>` : ''}
    ${tryIt}
  </article>`;
}

function renderAgentCards() {
  const list = $('agent-list');
  if (!list) return;
  const agents = loadAgents();
  list.innerHTML = agents.length
    ? agents.map(agentCard).join('')
    : '<p class="empty-agents">No agents yet. Add one below, or create an approval link for an app that brings its own key.</p>';
}

async function refreshAgent(publicKey) {
  const address = localStorage.getItem(STORE.address);
  try {
    agentInfo.set(publicKey, await api(`/v1/accounts/${address}/agents/${publicKey}?network=testnet`));
  } catch (error) {
    if (error.status === 404) agentInfo.set(publicKey, { missing: true });
    else throw error;
  }
  const a = loadAgents().find((x) => x.publicKey === publicKey);
  const info = agentInfo.get(publicKey);
  // The chain is the source of truth; keep the local list in step for the overview.
  if (a) {
    const revoked = info.missing ? !a.pending : info.status === 'revoked';
    if (revoked !== Boolean(a.revoked) || (a.pending && !info.missing)) upsertAgent({ publicKey, revoked, pending: a.pending && info.missing });
  }
  renderAgentCards();
  return info;
}

const agentByKey = (publicKey) => loadAgents().find((a) => a.publicKey === publicKey);

function periodSelect(id, selected = 24) {
  return `<select id="${id}">${PERIODS.map(([h, label]) => `<option value="${h}"${h === selected ? ' selected' : ''}>${label}</option>`).join('')}</select>`;
}

const recipientsFrom = (text) =>
  text
    .split(/[\s,]+/)
    .map((r) => r.trim())
    .filter(Boolean);

/** Read the shared limit fields (prefix ag- or gr-) into API terms. */
function termsFromForm(prefix) {
  const token = $(`${prefix}-token`).value;
  const perPeriod = $(`${prefix}-limit`).value.trim();
  const perTx = $(`${prefix}-pertx`).value.trim();
  return {
    limits: { [token]: perTx ? { perPeriod, perTx } : { perPeriod } },
    periodHours: Number($(`${prefix}-period`).value),
    expiresInDays: Number($(`${prefix}-days`).value),
    recipients: recipientsFrom($(`${prefix}-recipients`).value),
  };
}

function termsPreview(prefix) {
  const t = termsFromForm(prefix);
  const [token, l] = Object.entries(t.limits)[0];
  const words = describe({
    limits: [{ token, perPeriod: l.perPeriod || '0', perTx: l.perTx ?? null }],
    periodHours: t.periodHours,
    recipients: t.recipients,
    expiresInDays: t.expiresInDays,
  });
  $(`${prefix}-preview`).innerHTML = `<dl class="cancant"><div><dt>Can</dt><dd>${esc(words.can)}</dd></div><div><dt>Can't</dt><dd>${esc(words.cant)}</dd></div></dl>`;
}

const limitFields = (prefix, defaults) => `
  <div class="field"><label for="${prefix}-limit">Limit</label><input id="${prefix}-limit" inputmode="decimal" value="${esc(defaults.limit)}"></div>
  <div class="field"><label for="${prefix}-token">Token</label><select id="${prefix}-token"><option>USDC</option><option>EURC</option><option>XLM</option></select></div>
  <div class="field"><label for="${prefix}-period">Per</label>${periodSelect(`${prefix}-period`)}</div>
  <div class="field"><label for="${prefix}-pertx">At most per payment</label><input id="${prefix}-pertx" inputmode="decimal" value="${esc(defaults.perTx)}" placeholder="No cap"></div>
  <div class="field"><label for="${prefix}-days">Valid for, days</label><input id="${prefix}-days" inputmode="numeric" value="7"></div>
  <div class="field wide"><label for="${prefix}-recipients">Only pay these addresses</label><textarea id="${prefix}-recipients" rows="2" spellcheck="false" placeholder="Anyone. Or list up to 8 G… or C… addresses, one per line"></textarea></div>
  <div class="preview" id="${prefix}-preview" aria-live="polite"></div>`;

/** From v4: whether agents may convert, and the switch for it. Older accounts can't. */
function swapZone() {
  if (agentSwaps === undefined) return '';
  const on = agentSwaps !== null;
  return `<section class="swap-zone" aria-labelledby="swap-zone-title">
      <div>
        <h3 id="swap-zone-title">${on ? 'Agents can convert' : 'Let agents convert'}</h3>
        <p class="fine">${
          on
            ? `Agents may swap this account's coins through the FX Router and its ${agentSwaps.pools.length} pools. What they sell counts against their limits, and what they buy comes here or goes to their listed payees.`
            : 'Agents can only send the coins the account holds. Allow them to swap through the FX Router too, so one can pay a supplier in pesos or reais out of dollars, still within its limits and to its listed payees.'
        }</p>
      </div>
      <div class="danger-actions"><button class="btn ${on ? 'quiet' : ''} small" type="button" id="agent-swaps">${on ? 'Stop agents converting' : 'Let agents convert'}</button></div>
    </section>`;
}

function renderAgentsStep() {
  const address = localStorage.getItem(STORE.address);
  const body = $('agents-body');
  $('step-agents').setAttribute('aria-disabled', String(!address));
  if (!address) {
    $('agents-state').textContent = '';
    body.innerHTML = '<p class="muted">Make the account first.</p>';
    return;
  }
  if (accountVersion !== null && accountVersion < 2) {
    $('agents-state').innerHTML = '<span class="status next">Needs version 2</span>';
    body.innerHTML = '<p class="muted">Agent rules need a version 2 account. Make one above with the same key.</p>';
    return;
  }
  const agents = loadAgents();
  const active = agents.filter((a) => agentInfo.get(a.publicKey)?.status === 'active').length;
  $('agents-state').innerHTML = active ? `<span class="status settles">${active} active</span>` : agents.length ? '' : '<span class="status next">None yet</span>';

  body.innerHTML = `
    <p>Give an AI agent or a server its own key and an allowance. The account checks every payment the agent signs, so even a leaked or misbehaving agent can't spend more than you allowed, pay anyone you didn't list, or touch anything else.</p>
    <div class="agent-list" id="agent-list"></div>

    <details class="adder" id="agent-adder"${agents.length ? '' : ' open'}>
      <summary>Add an agent</summary>
      <p class="fine">Makes a new agent key in this browser and adds it to the account, signed with your owner key. Copy its secret to your server afterwards.</p>
      <form class="inline-form terms-form" id="agent-form" novalidate>
        <div class="field wide"><label for="ag-label">Name</label><input id="ag-label" value="shopping-bot" maxlength="40"></div>
        ${limitFields('ag', { limit: '10', perTx: '5' })}
        <button class="btn" type="submit">Sign and add</button>
      </form>
    </details>

    <details class="adder" id="grant-adder">
      <summary>Create an approval link</summary>
      <p class="fine">For an app that runs its own agent. Ask the app for its agent public key, set what it may spend, and send it the link. Whoever opens the link still has to approve it with this account's owner key. Apps can make these links themselves with <code>POST /v1/grants</code>.</p>
      <form class="inline-form terms-form" id="grant-form" novalidate>
        <div class="field"><label for="gr-label">Who is asking</label><input id="gr-label" value="Acme shopping agent" maxlength="40"></div>
        <div class="field wide"><label for="gr-key">Agent public key</label><input id="gr-key" spellcheck="false" autocomplete="off" placeholder="G… or 64 hex characters"><button class="linklike" type="button" id="gr-make-key">Make a test key here</button></div>
        ${limitFields('gr', { limit: '50', perTx: '10' })}
        <div class="field wide"><label for="gr-return">Send the owner back to (optional)</label><input id="gr-return" spellcheck="false" autocomplete="off" placeholder="https://"></div>
        <button class="btn" type="submit">Create link</button>
      </form>
      <div id="grant-result" aria-live="polite"></div>
    </details>

    ${swapZone()}

    <section class="danger-zone" aria-labelledby="danger-title">
      <div>
        <h3 id="danger-title">Revoke all agents</h3>
        <p class="fine">Every agent key on this account stops working at once, including ones added from other browsers or approval links. Your money stays in the account. Agents you add afterwards work as usual.</p>
      </div>
      <div class="danger-actions" id="revoke-all-box">${
        revokeAllArmed
          ? `<p><strong>Revoke every agent now?</strong> You can't undo this; you'd add them again.</p>
             <div class="actions"><button class="btn danger small" type="button" id="revoke-all-yes">Yes, revoke all</button><button class="btn quiet small" type="button" id="revoke-all-no">Cancel</button></div>`
          : '<button class="btn danger-quiet small" type="button" id="revoke-all">Revoke all agents</button>'
      }</div>
    </section>`;

  renderAgentCards();
  for (const prefix of ['ag', 'gr']) {
    const form = $(prefix === 'ag' ? 'agent-form' : 'grant-form');
    form.addEventListener('input', () => termsPreview(prefix));
    form.addEventListener('change', () => termsPreview(prefix));
    termsPreview(prefix);
  }
  bindAgentsStep(address);
  for (const a of agents) {
    if (!agentInfo.has(a.publicKey) || agentInfo.get(a.publicKey)?.status === 'active') {
      refreshAgent(a.publicKey).catch(() => {});
    }
  }
}

function bindAgentsStep(address) {
  $('agent-form').addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!(await requireOwner())) return;
    const edc = await ed();
    const secret = edc.utils.randomSecretKey();
    const publicKey = hex(edc.getPublicKey(secret));
    const label = $('ag-label').value.trim() || 'agent';
    const terms = termsFromForm('ag');
    const [token, l] = Object.entries(terms.limits)[0];
    await runLogged(submitter(event), {
      who: 'You, owner key',
      what: (ok) => `${ok ? 'Gave' : "Couldn't give"} ${label} up to ${l.perPeriod} ${token} ${periodWords(terms.periodHours).per}`,
      task: () => call({ type: 'add_agent', agent: publicKey, ...terms }, { type: 'owner' }),
      onSuccess: () => storeAgent({ label, publicKey, source: 'dashboard', addedAt: Date.now() }, hex(secret)),
    });
  });

  $('gr-make-key').addEventListener('click', async () => {
    const edc = await ed();
    const secret = edc.utils.randomSecretKey();
    $('gr-key').value = hex(edc.getPublicKey(secret));
    $('gr-key').dataset.secret = hex(secret);
  });

  $('grant-form').addEventListener('submit', (event) => {
    event.preventDefault();
    busy(submitter(event), async () => {
      const result = $('grant-result');
      try {
        const body = { network: 'testnet', account: address, agentKey: $('gr-key').value.trim(), label: $('gr-label').value.trim(), ...termsFromForm('gr') };
        const returnUrl = $('gr-return').value.trim();
        if (returnUrl) body.returnUrl = returnUrl;
        const g = await api('/v1/grants', body);
        const secret = $('gr-key').dataset.secret;
        const agent = { label: g.terms.label, publicKey: g.terms.agent, pending: true, grantId: g.id, approveUrl: g.approveUrl, source: 'approval', addedAt: Date.now() };
        let kept = '';
        if (secret && $('gr-key').value.trim() === g.terms.agent) {
          // The secret is kept only sealed with the owner key; without it, it is shown once to copy.
          if (await requireOwner()) await storeAgent(agent, secret);
          else {
            upsertAgent(agent);
            kept = `<p class="fine">Your owner key stayed locked, so this browser didn't keep the agent's secret key. Copy it now; it isn't shown again.</p><div class="copy-row">${copyButton(secret, 'Copy agent secret')}</div>`;
          }
          delete $('gr-key').dataset.secret;
          renderAgentCards();
        }
        const local = `/approve?grant=${encodeURIComponent(g.id)}`;
        result.innerHTML = `<div class="ok-box link-box">
          <p><strong>Send this link to ${esc(g.terms.label)}.</strong> It works until ${esc(new Date(g.requestExpiresAt).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' }))}. Nothing changes until it's approved with your owner key.</p>
          <pre class="code xdr">${esc(g.approveUrl)}</pre>
          <div class="copy-row">${copyButton(g.approveUrl, 'Copy link')}<a class="btn quiet small" href="${esc(local)}">Open it here</a></div>
          <p class="fine">The app can check on it with <code>GET /v1/grants/${esc(shortKey(g.id, 6))}</code>.</p>
          ${kept}
        </div>`;
      } catch (error) {
        result.innerHTML = errorBox(error);
      }
    });
  });

  $('agent-swaps')?.addEventListener('click', async (event) => {
    const button = event.currentTarget;
    if (!(await requireOwner())) return;
    const allow = !agentSwaps;
    try {
      // The page names the router and pools, from the deployment, and checks the call names them.
      const markets = allow ? await api('/v1/swaps/markets?network=testnet') : null;
      const router = allow ? markets.router.contract : agentSwaps.router;
      const pools = allow ? markets.pools.map((p) => p.contract) : [];
      await runLogged(button, {
        who: 'You, owner key',
        what: (ok) => (ok ? (allow ? 'Let agents convert through the FX Router' : 'Stopped agents converting') : allow ? "Couldn't let agents convert" : "Couldn't stop agents converting"),
        task: () => call(allow ? { type: 'set_swaps', router, pools } : { type: 'set_swaps', router, disable: true }, { type: 'owner' }),
        onSuccess: () => {
          agentSwaps = allow ? { router, pools } : null;
          renderAgentsStep();
        },
      });
    } catch (error) {
      button.insertAdjacentHTML('afterend', errorBox(error));
    }
  });

  $('revoke-all')?.addEventListener('click', () => {
    revokeAllArmed = true;
    renderAgentsStep();
    $('revoke-all-yes')?.focus();
  });
  $('revoke-all-no')?.addEventListener('click', () => {
    revokeAllArmed = false;
    renderAgentsStep();
  });
  $('revoke-all-yes')?.addEventListener('click', async (event) => {
    const button = event.currentTarget; // gone after the await
    if (!(await requireOwner())) return;
    revokeAllArmed = false;
    await runLogged(button, {
      who: 'You, owner key',
      what: (ok) => (ok ? 'Revoked every agent on the account' : "Couldn't revoke the agents"),
      task: () => call({ type: 'revoke_all' }, { type: 'owner' }),
      onSuccess: () => {
        markAgents((a) => !a.pending, { revoked: true });
        agentInfo.clear();
      },
    });
  });

  $('agent-list').addEventListener('click', async (event) => {
    const button = event.target.closest('button[data-action]');
    if (!button) return;
    const agent = agentByKey(button.dataset.key);
    if (!agent) return;
    if (button.dataset.action === 'forget') {
      saveAgents(loadAgents().filter((a) => a.publicKey !== agent.publicKey));
      agentInfo.delete(agent.publicKey);
      renderAgentsStep();
    } else if (button.dataset.action === 'revoke') {
      if (!(await requireOwner())) return;
      await runLogged(button, {
        who: 'You, owner key',
        what: (ok) => `${ok ? 'Revoked' : "Couldn't revoke"} ${agent.label}`,
        task: () => call({ type: 'remove_agent', agent: agent.publicKey }, { type: 'owner' }),
        onSuccess: () => {
          upsertAgent({ publicKey: agent.publicKey, revoked: true });
          agentInfo.set(agent.publicKey, { missing: true });
        },
      });
    } else if (button.dataset.action === 'copy-secret') {
      if (agent.sealedSecret && !(await requireOwner())) return;
      try {
        await navigator.clipboard.writeText(await agentSecret(agent));
        button.textContent = 'Copied';
        setTimeout(() => (button.textContent = 'Copy agent secret for your server'), 1500);
      } catch (error) {
        button.insertAdjacentHTML('afterend', errorBox(error));
      }
    } else if (button.dataset.action === 'self-remove') {
      if (agent.sealedSecret && !(await requireOwner())) return;
      await runLogged(button, {
        who: `${agent.label}, agent key`,
        what: (ok) => (ok ? `${agent.label} removed itself from the account` : `${agent.label} couldn't remove itself`),
        task: () => call({ type: 'remove_agent', agent: agent.publicKey }, { type: 'agent', agent }),
        onSuccess: () => {
          upsertAgent({ publicKey: agent.publicKey, revoked: true });
          agentInfo.set(agent.publicKey, { missing: true });
        },
      });
    }
  });

  $('agent-list').addEventListener('submit', async (event) => {
    const form = event.target.closest('form.agent-pay');
    if (!form) return;
    event.preventDefault();
    const agent = agentByKey(form.dataset.key);
    const button = submitter(event);
    if (agent.sealedSecret && !(await requireOwner())) return;
    const id = `agent-${agent.publicKey.slice(0, 16)}`;
    const amount = $(`${id}-amount`).value.trim();
    const token = $(`${id}-token`).value;
    const to = $(`${id}-to`).value.trim();
    runLogged(button, {
      who: `${agent.label}, agent key`,
      what: (ok) => `${ok ? 'Sent' : "Didn't send"} ${amount} ${token} to ${shortKey(to, 4)}`,
      task: () => call({ type: 'transfer', token, to, amount }, { type: 'agent', agent }),
      onSuccess: () => refreshAgent(agent.publicKey).catch(() => {}),
      explain: async (error) => {
        const info = await refreshAgent(agent.publicKey).catch(() => agentInfo.get(agent.publicKey));
        return explainRefusal({ code: error.code, label: agent.label, token, amount, to, agent: info?.missing ? null : info });
      },
    });
  });
}

async function renderAccounts() {
  await renderKeyStep();
  renderAccountStep();
  renderAgentsStep();
}

loaders.accounts = async () => {
  try {
    sinkAddress = (await api('/v1/proof')).deployment?.deployer ?? '';
  } catch {
    sinkAddress = '';
  }
  try {
    await loadOwner();
  } catch (error) {
    $('key-body').innerHTML = errorBox({ code: 'KEY_LIBRARY', message: `Could not load the signing library: ${error.message}` });
    return;
  }
  renderActivity();
  renderAccounts();
};

