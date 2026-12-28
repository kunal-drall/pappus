// The Pappus console: passkey sign-in, test and live modes, and the workspace
// panels (home, payments, logs, events, API keys, webhooks, settings). The
// testnet tools in dashboard.js work signed in or not.

import { loaders, ApiError, esc, errorBox, busy } from '/assets/dashboard.js';
import '/assets/cashout.js';

const $ = (id) => document.getElementById(id);
const ORIGIN = location.origin;
const MODE_KEY = 'pappus.console.mode';
const WORKSPACE_PANELS = new Set(['home', 'payments', 'links', 'logs', 'events', 'keys', 'webhooks', 'settings']);

const state = {
  session: undefined, // undefined: not checked yet; null: signed out
  mode: localStorage.getItem(MODE_KEY) === 'live' ? 'live' : 'test',
  after: null,
  eventTypes: null,
  filters: { payments: '', logs: '', logsQ: '' },
  pollTimer: null,
};

// --- Console API ------------------------------------------------------------------

async function capi(path, { method, body } = {}) {
  const res = await fetch(`/console/api${path}`, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: { 'content-type': 'application/json' },
    credentials: 'same-origin',
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (res.status === 401 && json?.error?.code === 'UNAUTHENTICATED' && state.session) {
    setSession(null);
    route();
  }
  if (!res.ok) throw new ApiError(res.status, json);
  return json;
}

const withMode = (path) => `${path}${path.includes('?') ? '&' : '?'}mode=${state.mode}`;

// --- Formatting -------------------------------------------------------------------

function ago(iso) {
  if (!iso) return 'Never';
  const ms = Date.now() - Date.parse(iso);
  if (ms < 45_000) return 'Just now';
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)} h ago`;
  const d = new Date(iso);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', ...(d.getFullYear() !== new Date().getFullYear() ? { year: 'numeric' } : {}) });
}
const stamp = (iso) => (iso ? new Date(iso).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'medium' }) : '');
const timeCell = (iso) => `<time datetime="${esc(iso)}" title="${esc(stamp(iso))}">${esc(ago(iso))}</time>`;
const count = (n) => Number(n ?? 0).toLocaleString();
const mono = (text) => `<span class="mono">${esc(text)}</span>`;
const sentence = (t) => `${String(t).charAt(0).toUpperCase()}${String(t).slice(1)}${/[.!?]$/.test(t) ? '' : '.'}`;
const plural = (n, one, many = `${one}s`) => `${count(n)} ${n === 1 ? one : many}`;

function httpPill(status) {
  const ok = status < 400;
  return `<span class="code-pill ${ok ? 'ok' : status >= 500 ? 'bad' : 'warn'}">${esc(status)}</span>`;
}

const PAYMENT_STATUS = {
  succeeded: ['settles', 'Settled'],
  failed: ['refused', 'Refused'],
  created: ['testnet', 'Awaiting signature'],
  submitted: ['testnet', 'Submitted'],
  expired: ['next', 'Expired'],
};
const paymentPill = (s) => {
  const [cls, label] = PAYMENT_STATUS[s] ?? ['next', s];
  return `<span class="status ${cls}">${esc(label)}</span>`;
};

function pretty(text) {
  if (!text) return '<p class="muted">Empty</p>';
  let out = text;
  try {
    out = JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    // not JSON, or cut at 8 KB: shown as is
  }
  return `<pre class="code json">${esc(out)}</pre>`;
}

// --- UI pieces ----------------------------------------------------------------------

let toastTimer;
function toast(message) {
  const el = $('toast');
  el.textContent = message;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), 3200);
}

async function copy(text, label = 'Copied') {
  await navigator.clipboard.writeText(text);
  toast(label);
}

document.addEventListener('click', (event) => {
  const button = event.target.closest('[data-copy]');
  if (button) {
    event.preventDefault();
    void copy(button.dataset.copy, button.dataset.copied ?? 'Copied to the clipboard');
  }
});

const copyBtn = (text, label = 'Copy', copied) =>
  `<button class="btn quiet small" type="button" data-copy="${esc(text)}"${copied ? ` data-copied="${esc(copied)}"` : ''}>${esc(label)}</button>`;

/** A dialog that stays open while its action runs and shows the action's error. Resolves with the action's result, or null if dismissed. */
function openDialog({ title, body, actions, onAction, onOpen }) {
  const dialog = $('console-dialog');
  $('console-dialog-title').textContent = title;
  $('console-dialog-body').innerHTML = body;
  $('console-dialog-error').textContent = '';
  // Cancel is type="button": pressing Enter in a field submits the form's first submit
  // button, which must be the action, not Cancel.
  $('console-dialog-actions').innerHTML = actions
    .map((a) => `<button class="btn ${a.kind ?? ''}" value="${esc(a.value)}"${a.value === 'cancel' ? ' type="button"' : ''}>${esc(a.label)}</button>`)
    .join('');
  for (const cancel of $('console-dialog-actions').querySelectorAll('button[value="cancel"]')) cancel.addEventListener('click', () => dialog.close('cancel'));
  return new Promise((resolve) => {
    const form = $('console-dialog-form');
    const onSubmit = async (event) => {
      const value = event.submitter?.value ?? 'ok';
      if (value === 'cancel' || !onAction) return;
      event.preventDefault();
      $('console-dialog-error').textContent = '';
      try {
        const result = await busy(event.submitter, () => onAction(value, form));
        if (result === false) return;
        cleanup();
        dialog.close();
        resolve(result ?? true);
      } catch (error) {
        $('console-dialog-error').textContent = error.message;
      }
    };
    const onClose = () => {
      cleanup();
      resolve(null);
    };
    const cleanup = () => {
      form.removeEventListener('submit', onSubmit);
      dialog.removeEventListener('close', onClose);
    };
    form.addEventListener('submit', onSubmit);
    dialog.addEventListener('close', onClose);
    dialog.showModal();
    onOpen?.(form);
    form.querySelector('input:not([type=hidden]), textarea, select')?.focus();
  });
}

const confirmDialog = (title, text, label, kind = 'danger') =>
  openDialog({ title, body: `<p>${text}</p>`, actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label, value: 'ok', kind }], onAction: () => true });

let drawerReturn = null;
function openDrawer(title, html) {
  drawerReturn = document.activeElement;
  $('drawer-title').textContent = title;
  $('drawer-body').innerHTML = html;
  $('drawer').hidden = false;
  document.body.classList.add('drawer-open');
  $('drawer-close').focus();
}
function closeDrawer() {
  if ($('drawer').hidden) return;
  $('drawer').hidden = true;
  document.body.classList.remove('drawer-open');
  drawerReturn?.focus?.();
}
$('drawer-close').addEventListener('click', closeDrawer);
document.addEventListener('keydown', (e) => e.key === 'Escape' && !$('console-dialog').open && closeDrawer());

function emptyState(title, text, action = '') {
  return `<div class="empty-state"><h2>${esc(title)}</h2><p>${text}</p>${action}</div>`;
}

const table = (head, rows, cls = '') =>
  `<div class="table-scroll"><table class="ruled data ${cls}"><thead><tr>${head.map((h) => `<th scope="col"${h.num ? ' class="num"' : ''}>${esc(h.label ?? h)}</th>`).join('')}</tr></thead><tbody>${rows.join('')}</tbody></table></div>`;

/** Rows open their detail on click or Enter; the row itself is the control. */
function clickableRows(container, onOpen) {
  container.querySelectorAll('tr[data-id]').forEach((row) => {
    row.tabIndex = 0;
    row.setAttribute('role', 'button');
    row.addEventListener('click', (e) => !e.target.closest('a, button') && onOpen(row.dataset.id));
    row.addEventListener('keydown', (e) => (e.key === 'Enter' || e.key === ' ') && (e.preventDefault(), onOpen(row.dataset.id)));
  });
}

function filterGroup(id, key, onChange) {
  const group = $(id);
  group.addEventListener('click', (e) => {
    const b = e.target.closest('button[data-filter]');
    if (!b) return;
    for (const x of group.querySelectorAll('button')) x.setAttribute('aria-pressed', String(x === b));
    state.filters[key] = b.dataset.filter;
    onChange();
  });
}

// --- Passkeys (WebAuthn) ---------------------------------------------------------------

const fromB64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(s.length / 4) * 4, '=')), (c) => c.charCodeAt(0));
const toB64 = (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

const passkeysSupported = () => typeof window.PublicKeyCredential === 'function' && !!navigator.credentials?.create;

async function createPasskey(options) {
  const o = options.publicKey;
  const credential = await navigator.credentials.create({
    publicKey: {
      ...o,
      challenge: fromB64(o.challenge),
      user: { ...o.user, id: fromB64(o.user.id) },
      excludeCredentials: (o.excludeCredentials ?? []).map((c) => ({ ...c, id: fromB64(c.id) })),
    },
  });
  return {
    id: credential.id,
    rawId: toB64(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toB64(credential.response.clientDataJSON),
      attestationObject: toB64(credential.response.attestationObject),
      transports: credential.response.getTransports?.() ?? [],
    },
  };
}

async function usePasskey(options) {
  const o = options.publicKey;
  const credential = await navigator.credentials.get({ publicKey: { ...o, challenge: fromB64(o.challenge), allowCredentials: [] } });
  return {
    id: credential.id,
    rawId: toB64(credential.rawId),
    type: credential.type,
    response: {
      clientDataJSON: toB64(credential.response.clientDataJSON),
      authenticatorData: toB64(credential.response.authenticatorData),
      signature: toB64(credential.response.signature),
      userHandle: credential.response.userHandle ? toB64(credential.response.userHandle) : null,
    },
  };
}

function passkeyError(error) {
  if (error instanceof ApiError) return error.message.charAt(0).toUpperCase() + error.message.slice(1) + '.';
  if (error?.name === 'NotAllowedError') return 'The passkey prompt was closed or timed out. Try again when you are ready.';
  if (error?.name === 'InvalidStateError') return 'This device already has a Pappus passkey. Sign in with it instead.';
  if (error?.name === 'SecurityError') return 'Passkeys need a secure connection on pappus.dev or localhost.';
  return error?.message ?? String(error);
}

// --- Session ----------------------------------------------------------------------------

function setSession(session) {
  state.session = session;
  const signedIn = Boolean(session);
  document.body.dataset.auth = signedIn ? 'in' : 'out';
  const name = session?.workspace?.name ?? '';
  $('workspace-name').textContent = signedIn ? name : 'Console';
  $('account-initial').textContent = (name.trim()[0] ?? 'P').toUpperCase();
  $('account-pop-name').textContent = name;
  applyMode();
}

function applyMode() {
  document.body.dataset.mode = state.mode;
  for (const b of document.querySelectorAll('[data-mode-set]')) b.setAttribute('aria-pressed', String(b.dataset.modeSet === state.mode));
  $('mode-band').hidden = !(state.session && state.mode === 'test');
}

for (const b of document.querySelectorAll('[data-mode-set]')) {
  b.addEventListener('click', () => {
    if (state.mode === b.dataset.modeSet) return;
    state.mode = b.dataset.modeSet;
    localStorage.setItem(MODE_KEY, state.mode);
    applyMode();
    closeDrawer();
    toast(state.mode === 'live' ? 'Showing live data: mainnet and live keys' : 'Showing test data: testnet and test keys');
    route();
  });
}

$('account-button').addEventListener('click', () => {
  const open = $('account-pop').hidden;
  $('account-pop').hidden = !open;
  $('account-button').setAttribute('aria-expanded', String(open));
});
document.addEventListener('click', (e) => {
  if (!e.target.closest('.account-menu')) {
    $('account-pop').hidden = true;
    $('account-button').setAttribute('aria-expanded', 'false');
  }
});
$('account-pop').addEventListener('click', (e) => e.target.closest('a') && ($('account-pop').hidden = true));

$('signout').addEventListener('click', async () => {
  await capi('/auth/signout', { body: {} }).catch(() => {});
  setSession(null);
  toast('Signed out');
  location.hash = 'signin';
});

function afterSignIn(session, message) {
  setSession(session);
  toast(message);
  const next = state.after && WORKSPACE_PANELS.has(state.after) ? state.after : 'home';
  state.after = null;
  if (location.hash.slice(1) === next) route();
  else location.hash = next;
}

$('signin-passkey').addEventListener('click', async (event) => {
  $('signin-error').textContent = '';
  if (!passkeysSupported()) return ($('signin-error').textContent = 'This browser has no passkey support. Use a recent Chrome, Safari, Edge or Firefox.');
  await busy(event.currentTarget, async () => {
    try {
      const options = await capi('/auth/signin/options', { body: {} });
      const credential = await usePasskey(options);
      afterSignIn(await capi('/auth/signin/verify', { body: { credential } }), 'Signed in');
    } catch (error) {
      $('signin-error').textContent = passkeyError(error);
    }
  });
});

$('signup-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('signup-error').textContent = '';
  if (!passkeysSupported()) return ($('signup-error').textContent = 'This browser has no passkey support. Use a recent Chrome, Safari, Edge or Firefox.');
  await busy($('signup-submit'), async () => {
    try {
      const options = await capi('/auth/signup/options', { body: { workspaceName: $('signup-name').value.trim() || undefined } });
      const credential = await createPasskey(options);
      const result = await capi('/auth/signup/verify', { body: { credential } });
      state.mode = 'test';
      localStorage.setItem(MODE_KEY, 'test');
      afterSignIn(result, 'Workspace created');
      await welcome(result);
    } catch (error) {
      $('signup-error').textContent = passkeyError(error);
    }
  });
});

$('recover-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  $('recover-error').textContent = '';
  try {
    const result = await capi('/auth/recover', { body: { code: $('recover-code').value } });
    afterSignIn(result, 'Signed in with your recovery code');
    await showRecoveryCode(result.recoveryCode, 'Your old code is spent', 'Save this new code. Then add a passkey on this device in Settings, so you can sign in normally next time.');
  } catch (error) {
    $('recover-error').textContent = passkeyError(error);
  }
});

function downloadText(name, text) {
  const url = URL.createObjectURL(new Blob([text], { type: 'text/plain' }));
  const a = Object.assign(document.createElement('a'), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const recoveryFile = (code) =>
  `Pappus recovery code\n\n${code}\n\nWorkspace: ${state.session?.workspace?.name ?? ''}\nUse it at ${ORIGIN}/dashboard#signin if you lose your passkeys.\nIt works once; signing in with it gives you a new one.\n`;

