// The receipt for one payment, read live from GET /v1/transactions/:hash.

import { money } from '/assets/money.js';

const $ = (id) => document.getElementById(id);
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
// Amounts arrive as decimal strings and are formatted as strings, cut and never rounded up.
const amount = (value) => esc(money(value));
const shortKey = (key) => `${key.slice(0, 4)}…${key.slice(-4)}`;

const REFUSALS = {
  under_destmin: (p) =>
    `The market couldn't pay the floor of ${amount(p.floor.amount)} ${esc(p.floor.asset)} for ${amount(p.sent.amount)} ${esc(p.sent.asset)}, so Stellar refused the payment. The sender kept their ${esc(p.sent.asset)}.`,
  underfunded: (p) => `The sender didn't have ${amount(p.sent.amount)} ${esc(p.sent.asset)} when the payment reached a ledger. Nothing moved.`,
  no_trust: (p) => `The recipient can't hold ${esc(p.floor.asset)} yet: it needs a trustline. Nothing moved.`,
  too_few_offers: () => 'The exchange had no route between these coins when the payment reached a ledger. Nothing moved.',
};

function scale(p) {
  // Where the delivered amount sits against the floor: the bar runs from 1% under
  // the floor to the larger of the delivered amount or 1% above it. Numbers here
  // only place the marks; every label is the decimal string itself.
  const floor = Number(p.floor.amount);
  const got = Number(p.delivered);
  const low = floor * 0.99;
  const high = Math.max(got, floor * 1.01) * 1.002;
  const at = (v) => `${(((v - low) / (high - low)) * 100).toFixed(2)}%`;
  const margin = ((got - floor) / floor) * 100;
  return `
    <figure class="floor-scale" aria-label="Delivered ${amount(p.delivered)} against a floor of ${amount(p.floor.amount)}">
      <div class="track">
        <span class="safe" style="left:${at(floor)}"></span>
        <span class="tick floor" style="left:${at(floor)}"><b>Floor</b>${amount(p.floor.amount)}</span>
        <span class="tick got" style="left:${at(got)}"><b>Arrived</b>${amount(p.delivered)}</span>
      </div>
      <figcaption>${margin >= 0.005 ? `${margin.toFixed(2)}% above the floor` : 'At the floor'}</figcaption>
    </figure>`;
}

function render(tx) {
  const p = tx.payment;
  const when = new Date(tx.createdAt).toUTCString().replace(' GMT', ' UTC');
  const network = `<span class="status testnet">${tx.network === 'mainnet' ? 'Mainnet' : 'Testnet'}</span>`;
  const links = `
    <p class="receipt-actions">
      <a class="btn quiet small" href="${esc(tx.explorer)}" target="_blank" rel="noopener">View on Stellar Expert</a>
      <button class="btn quiet small" type="button" id="copy-link">Copy link</button>
    </p>`;

  if (!p) {
    return `
      <header class="receipt-head"><span class="status ${tx.successful ? 'settles' : 'refused'}">${tx.successful ? 'Succeeded' : 'Failed'}</span>${network}</header>
      <h1 class="receipt-amount">Not a guarded payment</h1>
      <p class="receipt-sub">This transaction has no path payment for Pappus to describe. Its full record is on the explorer.</p>
      <dl class="receipt-facts"><div><dt>Ledger</dt><dd>${esc(tx.ledger)}, ${esc(when)}</dd></div></dl>
      ${links}`;
  }

  const facts = `
    <dl class="receipt-facts">
      <div><dt>From</dt><dd class="key" title="${esc(p.from)}">${esc(shortKey(p.from))}</dd></div>
      <div><dt>To</dt><dd class="key" title="${esc(p.to)}">${esc(shortKey(p.to))}</dd></div>
      <div><dt>Sent</dt><dd>${esc(p.sent.amount)} ${esc(p.sent.asset)}</dd></div>
      <div><dt>Floor</dt><dd>${esc(p.floor.amount)} ${esc(p.floor.asset)}<span class="sub">The least Stellar would let it deliver</span></dd></div>
      ${p.fee ? `<div><dt>Integrator fee</dt><dd>${esc(p.fee.amount)} ${esc(p.fee.asset)}<span class="sub">to ${esc(shortKey(p.fee.to))}, in the same transaction</span></dd></div>` : ''}
      <div><dt>Ledger</dt><dd>${esc(tx.ledger)}<span class="sub">${esc(when)}</span></dd></div>
    </dl>`;

  if (p.outcome === 'settled') {
    return `
      <header class="receipt-head"><span class="status settles">Settled</span>${network}</header>
      <h1 class="receipt-amount">${amount(p.delivered)} <span>${esc(p.floor.asset)}</span></h1>
      <p class="receipt-sub">arrived for ${amount(p.sent.amount)} ${esc(p.sent.asset)}</p>
      ${scale(p)}
      ${facts}
      ${links}`;
  }

  const why = (REFUSALS[p.resultCode] ?? (() => `Stellar refused the payment (${esc(p.resultCode ?? 'failed')}). Nothing moved.`))(p);
  return `
    <header class="receipt-head"><span class="status refused">Refused</span>${network}</header>
    <h1 class="receipt-amount">Nothing moved</h1>
    <p class="receipt-sub">${why}</p>
    ${facts}
    ${links}`;
}

async function load() {
  const target = $('receipt');
  const hash = location.pathname.split('/').pop();
  const network = new URLSearchParams(location.search).get('network') === 'mainnet' ? 'mainnet' : 'testnet';
  try {
    const res = await fetch(`/v1/transactions/${encodeURIComponent(hash)}?network=${network}`);
    const body = await res.json();
    if (!res.ok) {
      const other = network === 'mainnet' ? 'testnet' : 'mainnet';
      target.innerHTML = `
        <h1 class="receipt-amount">No such payment</h1>
        <p class="receipt-sub">${esc(body.error?.message ?? 'The transaction could not be read.')}</p>
        ${body.error?.code === 'NOT_FOUND' ? `<p class="receipt-actions"><a class="btn quiet small" href="?network=${other}">Look on ${other}</a></p>` : ''}`;
      return;
    }
    target.innerHTML = render(body);
    document.title = body.payment
      ? `${body.payment.outcome === 'settled' ? 'Settled' : 'Refused'}: ${body.payment.sent.amount} ${body.payment.sent.asset} · Pappus`
      : document.title;
    $('copy-link')?.addEventListener('click', async (event) => {
      const button = event.currentTarget;
      try {
        await navigator.clipboard.writeText(location.href);
        button.textContent = 'Copied';
      } catch {
        button.textContent = 'Copy the address bar';
      }
    });
  } catch (error) {
    target.innerHTML = `<h1 class="receipt-amount">Couldn't reach Stellar</h1><p class="receipt-sub">${esc(error.message)}. Reload to try again.</p>`;
  }
}

load();
