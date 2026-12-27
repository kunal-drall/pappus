// Approval page: an app asked, through a grant link (POST /v1/grants), for an
// allowance for its agent key. The owner reads the terms in plain language, may
// tighten them (never loosen), and signs add_agent with the owner key kept in
// this browser. Only the signature leaves the device.

import { accountAddress, accountCall, loadOwner, ownerRecord, requireOwner, upsertAgent } from '/assets/owner-key.js';
import { amount, days, describe, periodWords, shortKey, stamp } from '/assets/agent-terms.js';

const $ = (id) => document.getElementById(id);
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const esc = (value) =>
  String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

class ApiError extends Error {
  constructor(status, body) {
    super(body?.error?.message ?? `HTTP ${status}`);
    this.status = status;
    this.code = body?.error?.code ?? 'HTTP_ERROR';
  }
}

async function api(path, body) {
  const res = await fetch(path, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

const errorBox = (error) => `<div class="error-box" role="alert"><code>${esc(error.code ?? 'ERROR')}</code> ${esc(error.message)}</div>`;

/** Decimal string -> integer units (7 decimals), or null if it isn't a positive amount. */
function units(text) {
  const t = String(text ?? '').trim();
  if (!/^\d+(\.\d{1,7})?$/.test(t)) return null;
  const [w, f = ''] = t.split('.');
  const v = BigInt(w) * 10_000_000n + BigInt(f.padEnd(7, '0'));
  return v > 0n ? v : null;
}

const grantId = new URLSearchParams(location.search).get('grant');
let grant = null;
/** What the owner will sign; starts as exactly what was asked. */
let choice = null;

const host = (url) => {
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
};

function startingChoice(terms) {
  return {
    tokens: Object.fromEntries(
      Object.entries(terms.limits).map(([token, l]) => [token, { on: true, perPeriod: amount(l.perPeriod).replaceAll(',', ''), perTx: l.perTx ? amount(l.perTx).replaceAll(',', '') : '' }]),
    ),
    days: String(terms.expiresInDays),
    recipients: new Set(terms.recipients),
  };
}

/** Check the owner's choice against the request. Returns { errors: {field: message}, terms } */
function check() {
  const t = grant.terms;
  const errors = {};
  const limits = [];
  for (const [token, asked] of Object.entries(t.limits)) {
    const c = choice.tokens[token];
    if (!c.on) continue;
    const max = units(asked.perPeriod);
    const v = units(c.perPeriod);
    if (v === null) errors[`${token}-limit`] = 'Enter an amount above zero.';
    else if (v > max) errors[`${token}-limit`] = `${grant.label} asked for ${amount(asked.perPeriod)}. You can lower it, not raise it.`;
    let cap = null;
    if (c.perTx.trim()) {
      cap = units(c.perTx);
      if (cap === null) errors[`${token}-pertx`] = 'Enter an amount above zero, or leave it empty.';
      else if (asked.perTx && cap > units(asked.perTx)) errors[`${token}-pertx`] = `${grant.label} asked for at most ${amount(asked.perTx)} per payment.`;
      else if (v !== null && cap > v) errors[`${token}-pertx`] = "Can't be more than the limit.";
    } else if (asked.perTx) {
      errors[`${token}-pertx`] = `${grant.label} asked for a cap of ${amount(asked.perTx)}. You can lower it, not remove it.`;
    }
    limits.push({ token, perPeriod: c.perPeriod.trim(), perTx: c.perTx.trim() || null });
  }
  if (!limits.length) errors.tokens = 'Leave at least one token on, or choose "Don\'t approve".';
  const d = Number(choice.days);
  if (!(d > 0)) errors.days = 'Enter a number of days above zero.';
  else if (d > Number(t.expiresInDays)) errors.days = `${grant.label} asked for ${days(t.expiresInDays)}. You can shorten it, not extend it.`;
  const recipients = t.recipients.filter((r) => choice.recipients.has(r));
  if (t.recipients.length && !recipients.length) errors.recipients = 'Keep at least one recipient, or choose "Don\'t approve".';
  const expiresAt = new Date(Date.now() + (d > 0 ? d : 0) * 86_400_000).toISOString();
  return { errors, terms: { limits, periodHours: t.periodHours, recipients, expiresAt, expiresInDays: d } };
}

function gate() {
  const record = ownerRecord();
  const mine = accountAddress();
  if (!record) {
    return `<div class="notice"><p><strong>This browser doesn't hold a Pappus owner key.</strong> Open this link in the browser where you made your account. If you have your backup file, restore it in the dashboard first, then come back to this link.</p>
      <div class="actions"><a class="btn quiet small" href="/dashboard#accounts">Open the dashboard</a></div></div>`;
  }
  if (mine !== grant.terms.account) {
    return `<div class="notice"><p><strong>This request is for a different account.</strong> It asks to spend from <span class="hash">${esc(grant.terms.account)}</span>, but the key in this browser controls ${
      mine ? `<span class="hash">${esc(mine)}</span>` : 'no account yet'
    }.</p></div>`;
  }
  return '';
}

function render() {
  const t = grant.terms;
  const back = t.returnUrl ? `<a class="btn quiet" href="${esc(t.returnUrl)}" rel="noopener">Back to ${esc(host(t.returnUrl))}</a>` : '';
  if (grant.status !== 'pending' && !(grant.status === 'revoked' && Date.now() < Date.parse(grant.requestExpiresAt))) {
    const on = grant.onChain;
    const live = on ? describe({ limits: Object.entries(on.limits).map(([token, l]) => ({ token, ...l })), periodHours: on.periodHours, recipients: on.recipients, expiresAt: on.expiresAt }) : null;
    const [title, text] = {
      approved: ['Already approved', `${grant.label} has its allowance. Nothing more to do here.`],
      changed: ['Approved with other terms', `${grant.label} holds an allowance on this account, but not the one this link asked for.`],
      revoked: ['Approved, then revoked', `You revoked all agents after approving ${grant.label}.`],
      expired: on ? ['This allowance has run out', `${grant.label}'s allowance has expired. Ask it for a new link to continue.`] : ['This request has expired', `Links work for 24 hours. Ask ${grant.label} for a new one.`],
    }[grant.status];
    $('approve-root').innerHTML = `<article class="approve-card">
      <p class="eyebrow">Approval request · Stellar testnet</p>
      <h1>${esc(title)}</h1>
      <p class="lede">${esc(text)}</p>
      ${live ? `<dl class="cancant"><div><dt>Can</dt><dd>${esc(live.can)}</dd></div><div><dt>Can't</dt><dd>${esc(live.cant)}</dd></div></dl>` : ''}
      <div class="actions">${back}<a class="btn quiet" href="/dashboard#accounts">Open your account</a></div>
    </article>`;
    return;
  }

  const per = periodWords(t.periodHours).per;
  const tokenRows = Object.entries(t.limits)
    .map(
      ([token, asked]) => `<fieldset class="token-row" data-token="${esc(token)}">
        <legend class="sr-only">${esc(token)}</legend>
        <label class="check"><input type="checkbox" data-field="on" ${choice.tokens[token].on ? 'checked' : ''}> ${esc(token)}</label>
        <div class="field"><label for="lim-${esc(token)}">Up to, ${esc(per)}</label><input id="lim-${esc(token)}" data-field="perPeriod" inputmode="decimal" value="${esc(choice.tokens[token].perPeriod)}"><span class="hint">Asked: ${esc(amount(asked.perPeriod))}</span><span class="error" data-error="${esc(token)}-limit"></span></div>
        <div class="field"><label for="tx-${esc(token)}">At most per payment</label><input id="tx-${esc(token)}" data-field="perTx" inputmode="decimal" value="${esc(choice.tokens[token].perTx)}" placeholder="No cap"><span class="hint">Asked: ${asked.perTx ? esc(amount(asked.perTx)) : 'no cap'}</span><span class="error" data-error="${esc(token)}-pertx"></span></div>
      </fieldset>`,
    )
    .join('');
  const recipientRows = t.recipients.length
    ? `<fieldset class="recipient-list"><legend>Only pay</legend>${t.recipients
        .map((r) => `<label class="check"><input type="checkbox" data-recipient="${esc(r)}" ${choice.recipients.has(r) ? 'checked' : ''}> <span class="hash">${esc(r)}</span></label>`)
        .join('')}<span class="error" data-error="recipients"></span></fieldset>`
    : '';
  $('approve-root').innerHTML = `<article class="approve-card">
    <p class="eyebrow">Approval request · Stellar testnet</p>
    <h1><span class="asker">${esc(grant.label)}</span> wants to spend from your account</h1>
    <p class="fine">Pappus doesn't check who made this link. Approve only if you asked ${esc(grant.label)} to connect${t.returnUrl ? `, at ${esc(host(t.returnUrl))}` : ''}.</p>

    <dl class="cancant terms-now" id="terms-now"></dl>

    <details class="tighten"${Object.keys(t.limits).length > 1 || t.recipients.length ? ' open' : ''}>
      <summary>Lower the limits before you approve</summary>
      <p class="fine">You can lower anything here, turn tokens off or drop recipients. You can't give more than was asked.</p>
      <form id="tighten" class="tighten-form" novalidate>
        ${tokenRows}
        <span class="error" data-error="tokens"></span>
        <div class="field days"><label for="days">Valid for, days</label><input id="days" data-field="days" inputmode="decimal" value="${esc(choice.days)}"><span class="hint">Asked: ${esc(days(t.expiresInDays))}</span><span class="error" data-error="days"></span></div>
        ${recipientRows}
      </form>
    </details>

    <dl class="facts">
      <div><dt>From your account</dt><dd class="hash">${esc(shortKey(t.account, 6))}</dd></div>
      <div><dt>Agent key</dt><dd class="hash">${esc(shortKey(t.agentAddress, 6))}</dd></div>
      <div><dt>Link works until</dt><dd>${esc(stamp(grant.requestExpiresAt))}</dd></div>
    </dl>

    <div id="gate">${gate()}</div>
    <div class="approve-actions">
      <button class="btn accent" type="button" id="approve">Approve and sign</button>
      <a class="btn quiet" href="${esc(t.returnUrl ?? '/dashboard#accounts')}" rel="noopener">Don't approve</a>
    </div>
    <p class="fine">Signing adds this agent to your account with your owner key. You can revoke it any time from your account page.</p>
    <div id="approve-msg" aria-live="polite"></div>
  </article>`;

  $('tighten').addEventListener('input', onEdit);
  $('tighten').addEventListener('change', onEdit);
  $('approve').addEventListener('click', approve);
  update();
}

function onEdit(event) {
  const el = event.target;
  const row = el.closest('[data-token]');
  if (row) {
    const c = choice.tokens[row.dataset.token];
    if (el.dataset.field === 'on') c.on = el.checked;
    else if (el.dataset.field) c[el.dataset.field] = el.value;
    row.classList.toggle('off', !c.on);
    for (const input of row.querySelectorAll('input[inputmode]')) input.disabled = !c.on;
  } else if (el.dataset.field === 'days') {
    choice.days = el.value;
  } else if (el.dataset.recipient) {
    if (el.checked) choice.recipients.add(el.dataset.recipient);
    else choice.recipients.delete(el.dataset.recipient);
  }
  update();
}

function update() {
  const { errors, terms } = check();
  for (const slot of document.querySelectorAll('[data-error]')) slot.textContent = errors[slot.dataset.error] ?? '';
  for (const input of document.querySelectorAll('#tighten input[inputmode]')) {
    const token = input.closest('[data-token]')?.dataset.token;
    const key = input.dataset.field === 'perPeriod' ? `${token}-limit` : input.dataset.field === 'perTx' ? `${token}-pertx` : input.dataset.field;
    input.setAttribute('aria-invalid', String(Boolean(errors[key])));
  }
  const valid = Object.keys(errors).length === 0;
  const words = valid ? describe(terms) : null;
  $('terms-now').innerHTML = words
    ? `<div><dt>Can</dt><dd>${esc(words.can)}</dd></div><div><dt>Can't</dt><dd>${esc(words.cant)}</dd></div>`
    : '<div><dt>Check</dt><dd>Fix the highlighted fields to see what the agent could do.</dd></div>';
  $('approve').disabled = !valid || Boolean(gate());
}

async function approve(event) {
  const { errors, terms } = check();
  if (Object.keys(errors).length || gate()) return;
  const button = event.currentTarget;
  if (!(await requireOwner())) return;
  const action = {
    type: 'add_agent',
    agent: grant.terms.agent,
    limits: Object.fromEntries(terms.limits.map((l) => [l.token, l.perTx ? { perPeriod: l.perPeriod, perTx: l.perTx } : { perPeriod: l.perPeriod }])),
    periodHours: terms.periodHours,
    expiresInDays: terms.expiresInDays,
    recipients: terms.recipients,
  };
  button.disabled = true;
  button.textContent = 'Signing…';
  $('approve-msg').innerHTML = '';
  try {
    const result = await accountCall(api, grant.terms.account, action, { type: 'owner' });
    upsertAgent({ label: grant.label, publicKey: grant.terms.agent, source: 'approval', grantId, addedAt: Date.now(), pending: false, revoked: false });
    done(result, describe(terms));
  } catch (error) {
    $('approve-msg').innerHTML = errorBox(error);
    button.disabled = false;
    button.textContent = 'Approve and sign';
  }
}

function done(result, words) {
  const t = grant.terms;
  $('approve-root').innerHTML = `<article class="approve-card approved">
    <span class="done-mark" aria-hidden="true">✓</span>
    <p class="eyebrow">Approved</p>
    <h1>${esc(grant.label)} can now spend from your account</h1>
    <dl class="cancant"><div><dt>Can</dt><dd>${esc(words.can)}</dd></div><div><dt>Can't</dt><dd>${esc(words.cant)}</dd></div></dl>
    <p class="fine">Signed with your owner key and recorded on Stellar testnet. <a href="${EXPLORER}/tx/${esc(result.hash)}" target="_blank" rel="noopener">View the transaction</a>. You can revoke it any time.</p>
    <div class="actions">
      ${t.returnUrl ? `<a class="btn accent" href="${esc(t.returnUrl)}" rel="noopener">Back to ${esc(host(t.returnUrl))}</a>` : ''}
      <a class="btn quiet" href="/dashboard#accounts">Open your account</a>
    </div>
  </article>`;
  $('main').focus();
}

async function main() {
  if (!grantId) {
    $('approve-root').innerHTML = `<article class="approve-card"><h1>This link is incomplete</h1><p class="lede">It's missing the request. Ask the app that sent it for a new link.</p></article>`;
    return;
  }
  try {
    grant = await api(`/v1/grants/${encodeURIComponent(grantId)}`);
  } catch (error) {
    const text =
      error.code === 'INVALID_GRANT'
        ? "This link isn't valid. It may have been cut off or changed on the way. Ask the app for a new one."
        : 'We could not read this request just now.';
    $('approve-root').innerHTML = `<article class="approve-card"><h1>Can't open this request</h1><p class="lede">${esc(text)}</p>${errorBox(error)}</article>`;
    return;
  }
  choice = startingChoice(grant.terms);
  try {
    await loadOwner();
  } catch {
    // The signing library loads on demand; the gate explains any key problem.
  }
  document.title = `${grant.label} wants to spend from your account · Pappus`;
  render();
}

main();