function welcome(result) {
  const key = result.firstKey;
  return openDialog({
    title: 'Your workspace is ready',
    body: `
      <p>Two things to keep. Neither will be shown again.</p>
      <div class="reveal">
        <p class="reveal-label">Your test secret key</p>
        <div class="reveal-row"><code class="mono">${esc(key.secret)}</code>${copyBtn(key.secret, 'Copy', 'Key copied')}</div>
        <p class="fine">For testnet. Keep it on your server; make live keys for mainnet when you're ready.</p>
      </div>
      <div class="reveal">
        <p class="reveal-label">Your recovery code</p>
        <div class="reveal-row"><code class="mono">${esc(result.recoveryCode)}</code>${copyBtn(result.recoveryCode, 'Copy', 'Recovery code copied')}</div>
        <p class="fine">Signs you in if you lose every passkey. <button class="linklike" type="button" id="welcome-download">Download it as a file</button></p>
      </div>
      <label class="check"><input type="checkbox" id="welcome-ack" required> I've saved the key and the recovery code</label>`,
    actions: [{ label: 'Go to the console', value: 'ok' }],
    onOpen: () => $('welcome-download').addEventListener('click', () => downloadText('pappus-recovery-code.txt', recoveryFile(result.recoveryCode))),
    onAction: () => {
      if (!$('welcome-ack').checked) throw new Error('Tick the box once both are saved.');
      return true;
    },
  });
}

function showRecoveryCode(code, title = 'Your new recovery code', text = 'The previous code no longer works. Save this one somewhere safe: it is shown only once.') {
  return openDialog({
    title,
    body: `<p>${esc(text)}</p>
      <div class="reveal"><div class="reveal-row"><code class="mono">${esc(code)}</code>${copyBtn(code, 'Copy', 'Recovery code copied')}</div>
      <p class="fine"><button class="linklike" type="button" id="code-download">Download it as a file</button></p></div>`,
    actions: [{ label: 'Done', value: 'ok' }],
    onOpen: () => $('code-download').addEventListener('click', () => downloadText('pappus-recovery-code.txt', recoveryFile(code))),
    onAction: () => true,
  });
}

// --- Routing --------------------------------------------------------------------------

const toolLoaded = new Set();

function route() {
  closeDrawer();
  clearTimeout(state.pollTimer);
  let name = location.hash.slice(1) || (state.session ? 'home' : 'signin');
  if (!document.querySelector(`[data-panel="${CSS.escape(name)}"]`)) name = state.session ? 'home' : 'signin';
  if (WORKSPACE_PANELS.has(name) && !state.session) {
    state.after = name;
    name = 'signin';
  }
  if (name === 'signin' && state.session) name = 'home';
  for (const section of document.querySelectorAll('[data-panel]')) section.hidden = section.dataset.panel !== name;
  const current = name === 'signin' && state.after ? state.after : name;
  for (const link of document.querySelectorAll('[data-tab]')) {
    if (link.dataset.tab === current) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
  document.title = `${document.querySelector(`[data-panel="${name}"] h1`)?.textContent ?? 'Console'} · Pappus`;
  if (WORKSPACE_PANELS.has(name)) return void panels[name]?.();
  if ((name === 'markets' || !toolLoaded.has(name)) && loaders[name]) {
    toolLoaded.add(name);
    loaders[name]();
  }
}

window.addEventListener('hashchange', () => {
  route();
  $('panel').focus({ preventScroll: true });
  window.scrollTo({ top: 0 });
});

// --- Panels ---------------------------------------------------------------------------

const panels = {};

const modeWord = () => (state.mode === 'live' ? 'live' : 'test');
const keyPrefix = () => (state.mode === 'live' ? 'sk_live_' : 'sk_test_');

function curlExample(key = `${keyPrefix()}...`) {
  return `curl ${ORIGIN}/v1/quotes \\
  -H "Authorization: Bearer ${key}" \\
  -H "Content-Type: application/json" \\
  -d '{"from":"USDC","to":"EURC","amount":"100"}'`;
}

function usageChart(daily) {
  const max = Math.max(1, ...daily.map((d) => d.requests));
  const w = 100 / daily.length;
  const bars = daily
    .map((d, i) => {
      const h = (d.requests / max) * 100;
      const e = (d.errors / max) * 100;
      const label = `${new Date(`${d.day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' })}: ${count(d.requests)} requests, ${count(d.errors)} failed`;
      return `<g><title>${esc(label)}</title><rect x="${i * w + w * 0.18}" y="98.5" width="${w * 0.64}" height="1.5" class="tick"/><rect x="${i * w + w * 0.18}" y="${100 - h}" width="${w * 0.64}" height="${h}" rx="0.6" class="bar"/>${
        d.errors ? `<rect x="${i * w + w * 0.18}" y="${100 - e}" width="${w * 0.64}" height="${e}" rx="0.6" class="bar-err"/>` : ''
      }</g>`;
    })
    .join('');
  const first = new Date(`${daily[0].day}T00:00:00Z`).toLocaleDateString(undefined, { month: 'short', day: 'numeric', timeZone: 'UTC' });
  return `<figure class="chart">
    <svg viewBox="0 0 100 100" preserveAspectRatio="none" role="img" aria-label="Requests per day for the last ${daily.length} days, peak ${count(max)}">${bars}</svg>
    <figcaption><span>${esc(first)}</span><span class="legend"><i class="sw ok"></i>Requests <i class="sw err"></i>Failed</span><span>Today</span></figcaption>
  </figure>`;
}

panels.home = async () => {
  const body = $('home-body');
  $('home-intro').textContent = `${state.session.workspace.name}, ${state.mode === 'live' ? 'live data on mainnet' : 'test data on testnet'}.`;
  try {
    const [o, logs, events] = await Promise.all([
      capi(withMode('/overview')),
      capi(withMode('/logs?limit=6')),
      capi(withMode('/events?limit=6')),
    ]);
    const failRate = o.requests24h.total ? Math.round((o.requests24h.failed / o.requests24h.total) * 1000) / 10 : 0;
    const quiet = o.requests24h.total === 0 && logs.data.length === 0;
    body.innerHTML = `
      ${quiet ? quickstart(o) : ''}
      <div class="metrics" role="list">
        <div role="listitem"><p class="metric-label">Requests, 24 h</p><p class="metric">${count(o.requests24h.total)}</p><p class="metric-sub">${o.requests24h.avgMs ? `${o.requests24h.avgMs} ms on average` : 'None yet'}</p></div>
        <div role="listitem"><p class="metric-label">Failed, 24 h</p><p class="metric${o.requests24h.failed ? ' bad' : ''}">${count(o.requests24h.failed)}</p><p class="metric-sub">${o.requests24h.total ? `${failRate}% of requests` : 'Nothing to report'}</p></div>
        <div role="listitem"><p class="metric-label">Payments settled, 30 days</p><p class="metric">${count(o.payments30d.succeeded)}</p><p class="metric-sub">${plural(o.payments30d.failed, 'refused', 'refused')}, ${count(o.payments30d.open)} open</p></div>
        <div role="listitem"><p class="metric-label">Webhook deliveries, 7 days</p><p class="metric">${count(o.webhooks7d.succeeded)}</p><p class="metric-sub">${o.webhooks7d.failed ? `<span class="bad">${count(o.webhooks7d.failed)} failed</span>` : `${count(o.webhooks7d.pending)} retrying`}</p></div>
      </div>
      <section class="home-block" aria-labelledby="usage-h">
        <div class="block-head"><h2 id="usage-h">Requests, last 14 days</h2><a href="#logs">Open logs</a></div>
        ${usageChart(o.usage)}
      </section>
      <div class="home-grid">
        <section class="home-block" aria-labelledby="recent-h">
          <div class="block-head"><h2 id="recent-h">Recent requests</h2><a href="#logs">All requests</a></div>
          ${logs.data.length ? `<ul class="feed">${logs.data.map((l) => `<li><a href="#logs" data-log="${esc(l.id)}">${httpPill(l.status)} <span class="mono path">${esc(l.method)} ${esc(l.route)}</span> ${timeCell(l.at)}</a></li>`).join('')}</ul>` : `<p class="muted">No requests with a ${modeWord()} key yet.</p>`}
        </section>
        <section class="home-block" aria-labelledby="events-h">
          <div class="block-head"><h2 id="events-h">Recent events</h2><a href="#events">All events</a></div>
          ${events.data.length ? `<ul class="feed">${events.data.map((e) => `<li><a href="#events" data-event="${esc(e.id)}"><span class="mono path">${esc(e.type)}</span> ${timeCell(e.created)}</a></li>`).join('')}</ul>` : `<p class="muted">Events appear when payments settle, agents act or owners approve a grant.</p>`}
        </section>
      </div>
      <section class="home-block setup" aria-labelledby="setup-h">
        <h2 id="setup-h">Set up</h2>
        <ul class="checklist">
          <li class="${o.keys ? 'done' : ''}"><a href="#keys">${o.keys ? `${plural(o.keys, `${modeWord()} key`)} active` : `Create a ${modeWord()} key`}</a></li>
          <li class="${o.requests24h.total || logs.data.length ? 'done' : ''}"><a href="#logs">Make a request with it</a></li>
          <li class="${o.endpoints ? 'done' : ''}"><a href="#webhooks">${o.endpoints ? `${plural(o.endpoints, 'webhook endpoint')}` : 'Add a webhook endpoint'}</a></li>
          <li class="${state.session.passkeys.length > 1 ? 'done' : ''}"><a href="#settings">${state.session.passkeys.length > 1 ? 'Backup passkey added' : 'Add a second passkey, in case you lose this device'}</a></li>
        </ul>
      </section>`;
    body.querySelectorAll('[data-log]').forEach((a) => a.addEventListener('click', (e) => (e.preventDefault(), showLog(a.dataset.log))));
    body.querySelectorAll('[data-event]').forEach((a) => a.addEventListener('click', (e) => (e.preventDefault(), showEvent(a.dataset.event))));
    // Waiting for the first request: look again every few seconds while this page is open.
    if (quiet && o.keys) {
      state.pollTimer = setTimeout(async () => {
        if (location.hash.slice(1) !== 'home' && location.hash) return;
        const next = await capi(withMode('/overview')).catch(() => null);
        if (next?.requests24h.total) toast('Your first request arrived');
        panels.home();
      }, 5000);
    }
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

function quickstart(o) {
  return `<section class="quickstart" aria-labelledby="qs-h">
    <h2 id="qs-h">Make your first request</h2>
    <ol class="qs-steps">
      <li><p>${o.keys ? `Use the ${modeWord()} secret key you copied when you made it. Lost it? <a href="#keys">Roll it</a> for a new one.` : `<a href="#keys">Create a ${modeWord()} key</a>, then copy it.`}</p></li>
      <li><p>Ask for a quote from your terminal:</p>
        <div class="code-wrap"><pre class="code">${esc(curlExample())}</pre>${copyBtn(curlExample(), 'Copy', 'Command copied')}</div></li>
      <li><p>It shows up here and in <a href="#logs">Logs</a> within a few seconds. <span class="listening" aria-hidden="true"></span><span class="fine">Listening for it now</span></p></li>
    </ol>
  </section>`;
}

// Payments

panels.payments = async (before) => {
  const body = $('payments-body');
  if (!before) body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const qs = new URLSearchParams({ limit: '25', ...(state.filters.payments ? { status: state.filters.payments } : {}), ...(before ? { before } : {}) });
    const page = await capi(withMode(`/payments?${qs}`));
    if (!page.data.length && !before) {
      body.innerHTML = emptyState(
        state.filters.payments ? 'No payments with this status' : `No ${modeWord()} payments yet`,
        `When your server calls <code>POST /v1/payments</code> or <code>POST /v1/transactions</code> with a ${modeWord()} key, the payment shows here and Pappus follows it to the end, even if the payer's wallet submits it straight to Stellar.`,
        '<a class="btn small quiet" href="#build">Build one in the console</a>',
      );
      return;
    }
    const rows = page.data.map(
      (p) => `<tr data-id="${esc(p.id)}">
        <td>${paymentPill(p.status)}</td>
        <td class="num">${p.amount ? `${esc(p.amount)} <span class="unit">${esc(p.from ?? '')}</span>` : '<span class="muted">Unknown</span>'}</td>
        <td class="num">${p.floor ? `${esc(p.floor)} <span class="unit">${esc(p.to ?? '')}</span>` : ''}</td>
        <td class="num">${p.delivered ? `<strong>${esc(p.delivered)}</strong> <span class="unit">${esc(p.to ?? '')}</span>` : '<span class="muted">None</span>'}</td>
        <td>${p.destination ? mono(short(p.destination)) : ''}</td>
        <td>${timeCell(p.createdAt)}</td></tr>`,
    );
    const html = table(['Status', { label: 'Sent', num: true }, { label: 'Floor', num: true }, { label: 'Delivered', num: true }, 'Recipient', 'Created'], rows);
    if (before) body.querySelector('tbody').insertAdjacentHTML('beforeend', rows.join(''));
    else body.innerHTML = html;
    body.querySelector('.more')?.remove();
    if (page.hasMore) body.insertAdjacentHTML('beforeend', `<button class="btn quiet small more" type="button">Load more</button>`);
    body.querySelector('.more')?.addEventListener('click', () => panels.payments(page.data.at(-1).id));
    clickableRows(body, showPayment);
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};
filterGroup('payments-filter', 'payments', () => panels.payments());

const short = (t, n = 6) => (t && t.length > n * 2 + 1 ? `${t.slice(0, n)}…${t.slice(-n)}` : t ?? '');

async function showPayment(id) {
  try {
    const p = await capi(`/payments/${encodeURIComponent(id)}`);
    const floorHeld = p.status === 'failed' && p.resultCode === 'under_destmin';
    openDrawer('Payment', `
      <p>${paymentPill(p.status)}</p>
      ${floorHeld ? '<p class="note">The market could not pay the guard floor, so the network refused the payment and nothing moved.</p>' : ''}
      <dl class="kv">
        <div><dt>Sent</dt><dd>${esc(p.amount ?? 'Unknown')} ${esc(p.from ?? '')}</dd></div>
        <div><dt>Guard floor</dt><dd>${esc(p.floor ?? 'Unknown')} ${esc(p.to ?? '')}</dd></div>
        <div><dt>Expected</dt><dd>${esc(p.expected ?? 'Unknown')} ${esc(p.to ?? '')}</dd></div>
        <div><dt>Delivered</dt><dd>${p.delivered ? `<strong>${esc(p.delivered)} ${esc(p.to ?? '')}</strong>` : 'Nothing'}</dd></div>
        ${p.resultCode ? `<div><dt>Result code</dt><dd>${mono(p.resultCode)}</dd></div>` : ''}
        <div><dt>From</dt><dd>${mono(p.source ?? 'Unknown')}</dd></div>
        <div><dt>To</dt><dd>${mono(p.destination ?? 'Unknown')}</dd></div>
        <div><dt>Network</dt><dd>${esc(p.network)}${p.ledger ? `, ledger ${esc(p.ledger)}` : ''}</dd></div>
        <div><dt>Transaction</dt><dd>${mono(p.id)} ${copyBtn(p.id, 'Copy')}</dd></div>
        ${p.paymentLink ? `<div><dt>Payment link</dt><dd><a href="#links" data-open-link="${esc(p.paymentLink)}">${mono(p.paymentLink)}</a></dd></div>` : ''}
        <div><dt>Created</dt><dd>${esc(stamp(p.createdAt))}</dd></div>
        ${p.status === 'created' ? `<div><dt>Expires</dt><dd>${esc(stamp(p.expiresAt))}</dd></div>` : ''}
      </dl>
      <p class="drawer-links">${p.status === 'succeeded' || p.status === 'failed' ? `<a class="btn small" href="/t/${esc(p.id)}?network=${esc(p.network)}">Open the receipt</a> ` : ''}<a class="btn small quiet" href="${esc(p.explorer)}" target="_blank" rel="noopener">Stellar Expert</a></p>`);
  } catch (error) {
    openDrawer('Payment', errorBox(error));
  }
}

// Payment links

/** A stroop-precise decimal string for display: grouped, at least two decimals, no trailing zeros. */
const money = (v) => {
  if (v == null || v === '') return '';
  const [whole, frac = ''] = String(v).split('.');
  return `${whole.replace(/\B(?=(\d{3})+(?!\d))/g, ',')}.${frac.replace(/0+$/, '').padEnd(2, '0')}`;
};

const linkState = (l) => (l.active ? '<span class="status settles">Active</span>' : '<span class="status next">Switched off</span>');

panels.links = async (before) => {
  const body = $('links-body');
  if (!before) body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const page = await capi(withMode(`/links?limit=25${before ? `&before=${encodeURIComponent(before)}` : ''}`));
    if (!page.data.length && !before) {
      body.innerHTML = emptyState(
        `No ${modeWord()} payment links yet`,
        `A link is a hosted checkout page with a fixed price. ${state.mode === 'live' ? 'Live links take real money on Stellar mainnet.' : 'Test links run on Stellar testnet, so you can pay them with test coins.'} Make one here or with <code>POST /v1/payment_links</code>.`,
        '<button class="btn small" type="button" data-new-link>New link</button>',
      );
      body.querySelector('[data-new-link]').addEventListener('click', newLink);
      return;
    }
    const rows = page.data.map(
      (l) => `<tr data-id="${esc(l.id)}">
        <td><strong>${esc(l.label)}</strong><span class="sub mono">${esc(l.id)}</span></td>
        <td class="num">${esc(money(l.amount))} <span class="unit">${esc(l.currency)}</span></td>
        <td class="num">${count(l.paid.count)}</td>
        <td class="num">${l.paid.count ? `${esc(money(l.paid.total))} <span class="unit">${esc(l.currency)}</span>` : '<span class="muted">None</span>'}</td>
        <td>${linkState(l)}</td>
        <td>${timeCell(l.createdAt)}</td></tr>`,
    );
    const html = table(['Link', { label: 'Price', num: true }, { label: 'Paid', num: true }, { label: 'Received', num: true }, 'State', 'Created'], rows);
    if (before) body.querySelector('tbody').insertAdjacentHTML('beforeend', rows.join(''));
    else body.innerHTML = html;
    body.querySelector('.more')?.remove();
    if (page.hasMore) body.insertAdjacentHTML('beforeend', `<button class="btn quiet small more" type="button">Load more</button>`);
    body.querySelector('.more')?.addEventListener('click', () => panels.links(page.data.at(-1).id));
    clickableRows(body, showLink);
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

async function linkCoins() {
  const network = state.mode === 'live' ? 'mainnet' : 'testnet';
  try {
    const res = await fetch(`/v1/pairs?network=${network}`);
    const { stablecoins } = await res.json();
    return stablecoins.map((c) => c.code);
  } catch {
    return ['USDC', 'EURC'];
  }
}

async function newLink() {
  const coins = await linkCoins();
  const created = await openDialog({
    title: `New ${modeWord()} payment link`,
    body: `
      <div class="field"><label for="pl-label">What it's for</label><input id="pl-label" name="label" maxlength="60" required placeholder="e.g. Annual plan"></div>
      <div class="field-row">
        <div class="field"><label for="pl-amount">Price</label><input id="pl-amount" name="amount" inputmode="decimal" required placeholder="25.00" autocomplete="off"></div>
        <div class="field"><label for="pl-currency">You receive</label><select id="pl-currency" name="currency">${coins.map((c) => `<option>${esc(c)}</option>`).join('')}</select></div>
      </div>
      <div class="field"><label for="pl-dest">Your Stellar account</label><input id="pl-dest" name="destination" required placeholder="G…" spellcheck="false" autocomplete="off"><span class="hint">It must hold a trustline for the coin you receive. Payers can pay from any coin; the payment converts on the way.</span></div>
      <div class="field"><label for="pl-desc">Description</label><input id="pl-desc" name="description" maxlength="280" placeholder="Optional: shown under the price"></div>
      <div class="field"><label for="pl-return">Return address</label><input id="pl-return" name="returnUrl" type="url" placeholder="Optional: https://example.com/thanks" spellcheck="false"><span class="hint">After paying, the payer can go back here, with <code>pappus_payment</code> and <code>pappus_link</code> added to the address.</span></div>`,
    actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Create link', value: 'ok' }],
    onAction: (_v, form) =>
      capi('/links', {
        body: {
          mode: state.mode,
          label: form.label.value.trim(),
          amount: form.amount.value.trim(),
          currency: form.currency.value,
          destination: form.destination.value.trim(),
          description: form.description.value.trim() || undefined,
          returnUrl: form.returnUrl.value.trim() || undefined,
        },
      }),
  });
  if (!created) return;
  toast('Link created');
  await panels.links();
  showLink(created.id);
}
$('link-new').addEventListener('click', newLink);

/** A link of this workspace and mode by id, read page by page (the console API lists links newest first). */
async function findLink(id) {
  let before = '';
  for (let pages = 0; pages < 50; pages++) {
    const page = await capi(withMode(`/links?limit=100${before ? `&before=${encodeURIComponent(before)}` : ''}`));
    const found = page.data.find((x) => x.id === id);
    if (found || !page.hasMore || !page.data.length) return found ?? null;
    before = page.data.at(-1).id;
  }
  return null;
}

async function showLink(id) {
  try {
    const l = await findLink(id);
    if (!l) return openDrawer('Payment link', errorBox(new Error('This link is in the other mode, or was made by another workspace.')));
    openDrawer('Payment link', `
      <p>${linkState(l)}</p>
      <div class="reveal"><div class="reveal-row"><code class="mono">${esc(l.url)}</code>${copyBtn(l.url, 'Copy', 'Link copied')}</div></div>
      <dl class="kv">
        <div><dt>For</dt><dd>${esc(l.label)}</dd></div>
        ${l.description ? `<div><dt>Description</dt><dd>${esc(l.description)}</dd></div>` : ''}
        <div><dt>Price</dt><dd><strong>${esc(money(l.amount))} ${esc(l.currency)}</strong>, the least you receive</dd></div>
        <div><dt>Paid</dt><dd>${count(l.paid.count)} ${l.paid.count === 1 ? 'payment' : 'payments'}${l.paid.count ? `, ${esc(money(l.paid.total))} ${esc(l.currency)} received` : ''}</dd></div>
        <div><dt>Pays into</dt><dd>${mono(l.destination)}</dd></div>
        ${l.returnUrl ? `<div><dt>Return address</dt><dd>${mono(l.returnUrl)}</dd></div>` : ''}
        <div><dt>Network</dt><dd>${esc(l.network)}</dd></div>
        <div><dt>Link id</dt><dd>${mono(l.id)}</dd></div>
        <div><dt>Created</dt><dd>${esc(stamp(l.createdAt))}</dd></div>
      </dl>
      <div class="drawer-actions">
        <a class="btn small" href="${esc(l.url)}" target="_blank" rel="noopener">Open the checkout</a>
        <button class="btn quiet small" type="button" id="pl-toggle">${l.active ? 'Switch off' : 'Switch on'}</button>
      </div>
      <p class="fine">Payments through this link show under <a href="#payments">Payments</a> and send <code>payment.succeeded</code> to your webhooks, with <code>paymentLink</code> set to this id.</p>`);
    $('pl-toggle').addEventListener('click', async () => {
      if (l.active) {
        const ok = await confirmDialog('Switch this link off?', 'The checkout page stops taking payments at once. You can switch it back on later.', 'Switch off');
        if (!ok) return;
      }
      await capi(`/links/${encodeURIComponent(id)}`, { body: { mode: state.mode, active: !l.active } });
      toast(l.active ? 'Link switched off' : 'Link switched on');
      await panels.links();
      showLink(id);
    });
  } catch (error) {
    openDrawer('Payment link', errorBox(error));
  }
}

document.addEventListener('click', (event) => {
  const a = event.target.closest('[data-open-link]');
  if (!a) return;
  event.preventDefault();
  location.hash = 'links';
  setTimeout(() => showLink(a.dataset.openLink), 50);
});

// Logs

panels.logs = async (before) => {
  const body = $('logs-body');
  if (!before) body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const qs = new URLSearchParams({ limit: '50', ...(state.filters.logs ? { status: state.filters.logs } : {}), ...(state.filters.logsQ ? { q: state.filters.logsQ } : {}), ...(before ? { before } : {}) });
    const page = await capi(withMode(`/logs?${qs}`));
    if (!page.data.length && !before) {
      body.innerHTML = state.filters.logs || state.filters.logsQ
        ? emptyState('No matching requests', 'Try another filter, or clear the search.')
        : emptyState(`No requests with a ${modeWord()} key yet`, 'Send one and it appears here with the body you sent and the answer you got:', `<div class="code-wrap"><pre class="code">${esc(curlExample())}</pre>${copyBtn(curlExample(), 'Copy', 'Command copied')}</div>`);
      return;
    }
    const rows = page.data.map(
      (l) => `<tr data-id="${esc(l.id)}">
        <td>${httpPill(l.status)}</td>
        <td><span class="mono path"><b>${esc(l.method)}</b> ${esc(l.method === 'MCP' ? l.route : l.path)}</span></td>
        <td>${l.errorCode ? mono(l.errorCode) : ''}</td>
        <td class="num">${esc(l.durationMs)} ms</td>
        <td>${timeCell(l.at)}</td></tr>`,
    );
    if (before) body.querySelector('tbody').insertAdjacentHTML('beforeend', rows.join(''));
    else body.innerHTML = table(['Status', 'Request', 'Error', { label: 'Time taken', num: true }, 'When'], rows, 'logs');
    body.querySelector('.more')?.remove();
    if (page.hasMore) body.insertAdjacentHTML('beforeend', `<button class="btn quiet small more" type="button">Load more</button>`);
    body.querySelector('.more')?.addEventListener('click', () => panels.logs(page.data.at(-1).id));
    clickableRows(body, showLog);
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};
filterGroup('logs-filter', 'logs', () => panels.logs());
$('logs-refresh').addEventListener('click', () => panels.logs());
$('logs-search').addEventListener('submit', (e) => {
  e.preventDefault();
  state.filters.logsQ = $('logs-q').value.trim();
  panels.logs();
});
$('logs-q').addEventListener('search', () => {
  state.filters.logsQ = $('logs-q').value.trim();
  panels.logs();
});

async function showLog(id) {
  try {
    const l = await capi(`/logs/${encodeURIComponent(id)}`);
    openDrawer(`${l.method} ${l.route}`, `
      <p>${httpPill(l.status)} ${l.errorCode ? mono(l.errorCode) : ''}</p>
      <dl class="kv">
        <div><dt>Request id</dt><dd>${mono(l.id)} ${copyBtn(l.id, 'Copy')}</dd></div>
        <div><dt>Path</dt><dd>${mono(l.path)}</dd></div>
        <div><dt>When</dt><dd>${esc(stamp(l.at))}</dd></div>
        <div><dt>Time taken</dt><dd>${esc(l.durationMs)} ms</dd></div>
        <div><dt>Key</dt><dd>${mono(l.keyId)}</dd></div>
        ${l.origin ? `<div><dt>Origin</dt><dd>${mono(l.origin)}</dd></div>` : ''}
        ${l.ip ? `<div><dt>IP address</dt><dd>${mono(l.ip)}</dd></div>` : ''}
      </dl>
      ${l.method === 'POST' ? `<h3>Request body</h3>${pretty(l.requestBody)}` : ''}
      ${l.method === 'MCP' ? `<p class="muted">A tool call from an AI assistant connected to the Pappus MCP server with this key.</p><h3>Arguments</h3>${pretty(l.requestBody)}` : ''}
      <h3>${l.method === 'MCP' ? 'Result' : 'Response body'}</h3>${pretty(l.responseBody)}`);
  } catch (error) {
    openDrawer('Request', errorBox(error));
  }
}

// Events

panels.events = async (before) => {
  const body = $('events-body');
  if (!before) body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const page = await capi(withMode(`/events?limit=40${before ? `&before=${encodeURIComponent(before)}` : ''}`));
    if (!page.data.length && !before) {
      body.innerHTML = emptyState(
        `No ${modeWord()} events yet`,
        'Events are recorded when a payment built with your key settles or is refused, when an agent key is added, refused or revoked, and when an owner approves a grant you asked for.',
        '<a class="btn small quiet" href="/docs#webhooks">Read about events</a>',
      );
      return;
    }
    const rows = page.data.map((e) => `<tr data-id="${esc(e.id)}"><td><span class="mono path">${esc(e.type)}</span></td><td>${mono(e.id)}</td><td>${timeCell(e.created)}</td></tr>`);
    if (before) body.querySelector('tbody').insertAdjacentHTML('beforeend', rows.join(''));
    else body.innerHTML = table(['Event', 'Id', 'When'], rows);
    body.querySelector('.more')?.remove();
    if (page.hasMore) body.insertAdjacentHTML('beforeend', `<button class="btn quiet small more" type="button">Load more</button>`);
    body.querySelector('.more')?.addEventListener('click', () => panels.events(page.data.at(-1).id));
    clickableRows(body, showEvent);
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

const deliveryPill = (d) =>
  d.status === 'succeeded' ? '<span class="status settles">Delivered</span>' : d.status === 'failed' ? '<span class="status refused">Failed</span>' : '<span class="status testnet">Retrying</span>';

function deliveryRows(list, withEndpoint = false) {
  if (!list.length) return '<p class="muted">No deliveries.</p>';
  return `<ul class="deliveries">${list
    .map(
      (d) => `<li>
        <div>${deliveryPill(d)} <span class="mono path">${esc(withEndpoint ? d.endpointId : d.eventType ?? d.eventId)}</span></div>
        <div class="fine">${d.responseStatus ? `HTTP ${esc(d.responseStatus)}` : esc(d.error ?? 'Not sent yet')}${d.durationMs ? `, ${esc(d.durationMs)} ms` : ''}, ${plural(d.attempts, 'attempt')}${d.nextAttemptAt ? `, next ${esc(ago(d.nextAttemptAt).toLowerCase())}` : ''}. ${timeCell(d.updatedAt)}</div>
        ${d.status !== 'succeeded' ? `<button class="btn quiet small" type="button" data-retry="${esc(d.id)}">Retry now</button>` : ''}
      </li>`,
    )
    .join('')}</ul>`;
}

function bindRetries(container, after) {
  container.querySelectorAll('[data-retry]').forEach((b) =>
    b.addEventListener('click', () =>
      busy(b, async () => {
        await capi(`/deliveries/${b.dataset.retry}/retry`, { body: {} });
        toast('Queued for delivery');
        setTimeout(after, 1500);
      }).catch((e) => toast(e.message)),
    ),
  );
}

async function showEvent(id) {
  try {
    const { event, deliveries } = await capi(`/events/${encodeURIComponent(id)}`);
    openDrawer(event.type, `
      <dl class="kv">
        <div><dt>Event id</dt><dd>${mono(event.id)} ${copyBtn(event.id, 'Copy')}</dd></div>
        <div><dt>When</dt><dd>${esc(stamp(event.created))}</dd></div>
        <div><dt>Mode</dt><dd>${esc(event.mode)}</dd></div>
      </dl>
      <h3>Payload</h3>${pretty(JSON.stringify(event))}
      <h3>Deliveries</h3><div id="event-deliveries">${deliveryRows(deliveries, true)}</div>`);
    bindRetries($('drawer-body'), () => showEvent(id));
  } catch (error) {
    openDrawer('Event', errorBox(error));
  }
}

// API keys

function revealKeyDialog(created, title = 'Copy your new key') {
  const secret = created.key.kind === 'secret';
  return openDialog({
    title,
    body: `<div class="reveal"><p class="reveal-label">${esc(created.key.name)}</p>
      <div class="reveal-row"><code class="mono">${esc(created.secret)}</code>${copyBtn(created.secret, 'Copy', 'Key copied')}</div></div>
      <p class="fine">${secret ? 'This is the only time the whole key is shown. Pappus keeps a hash, so it cannot show it again. Store it with your server secrets.' : 'Publishable keys are safe in a web page. Put it in the publishable-key attribute of the checkout widget.'}</p>`,
    actions: [{ label: secret ? "I've copied it" : 'Done', value: 'ok' }],
    onAction: () => true,
  });
}

panels.keys = async () => {
  const body = $('keys-body');
  body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const { data } = await capi(withMode('/keys'));
    const active = data.filter((k) => !k.revokedAt);
    const revoked = data.filter((k) => k.revokedAt);
    const row = (k) => `<tr>
      <td><strong>${esc(k.name)}</strong>${k.allowedOrigins.length ? `<span class="sub">Only on ${esc(k.allowedOrigins.join(', '))}</span>` : ''}</td>
      <td><span class="mono">${esc(k.preview)}</span>${k.kind === 'publishable' && !k.revokedAt ? ` ${copyBtn(k.preview, 'Copy', 'Key copied')}` : ''}</td>
      <td>${k.kind === 'secret' ? 'Secret' : 'Publishable'}</td>
      <td>${k.revokedAt ? `Revoked ${timeCell(k.revokedAt)}` : timeCell(k.lastUsedAt)}</td>
      <td>${timeCell(k.createdAt)}</td>
      <td class="actions">${k.revokedAt ? '' : `<button class="btn quiet small" type="button" data-roll="${esc(k.id)}">Roll</button> <button class="btn small danger-quiet" type="button" data-revoke="${esc(k.id)}">Revoke</button>`}</td></tr>`;
    body.innerHTML = `
      ${active.length ? table(['Name', 'Key', 'Type', 'Last used', 'Created', ''], active.map(row), 'keys') : emptyState(`No ${modeWord()} keys`, state.mode === 'live' ? 'Live keys work on Stellar mainnet. Quotes and payments are live today; accounts stay on testnet until the contracts are audited.' : 'Test keys work on Stellar testnet, where nothing has value.', '<button class="btn small" type="button" data-new-key>Create a key</button>')}
      ${revoked.length ? `<details class="revoked"><summary>${plural(revoked.length, 'revoked key')}</summary>${table(['Name', 'Key', 'Type', 'Revoked', 'Created', ''], revoked.map(row), 'keys faded')}</details>` : ''}
      <section class="home-block" aria-labelledby="use-key-h">
        <h2 id="use-key-h">Using a key</h2>
        <p class="fine">Send it as a bearer token. A ${modeWord()} key picks ${state.mode === 'live' ? 'mainnet' : 'testnet'} when a request doesn't name a network, and refuses the other one.</p>
        <div class="tabs-code">
          <div class="code-wrap"><pre class="code">${esc(curlExample())}</pre></div>
          <div class="code-wrap"><pre class="code">${esc(`import { Pappus } from '${ORIGIN}/sdk/v1/index.js';

const pappus = new Pappus({ apiKey: process.env.PAPPUS_KEY });
const quote = await pappus.quotes.create({ from: 'USDC', to: 'EURC', amount: '100' });`)}</pre></div>
        </div>
      </section>`;
    body.querySelector('[data-new-key]')?.addEventListener('click', newKey);
    body.querySelectorAll('[data-roll]').forEach((b) =>
      b.addEventListener('click', async () => {
        const ok = await confirmDialog('Roll this key?', 'You get a new key with the same name. The current one stops working right away, so update your servers first or expect errors until you do.', 'Roll key', '');
        if (!ok) return;
        try {
          const created = await capi(`/keys/${b.dataset.roll}/roll`, { body: {} });
          await revealKeyDialog(created, 'Copy the new key');
          panels.keys();
        } catch (e) {
          toast(e.message);
        }
      }),
    );
    body.querySelectorAll('[data-revoke]').forEach((b) =>
      b.addEventListener('click', async () => {
        const ok = await confirmDialog('Revoke this key?', 'Requests with it are refused from now on. This cannot be undone.', 'Revoke key');
        if (!ok) return;
        try {
          await capi(`/keys/${b.dataset.revoke}/revoke`, { body: {} });
          toast('Key revoked');
          panels.keys();
        } catch (e) {
          toast(e.message);
        }
      }),
    );
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

async function newKey() {
  const created = await openDialog({
    title: `Create a ${modeWord()} key`,
    body: `
      <div class="field"><label for="nk-name">Name</label><input id="nk-name" name="name" maxlength="60" placeholder="Production server" required></div>
      <fieldset class="choice"><legend>Type</legend>
        <label><input type="radio" name="kind" value="secret" checked> <span><strong>Secret</strong><br><span class="fine">For your servers: every endpoint, your logs and payments.</span></span></label>
        <label><input type="radio" name="kind" value="publishable"> <span><strong>Publishable</strong><br><span class="fine">For a web page: quotes, building and submitting payments, which the payer signs.</span></span></label>
      </fieldset>
      <div class="field" id="nk-origins-field" hidden><label for="nk-origins">Allowed sites</label><textarea id="nk-origins" name="origins" rows="2" placeholder="https://shop.example"></textarea><span class="hint">Optional. One origin per line; other sites get ORIGIN_NOT_ALLOWED.</span></div>`,
    actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Create key', value: 'ok' }],
    onOpen: (form) =>
      form.querySelectorAll('input[name=kind]').forEach((r) => r.addEventListener('change', () => ($('nk-origins-field').hidden = form.kind.value !== 'publishable'))),
    onAction: (_v, form) => {
      const kind = form.kind.value;
      const origins = kind === 'publishable' ? form.origins.value.split(/[\s,]+/).filter(Boolean) : undefined;
      return capi('/keys', { body: { name: form.name.value.trim() || undefined, mode: state.mode, kind, allowedOrigins: origins?.length ? origins : undefined } });
    },
  });
  if (!created) return;
  await revealKeyDialog(created);
  panels.keys();
}
$('key-new').addEventListener('click', newKey);

// Webhooks

async function eventTypes() {
  state.eventTypes ??= (await capi('/event-types')).data;
  return state.eventTypes;
}

const eventSummary = (events) => (events.includes('*') ? 'All events' : events.length === 1 ? events[0] : `${events.length} events`);

panels.webhooks = async () => {
  const body = $('webhooks-body');
  body.innerHTML = '<p class="muted">Loading…</p>';
  try {
    const { data } = await capi(withMode('/webhooks'));
    if (!data.length) {
      body.innerHTML = emptyState(
        `No ${modeWord()} endpoints`,
        `Add a URL on your server and Pappus will POST events to it, signed with a secret only you and Pappus know. ${state.mode === 'live' ? 'Live endpoints must use https.' : 'For local testing, expose your machine with a tunnel such as ngrok or cloudflared.'}`,
        '<button class="btn small" type="button" data-new-hook>Add endpoint</button>',
      );
      body.querySelector('[data-new-hook]').addEventListener('click', newEndpoint);
      return;
    }
    const rows = data.map(
      (e) => `<tr data-id="${esc(e.id)}">
        <td><span class="mono path">${esc(e.url)}</span>${e.description ? `<span class="sub">${esc(e.description)}</span>` : ''}</td>
        <td>${esc(eventSummary(e.events))}</td>
        <td>${e.enabled ? '<span class="status settles">Enabled</span>' : `<span class="status refused" title="${esc(e.disabledReason ?? '')}">Disabled</span>`}</td>
        <td class="num">${count(e.lastWeek.succeeded)}</td>
        <td class="num">${e.lastWeek.failed ? `<span class="bad">${count(e.lastWeek.failed)}</span>` : '0'}</td>
        <td>${timeCell(e.lastWeek.lastDeliveryAt)}</td></tr>`,
    );
    body.innerHTML = `${table(['Endpoint', 'Listens to', 'State', { label: 'Delivered, 7 d', num: true }, { label: 'Failed, 7 d', num: true }, 'Last delivery'], rows)}${verifySnippet()}`;
    clickableRows(body, showEndpoint);
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

function verifySnippet() {
  const node = `import { verifyWebhook } from '@pappus/sdk';

// Express: keep the raw body, since a re-serialised object will not match the signature.
app.post('/pappus/webhooks', express.raw({ type: 'application/json' }), async (req, res) => {
  const event = await verifyWebhook(req.body, req.get('Pappus-Signature'), process.env.PAPPUS_WEBHOOK_SECRET);
  if (event.type === 'payment.succeeded') await markPaid(event.data.id, event.data.delivered);
  res.sendStatus(200);
});`;
  const python = `from pappus import webhooks

event = webhooks.verify(request.get_data(), request.headers["Pappus-Signature"], os.environ["PAPPUS_WEBHOOK_SECRET"])`;
  return `<section class="home-block" aria-labelledby="verify-h"><h2 id="verify-h">Checking the signature</h2>
    <p class="fine">Every delivery carries <code>Pappus-Signature: t=&lt;unix time&gt;,v1=&lt;HMAC-SHA256 of "t.body"&gt;</code>. Check it against the raw body before you trust an event, and answer 2xx within 10 seconds. <a href="/docs#webhooks">Full guide</a></p>
    <div class="tabs-code"><div class="code-wrap"><pre class="code">${esc(node)}</pre></div><div class="code-wrap"><pre class="code">${esc(python)}</pre></div></div></section>`;
}

async function eventChoices(selected = ['*']) {
  const types = await eventTypes();
  const all = selected.includes('*');
  return `<fieldset class="choice"><legend>Events</legend>
      <label><input type="radio" name="scope" value="all"${all ? ' checked' : ''}> <span>All events, including ones added later</span></label>
      <label><input type="radio" name="scope" value="some"${all ? '' : ' checked'}> <span>Only the ones I choose</span></label>
    </fieldset>
    <div class="event-list" id="event-list"${all ? ' hidden' : ''}>${types
      .map((t) => `<label><input type="checkbox" name="events" value="${esc(t.type)}"${selected.includes(t.type) ? ' checked' : ''}> <span><span class="mono">${esc(t.type)}</span><br><span class="fine">${esc(t.description)}</span></span></label>`)
      .join('')}</div>`;
}

const bindEventChoices = (form) =>
  form.querySelectorAll('input[name=scope]').forEach((r) => r.addEventListener('change', () => ($('event-list').hidden = form.scope.value !== 'some')));

function chosenEvents(form) {
  if (form.scope.value === 'all') return ['*'];
  const picked = [...form.querySelectorAll('input[name=events]:checked')].map((c) => c.value);
  if (!picked.length) throw new Error('Choose at least one event, or listen to all of them.');
  return picked;
}

async function newEndpoint() {
  const created = await openDialog({
    title: `Add a ${modeWord()} endpoint`,
    body: `
      <div class="field"><label for="we-url">Endpoint URL</label><input id="we-url" name="url" type="url" required placeholder="https://api.example.com/pappus/webhooks" spellcheck="false"></div>
      <div class="field"><label for="we-desc">Description</label><input id="we-desc" name="description" maxlength="120" placeholder="Optional, e.g. Order service"></div>
      ${await eventChoices()}`,
    actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Add endpoint', value: 'ok' }],
    onOpen: bindEventChoices,
    onAction: (_v, form) => capi('/webhooks', { body: { url: form.url.value.trim(), description: form.description.value.trim() || undefined, events: chosenEvents(form), mode: state.mode } }),
  });
  if (!created) return;
  await openDialog({
    title: 'Endpoint added',
    body: `<p>Pappus signs each delivery with this secret. Put it in your server's environment, then send a test event from the endpoint's page.</p>
      <div class="reveal"><div class="reveal-row"><code class="mono">${esc(created.secret)}</code>${copyBtn(created.secret, 'Copy', 'Secret copied')}</div></div>
      <p class="fine">You can reveal it again on the endpoint's page.</p>`,
    actions: [{ label: 'Done', value: 'ok' }],
    onAction: () => true,
  });
  await panels.webhooks();
  showEndpoint(created.endpoint.id);
}
$('hook-new').addEventListener('click', newEndpoint);

async function showEndpoint(id) {
  try {
    const [{ data }, deliveries] = await Promise.all([capi(withMode('/webhooks')), capi(`/webhooks/${id}/deliveries?limit=25`)]);
    const e = data.find((x) => x.id === id);
    if (!e) return closeDrawer();
    openDrawer('Webhook endpoint', `
      <p class="mono endpoint-url">${esc(e.url)}</p>
      <p>${e.enabled ? '<span class="status settles">Enabled</span>' : `<span class="status refused">Disabled</span> <span class="fine">${esc(e.disabledReason ?? 'Switched off in the console')}</span>`}</p>
      <dl class="kv">
        <div><dt>Listens to</dt><dd>${e.events.includes('*') ? 'All events' : e.events.map((t) => `<span class="chip mono">${esc(t)}</span>`).join(' ')}</dd></div>
        ${e.description ? `<div><dt>Description</dt><dd>${esc(e.description)}</dd></div>` : ''}
        <div><dt>Signing secret</dt><dd><span class="mono" id="we-secret">whsec_••••••••••••••••</span> <button class="btn quiet small" type="button" id="we-reveal">Reveal</button> <button class="btn quiet small" type="button" id="we-rotate">Rotate</button></dd></div>
        <div><dt>Endpoint id</dt><dd>${mono(e.id)}</dd></div>
      </dl>
      <div class="drawer-actions">
        <button class="btn small" type="button" id="we-test">Send a test event</button>
        <button class="btn quiet small" type="button" id="we-edit">Edit</button>
        <button class="btn quiet small" type="button" id="we-toggle">${e.enabled ? 'Disable' : 'Enable'}</button>
        <button class="btn small danger-quiet" type="button" id="we-delete">Delete</button>
      </div>
      <div id="we-test-result" aria-live="polite"></div>
      <h3>Recent deliveries</h3>
      <div id="we-deliveries">${deliveryRows(deliveries.data)}</div>`);
    const refresh = () => showEndpoint(id);
    bindRetries($('drawer-body'), refresh);
    $('we-reveal').addEventListener('click', async () => {
      const { secret } = await capi(`/webhooks/${id}/secret`);
      $('we-secret').textContent = secret;
      $('we-reveal').outerHTML = copyBtn(secret, 'Copy', 'Secret copied');
    });
    $('we-rotate').addEventListener('click', async () => {
      const ok = await confirmDialog('Rotate the signing secret?', 'Pappus signs with both the old and the new secret for 24 hours, so you can update your server without dropping events.', 'Rotate secret', '');
      if (!ok) return;
      const { secret } = await capi(`/webhooks/${id}/secret`, { body: {} });
      $('we-secret').textContent = secret;
      toast('Secret rotated. The old one works for 24 more hours.');
    });
    $('we-test').addEventListener('click', (ev) =>
      busy(ev.currentTarget, async () => {
        try {
          const d = await capi(`/webhooks/${id}/test`, { body: {} });
          $('we-test-result').innerHTML =
            d.status === 'succeeded'
              ? `<div class="ok-box">Your endpoint answered HTTP ${esc(d.responseStatus)} in ${esc(d.durationMs)} ms.</div>`
              : `<div class="error-box" role="alert">${esc(sentence(d.error ?? 'the delivery failed'))}${d.response ? `<pre class="code json small">${esc(d.response)}</pre>` : ''}</div>`;
          const fresh = await capi(`/webhooks/${id}/deliveries?limit=25`);
          $('we-deliveries').innerHTML = deliveryRows(fresh.data);
          bindRetries($('we-deliveries'), refresh);
          void panels.webhooks();
        } catch (error) {
          $('we-test-result').innerHTML = errorBox(error);
        }
      }),
    );
    $('we-toggle').addEventListener('click', async () => {
      await capi(`/webhooks/${id}`, { body: { enabled: !e.enabled } });
      toast(e.enabled ? 'Endpoint disabled' : 'Endpoint enabled');
      panels.webhooks();
      refresh();
    });
    $('we-edit').addEventListener('click', async () => {
      const saved = await openDialog({
        title: 'Edit endpoint',
        body: `<div class="field"><label for="we-url2">Endpoint URL</label><input id="we-url2" name="url" type="url" required value="${esc(e.url)}" spellcheck="false"></div>
          <div class="field"><label for="we-desc2">Description</label><input id="we-desc2" name="description" maxlength="120" value="${esc(e.description ?? '')}"></div>
          ${await eventChoices(e.events)}`,
        actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Save', value: 'ok' }],
        onOpen: bindEventChoices,
        onAction: (_v, form) => capi(`/webhooks/${id}`, { body: { url: form.url.value.trim(), description: form.description.value.trim(), events: chosenEvents(form) } }),
      });
      if (saved) {
        toast('Endpoint saved');
        panels.webhooks();
        refresh();
      }
    });
    $('we-delete').addEventListener('click', async () => {
      const ok = await confirmDialog('Delete this endpoint?', 'Pappus stops sending events to it, and its delivery history is removed.', 'Delete endpoint');
      if (!ok) return;
      await capi(`/webhooks/${id}`, { method: 'DELETE' });
      closeDrawer();
      toast('Endpoint deleted');
      panels.webhooks();
    });
  } catch (error) {
    openDrawer('Webhook endpoint', errorBox(error));
  }
}

// Settings

panels.settings = async () => {
  const body = $('settings-body');
  try {
    const s = await capi('/session');
    if (!s.signedIn) return void (setSession(null), route());
    setSession(s);
    body.innerHTML = `
      <section class="settings-block" aria-labelledby="ws-h">
        <h2 id="ws-h">Workspace</h2>
        <form class="inline-edit" id="ws-form">
          <label for="ws-name">Name</label>
          <input id="ws-name" name="name" maxlength="60" value="${esc(s.workspace.name)}" required>
          <button class="btn quiet small" type="submit">Save</button>
        </form>
        <p class="fine">Workspace id ${mono(s.workspace.id)}. Created ${esc(stamp(s.workspace.createdAt))}.</p>
      </section>
      <section class="settings-block" aria-labelledby="pk-h">
        <h2 id="pk-h">Passkeys</h2>
        <p class="fine">Any of these signs you in. Keep at least two, on different devices, or a synced one in your password manager.</p>
        <ul class="passkeys">${s.passkeys
          .map(
            (p) => `<li><div><strong>${esc(p.name)}</strong><span class="fine">Added ${esc(ago(p.createdAt).toLowerCase())}, last used ${esc(ago(p.lastUsedAt).toLowerCase())}</span></div>
              <div><button class="btn quiet small" type="button" data-rename="${esc(p.id)}" data-name="${esc(p.name)}">Rename</button>${s.passkeys.length > 1 ? ` <button class="btn small danger-quiet" type="button" data-remove="${esc(p.id)}">Remove</button>` : ''}</div></li>`,
          )
          .join('')}</ul>
        <button class="btn small" type="button" id="pk-add">Add a passkey</button>
        <p class="error" id="pk-error" role="alert"></p>
      </section>
      <section class="settings-block" aria-labelledby="rc-h">
        <h2 id="rc-h">Recovery code</h2>
        <p class="fine">${s.user.hasRecoveryCode ? 'You have a recovery code. Make a new one if you lost it; the old one stops working.' : 'You have no recovery code.'}</p>
        <button class="btn quiet small" type="button" id="rc-new">Make a new recovery code</button>
      </section>
      <section class="settings-block settings-danger" aria-labelledby="dz-h">
        <h2 id="dz-h">Delete workspace</h2>
        <p class="fine">Deletes this workspace, its keys, webhooks, logs and payment records, and your sign-in. Payments already on Stellar stay there. This cannot be undone.</p>
        <button class="btn small danger-quiet" type="button" id="dz-delete">Delete workspace</button>
      </section>`;
    $('ws-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        setSession(await capi('/workspace', { body: { name: $('ws-name').value } }));
        toast('Workspace renamed');
      } catch (error) {
        toast(error.message);
      }
    });
    $('pk-add').addEventListener('click', (ev) =>
      busy(ev.currentTarget, async () => {
        $('pk-error').textContent = '';
        try {
          const options = await capi('/passkeys/options', { body: {} });
          const credential = await createPasskey(options);
          setSession(await capi('/passkeys/verify', { body: { credential } }));
          toast('Passkey added');
          panels.settings();
        } catch (error) {
          $('pk-error').textContent = passkeyError(error);
        }
      }),
    );
    body.querySelectorAll('[data-rename]').forEach((b) =>
      b.addEventListener('click', async () => {
        const saved = await openDialog({
          title: 'Rename passkey',
          body: `<div class="field"><label for="pk-name">Name</label><input id="pk-name" name="name" maxlength="40" value="${esc(b.dataset.name)}" required></div>`,
          actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Save', value: 'ok' }],
          onAction: (_v, form) => capi(`/passkeys/${encodeURIComponent(b.dataset.rename)}`, { body: { name: form.name.value } }),
        });
        if (saved) panels.settings();
      }),
    );
    body.querySelectorAll('[data-remove]').forEach((b) =>
      b.addEventListener('click', async () => {
        const ok = await confirmDialog('Remove this passkey?', 'It will no longer sign in to this workspace. Remove it from the device itself as well.', 'Remove passkey');
        if (!ok) return;
        try {
          await capi(`/passkeys/${encodeURIComponent(b.dataset.remove)}`, { method: 'DELETE' });
          panels.settings();
        } catch (error) {
          toast(error.message);
        }
      }),
    );
    $('rc-new').addEventListener('click', async () => {
      const ok = await confirmDialog('Make a new recovery code?', 'Your current code stops working as soon as the new one is made.', 'Make a new code', '');
      if (!ok) return;
      const { recoveryCode } = await capi('/recovery-code', { body: {} });
      await showRecoveryCode(recoveryCode);
      panels.settings();
    });
    $('dz-delete').addEventListener('click', async () => {
      const done = await openDialog({
        title: 'Delete this workspace?',
        body: `<p>Type <strong>${esc(s.workspace.name)}</strong> to confirm. Its keys stop working at once.</p><div class="field"><label for="dz-confirm">Workspace name</label><input id="dz-confirm" name="confirm" autocomplete="off" required></div>`,
        actions: [{ label: 'Cancel', value: 'cancel', kind: 'quiet' }, { label: 'Delete workspace', value: 'ok', kind: 'danger' }],
        onAction: (_v, form) => capi('/account/delete', { body: { confirm: form.confirm.value } }),
      });
      if (done) {
        setSession(null);
        toast('Workspace deleted');
        location.hash = 'signin';
      }
    });
  } catch (error) {
    body.innerHTML = errorBox(error);
  }
};

// --- Start -----------------------------------------------------------------------------

$('panel').tabIndex = -1;
applyMode();
try {
  const s = await capi('/session');
  setSession(s.signedIn ? s : null);
} catch {
  setSession(null);
}
route();
