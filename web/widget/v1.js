// <pappus-pay>: a guarded stablecoin payment on Stellar, in one tag.
//
//   <script type="module" src="https://pappus.dev/widget/v1.js"></script>
//   <pappus-pay network="testnet" from="USDC" to="ARS" amount="100" destination="G…"></pappus-pay>
//
// The Pappus API quotes the payment against an oracle reference and writes a floor
// into it (destMin). The network refuses to settle below that floor. This element
// never sees a secret key: the wallet signs, and the API only builds and submits.
//
// Add publishable-key="pk_live_…" (or pk_test_…) to raise rate limits and see the
// widget's payments, logs and webhook events in your console. Never put a secret key
// (sk_) here: the element refuses one.
//
// No dependencies and no build step. Server text is always rendered as text.

const VERSION = '1.1.0';
const TAG = 'pappus-pay';
const DEFAULT_BASE = new URL('..', import.meta.url).href;
const ATTRS = ['network', 'from', 'to', 'amount', 'destination', 'memo', 'tolerance-bps', 'api-base', 'publishable-key', 'lock', 'theme', 'mode'];
const EDITABLE = new Set(['from', 'to', 'amount', 'destination', 'memo']);
const NET_LABEL = { testnet: 'Stellar testnet', mainnet: 'Stellar mainnet' };
const QUOTE_DEBOUNCE_MS = 450;
const REFRESH_SHOWN_AT_MS = 20_000;
const MAX_AUTO_REFRESHES = 5;
// Payments built by the API time out 120 s after they are built; leave room for latency.
const TX_WINDOW_MS = 115_000;
const POLL_MS = 4000;

// --- Amounts: decimal strings outside, bigint units of 1e-7 inside ------------

const SCALE = 10_000_000n;

function toUnits(value) {
  const m = /^(-)?(\d*)(?:\.(\d*))?$/.exec(String(value ?? '').trim());
  if (!m || (m[2] === '' && !m[3])) return null;
  const units = BigInt(m[2] || '0') * SCALE + BigInt(`${m[3] ?? ''}0000000`.slice(0, 7));
  return m[1] ? -units : units;
}

const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ',');

/** Format units with grouping, truncated (never rounded up) to `dp` places. */
function formatUnits(units, dp = 2) {
  const neg = units < 0n;
  const u = neg ? -units : units;
  const frac = (u % SCALE).toString().padStart(7, '0').slice(0, dp);
  return `${neg ? '−' : ''}${group((u / SCALE).toString())}${dp ? `.${frac}` : ''}`;
}

/** Money for display: two places, or more for amounts under 0.01. */
function money(value) {
  const u = typeof value === 'bigint' ? value : toUnits(value);
  if (u === null) return '—';
  const abs = u < 0n ? -u : u;
  if (abs !== 0n && abs < 100_000n) return formatUnits(u, 7).replace(/0+$/, '');
  return formatUnits(u, 2);
}

/** Plain decimal string truncated to two places, for amounts the user may send. */
function plain2(units) {
  const s = formatUnits(units, 2).replaceAll(',', '');
  return s.endsWith('.00') ? s.slice(0, -3) : s;
}

function rateText(rate, from, to) {
  const u = toUnits(rate);
  if (u === null || u <= 0n) return '—';
  if (u >= SCALE / 10n) return `1 ${from} = ${formatUnits(u, u >= 10n * SCALE ? 2 : 4)} ${to}`;
  const inverse = (SCALE * SCALE) / u;
  return `1 ${to} = ${formatUnits(inverse, inverse >= 10n * SCALE ? 2 : 4)} ${from}`;
}

function pct(bps) {
  const abs = Math.abs(Number(bps) || 0);
  if (abs >= 9950) return 'over 99%';
  return `${(abs / 100).toFixed(abs < 100 ? 2 : 1)}%`;
}

const tolText = (bps) => `${String(Number((Number(bps) / 100).toFixed(2)))}%`;

/** Parse what a person typed. Accepts 1,000.50 and 12,5; rejects anything ambiguous. */
function parseAmount(raw) {
  let s = String(raw ?? '').trim().replace(/[\s_  ']/g, '');
  if (!s) return { empty: true };
  if (/^\d{1,3}(,\d{3})+(\.\d*)?$/.test(s)) s = s.replaceAll(',', '');
  else if (/^\d+,\d{1,2}$/.test(s)) s = s.replace(',', '.');
  if (s.startsWith('.')) s = `0${s}`;
  if (s.endsWith('.')) s = s.slice(0, -1);
  if (!/^\d+(\.\d+)?$/.test(s)) return { error: 'Enter an amount like 100 or 25.50.' };
  const [int, frac = ''] = s.split('.');
  if (frac.length > 7) return { error: 'Use at most 7 decimal places.' };
  const units = toUnits(s);
  if (units <= 0n) return { error: 'Enter an amount above zero.' };
  return { value: `${BigInt(int)}${frac ? `.${frac}` : ''}`, units };
}

/** Group the integer part of a typed amount, leaving the decimals as typed. */
function prettyAmount(value) {
  const [int, frac] = String(value).split('.');
  return `${group(int)}${frac !== undefined ? `.${frac}` : ''}`;
}

// --- Stellar addresses: base32 with a CRC16-XModem checksum --------------------

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function base32(s) {
  const out = [];
  let bits = 0;
  let value = 0;
  for (const c of s) {
    const i = B32.indexOf(c);
    if (i < 0) return null;
    value = ((value << 5) | i) & 0xffff;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

function crc16(bytes) {
  let crc = 0;
  for (const b of bytes) {
    crc ^= b << 8;
    for (let i = 0; i < 8; i++) crc = crc & 0x8000 ? ((crc << 1) ^ 0x1021) & 0xffff : (crc << 1) & 0xffff;
  }
  return crc;
}

/** A valid G… account, or an M… muxed account when allowed. */
function isAccountId(value, allowMuxed = false) {
  if (typeof value !== 'string') return false;
  const g = value.length === 56 && value[0] === 'G';
  const m = allowMuxed && value.length === 69 && value[0] === 'M';
  if (!g && !m) return false;
  const bytes = base32(value);
  if (!bytes || bytes.length !== (g ? 35 : 43) || bytes[0] !== (g ? 6 << 3 : 12 << 3)) return false;
  const n = bytes.length;
  return crc16(bytes.subarray(0, n - 2)) === (bytes[n - 2] | (bytes[n - 1] << 8));
}

const short = (address) => (address ? `${address.slice(0, 4)}…${address.slice(-4)}` : '');

function safeHttpUrl(value) {
  try {
    const url = new URL(String(value));
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null;
  } catch {
    return null;
  }
}

const sentence = (s) => {
  const t = String(s ?? '').trim();
  if (!t) return '';
  const first = t.charAt(0).toUpperCase() + t.slice(1);
  return /[.!?]$/.test(first) ? first : `${first}.`;
};

// --- API ---------------------------------------------------------------------

class ApiError extends Error {
  constructor(code, message, { requestId = null, details = null, status = 0 } = {}) {
    super(message);
    this.code = code;
    this.requestId = requestId;
    this.details = details;
    this.status = status;
  }
}

async function api(base, path, { method = 'GET', body, signal, timeoutMs = 30_000, key = null } = {}) {
  const ctrl = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    ctrl.abort();
  }, timeoutMs);
  const forward = () => ctrl.abort();
  signal?.addEventListener('abort', forward, { once: true });
  let res;
  try {
    res = await fetch(new URL(path, base), {
      method,
      headers: { ...(body ? { 'content-type': 'application/json' } : {}), ...(key ? { authorization: `Bearer ${key}` } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
      credentials: 'omit',
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw timedOut
      ? new ApiError('TIMEOUT', 'Stellar took too long to answer.')
      : new ApiError('NETWORK_ERROR', 'Couldn’t reach the Pappus API.');
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', forward);
  }
  let data = null;
  try {
    data = await res.json();
  } catch {
    // handled below
  }
  if (!res.ok) {
    const e = data?.error ?? {};
    throw new ApiError(e.code ?? `HTTP_${res.status}`, e.message ?? `The API answered ${res.status}.`, {
      requestId: e.requestId ?? res.headers.get('x-request-id'),
      details: e.details ?? null,
      status: res.status,
    });
  }
  if (!data) throw new ApiError('BAD_RESPONSE', 'The API sent something that isn’t JSON.');
  return data;
}

const pairsCache = new Map();

function loadPairs(base, network, apiKey) {
  const key = `${base}|${network}|${apiKey ?? ''}`;
  if (!pairsCache.has(key)) {
    const pending = api(base, `v1/pairs?network=${encodeURIComponent(network)}`, { key: apiKey }).catch((error) => {
      pairsCache.delete(key);
      throw error;
    });
    pairsCache.set(key, pending);
  }
  return pairsCache.get(key);
}

// --- Wallets: Varial and MetaMask -------------------------------------------------
// Varial (Freighter until 2026-10-29) answers window.postMessage requests. This is the
// protocol the official @stellar/varial-sdk uses (it still sends the FREIGHTER_* names);
// the SDK ships no ES module build, so it is spoken here directly.
// MetaMask, where Stellar is a default network since 2026-10-29, is reached through
// MetaMask's own SEP-43 adapter, loaded from Pappus only when a payer picks it. It signs
// on mainnet only. Pass `signer` to use Stellar Wallets Kit or anything else instead.

class WalletError extends Error {
  constructor(message, { declined = false, code = null } = {}) {
    super(message);
    this.declined = declined;
    this.code = code;
  }
}

const isDecline = (e) => e && (e.code === -4 || /reject|declin|denied|cancel/i.test(String(e.message ?? e)));

const MAINNET_PASSPHRASE = 'Public Global Stellar Network ; September 2015';

const varial = {
  kind: 'varial',
  name: 'Varial',
  present: null,

  request(type, payload = {}, timeoutMs = 0) {
    return new Promise((resolve) => {
      let origin;
      try {
        origin = window.location.origin;
      } catch {
        origin = 'null';
      }
      if (!origin || origin === 'null') return resolve(null);
      const messageId = Date.now() + Math.random();
      let timer = 0;
      const done = (value) => {
        clearTimeout(timer);
        window.removeEventListener('message', onMessage);
        resolve(value);
      };
      const onMessage = (event) => {
        const d = event.data;
        if (event.source !== window || !d || d.source !== 'FREIGHTER_EXTERNAL_MSG_RESPONSE') return;
        if (d.messagedId === messageId || d.messageId === messageId) done(d);
      };
      window.addEventListener('message', onMessage);
      if (timeoutMs) timer = setTimeout(() => done(null), timeoutMs);
      try {
        window.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_REQUEST', messageId, type, ...payload }, origin);
      } catch {
        done(null);
      }
    });
  },

  /** Is the extension installed? A yes is remembered; a no is asked again next time. */
  async available() {
    if (this.present) return true;
    if (window.freighter === true) return (this.present = true);
    const r = await this.request('REQUEST_CONNECTION_STATUS', {}, 2000);
    this.present = Boolean(r?.isConnected) || null;
    return Boolean(this.present);
  },

  /** The address, if this site was allowed before. Never opens a prompt. */
  async knownAddress() {
    if (!this._known) {
      this._known = (async () => {
        if (!(await this.available())) return '';
        const r = await this.request('REQUEST_PUBLIC_KEY', {}, 2000);
        return !r || r.apiError ? '' : String(r.publicKey || '');
      })();
    }
    return this._known;
  },

  async requestAccess() {
    const r = await this.request('REQUEST_ACCESS', {}, 300_000);
    if (!r) throw new WalletError('Varial didn’t answer.');
    if (r.apiError) throw new WalletError(r.apiError.message ?? 'Varial refused.', { declined: isDecline(r.apiError), code: r.apiError.code });
    if (!isAccountId(r.publicKey)) throw new WalletError('Varial didn’t share an address.');
    this._known = Promise.resolve(r.publicKey);
    return r.publicKey;
  },

  async networkPassphrase() {
    const r = await this.request('REQUEST_NETWORK_DETAILS', {}, 3000);
    return r?.networkDetails ? { name: r.networkDetails.network, passphrase: r.networkDetails.networkPassphrase } : null;
  },

  async sign(xdr, { networkPassphrase, address }) {
    const r = await this.request('SUBMIT_TRANSACTION', { transactionXdr: xdr, networkPassphrase, accountToSign: address }, 600_000);
    if (!r) throw new WalletError('Varial didn’t answer.');
    if (r.apiError) throw new WalletError(r.apiError.message ?? 'Varial refused.', { declined: isDecline(r.apiError), code: r.apiError.code });
    if (!r.signedTransaction) throw new WalletError('Varial didn’t return a signed transaction.');
    return r.signedTransaction;
  },
};

const metamask = {
  kind: 'metamask',
  name: 'MetaMask',
  present: null,
  _adapter: null,

  /** MetaMask announces itself to the page (EIP-6963); nothing is asked of the payer. */
  async available() {
    if (this.present !== null) return this.present;
    try {
      const { isMetamaskInstalled } = await import(new URL('vendor/@metamask/multichain-api-client/dist/index.mjs', DEFAULT_BASE).href);
      this.present = await isMetamaskInstalled({ timeout: 1500 });
    } catch {
      this.present = false;
    }
    return this.present;
  },

  async adapter() {
    if (!this._adapter) {
      const { MetaMaskStellarAdapter } = await import(new URL('vendor/@metamask/connect-stellar/dist/adapter.mjs', DEFAULT_BASE).href);
      this._adapter = new MetaMaskStellarAdapter();
    }
    return this._adapter;
  },

  async requestAccess() {
    const { address, error } = await (await this.adapter()).requestAccess();
    if (error) throw new WalletError(error.message || 'MetaMask refused.', { declined: isDecline(error), code: error.code ?? null });
    if (!isAccountId(address)) throw new WalletError('MetaMask didn’t share a Stellar address.');
    return address;
  },

  /** MetaMask's Stellar network is always mainnet. */
  async networkPassphrase() {
    return { name: 'PUBLIC', passphrase: MAINNET_PASSPHRASE };
  },

  async sign(xdr, { networkPassphrase, address }) {
    if (networkPassphrase !== MAINNET_PASSPHRASE) throw new WalletError('MetaMask signs on Stellar mainnet only.');
    const { signedTxXdr, error } = await (await this.adapter()).signTransaction(xdr, { networkPassphrase, address });
    if (error) throw new WalletError(error.message || 'MetaMask refused.', { declined: isDecline(error), code: error.code ?? null });
    if (!signedTxXdr) throw new WalletError('MetaMask didn’t return a signed transaction.');
    return signedTxXdr;
  },
};

const WALLETS = { varial, metamask };

// --- Markup --------------------------------------------------------------------

const ICONS = {
  check: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M5 10.4l3.3 3.2L15 6.9" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  refused: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.2" fill="none" stroke="currentColor" stroke-width="1.8"/><path d="M5 15 15 5" stroke="currentColor" stroke-width="1.8"/></svg>',
  alert: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 3.3 17.3 16H2.7z" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"/><path d="M10 8.3v3.4" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="13.9" r="1" fill="currentColor"/></svg>',
  info: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7.2" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10 9v4.6" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/><circle cx="10" cy="6.4" r="1" fill="currentColor"/></svg>',
  spin: '<svg class="spin" viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="10" r="7" fill="none" stroke="currentColor" stroke-opacity=".22" stroke-width="2"/><path d="M10 3a7 7 0 0 1 7 7" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  cross: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M6.5 6.5l7 7m0-7-7 7" stroke="currentColor" stroke-width="2" stroke-linecap="round"/></svg>',
  out: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M6.5 3.5h-3v9h9v-3M9.5 3.5h3v3M12.3 3.7 7.5 8.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  chevron: '<svg viewBox="0 0 16 16" aria-hidden="true"><path d="M4.5 6.5 8 10l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  seed: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M10 18V8.5M10 8.5 4.6 4.2M10 8.5l-2.4-6M10 8.5 10 2M10 8.5l2.4-6.5M10 8.5l5.4-4.3" fill="none" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/><ellipse cx="10" cy="15.6" rx="1.5" ry="2.6" fill="currentColor"/></svg>',
};

function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = ICONS[name];
  return t.content.firstChild;
}

/** Create an element. Strings become text nodes, never markup. */
function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (value === null || value === undefined || value === false) continue;
    if (key === 'class') el.className = value;
    else if (key === 'text') el.textContent = value;
    else if (key.startsWith('on') && typeof value === 'function') el.addEventListener(key.slice(2), value);
    else el.setAttribute(key, value === true ? '' : String(value));
  }
  for (const child of children.flat()) if (child !== null && child !== undefined && child !== false) el.append(child);
  return el;
}

/**
 * Numbers with tabular digits but proportional separators: some fonts (Schibsted
 * Grotesk among them) make , . : tabular too, which reads as "1 , 000".
 */
function num(text) {
  const wrap = h('span', { class: 'n' });
  for (const part of String(text).split(/([,.:])/)) {
    if (!part) continue;
    wrap.append(/^[,.:]$/.test(part) ? h('span', { class: 'p', text: part }) : part);
  }
  return wrap;
}

const DARK = `
  --_bg-d: #151a20;
  --_text-d: #f4f7fa;
  --_success-d: #5fd3b8;
  --_danger-d: #ff9d94;
  --_raised-mix: 11%;
  --_shadow-d: 0 0 0 1px rgb(255 255 255 / 0.09), 0 30px 60px -30px rgb(0 0 0 / 0.85);
  --_focus: var(--pappus-color-focus, var(--_primary));
  color-scheme: dark;`;

const CSS = `
:host {
  --_bg-d: #ffffff;
  --_text-d: #111519;
  --_success-d: #008773;
  --_danger-d: #ba2525;
  --_raised-mix: 0%;
  --_shadow-d: 0 0 0 1px rgb(17 21 25 / 0.07), 0 1px 2px rgb(17 21 25 / 0.05), 0 24px 48px -26px rgb(17 21 25 / 0.32);
  --_primary: var(--pappus-color-primary, #0058b2);
  --_on-primary: var(--pappus-color-on-primary, #ffffff);
  --_bg: var(--pappus-color-background, var(--_bg-d));
  --_text: var(--pappus-color-text, var(--_text-d));
  --_success: var(--pappus-color-success, var(--_success-d));
  --_danger: var(--pappus-color-danger, var(--_danger-d));
  --_radius: var(--pappus-border-radius, 22px);
  --_inner: calc(var(--_radius) * 0.64);
  --_muted: color-mix(in srgb, var(--_text) 66%, var(--_bg));
  --_surface: color-mix(in srgb, var(--_text) 5%, var(--_bg));
  --_raised: color-mix(in srgb, var(--_text) var(--_raised-mix), var(--_bg));
  --_rule: color-mix(in srgb, var(--_text) 13%, var(--_bg));
  --_success-wash: color-mix(in srgb, var(--_success) 11%, var(--_bg));
  --_danger-wash: color-mix(in srgb, var(--_danger) 10%, var(--_bg));
  --_focus: var(--pappus-color-focus, var(--_text));
  --_mono: var(--pappus-font-mono, ui-monospace, 'SF Mono', Menlo, Consolas, monospace);
  display: block;
  max-width: 460px;
  color: var(--_text);
  font-family: var(--pappus-font-family, inherit);
  font-size: var(--pappus-font-size, 1rem);
  line-height: 1.5;
  text-align: start;
  color-scheme: light;
  -webkit-font-smoothing: antialiased;
}
:host([theme='dark']) {${DARK}
}
@media (prefers-color-scheme: dark) {
  :host([theme='auto']) {${DARK}
  }
}
:host([hidden]) { display: none; }
*, *::before, *::after { box-sizing: border-box; }
[hidden] { display: none !important; }
button, input, select, textarea, output { font: inherit; color: inherit; letter-spacing: inherit; }
p { margin: 0; }
svg { width: 1.15em; height: 1.15em; flex: none; }
:focus-visible { outline: 2px solid var(--_focus); outline-offset: 2px; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
.mono { font-family: var(--_mono); font-size: 0.86em; }

.card {
  container-type: inline-size;
  position: relative;
  margin: 0;
  padding: 0.75em;
  background: var(--_bg);
  border-radius: var(--_radius);
  box-shadow: var(--pappus-card-shadow, var(--_shadow-d));
}

/* Receive currency: a pill segmented control */
.tabs {
  display: grid;
  grid-auto-flow: column;
  grid-auto-columns: minmax(0, 1fr);
  gap: 0.25em;
  margin-bottom: 0.25em;
  padding: 0.25em;
  border-radius: 999px;
  background: var(--_surface);
}
.tab {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.4em;
  min-width: 0;
  min-height: 44px;
  padding: 0 0.5em;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--_muted);
  font-size: 0.9375em;
  font-weight: 500;
  cursor: pointer;
  transition: background-color 0.15s, color 0.15s, box-shadow 0.15s;
}
.tab .dot { width: 0.8em; height: 0.8em; }
.tab:hover { color: var(--_text); }
.tab[aria-pressed='true'] {
  background: var(--_raised);
  color: var(--_text);
  box-shadow: 0 1px 2px rgb(17 21 25 / 0.12), 0 0 0 1px var(--_rule);
}
.tab:disabled { cursor: not-allowed; }

/* Amount rows */
.row { position: relative; padding: 1em 1em 0.95em; border-radius: var(--_inner); }
.row.receive { margin-top: 0.25em; background: var(--_surface); overflow: hidden; }
.row.send:focus-within { box-shadow: inset 0 0 0 2px var(--_focus); }
.label { display: block; color: var(--_muted); font-size: 0.9375em; }
.line { display: flex; align-items: center; justify-content: space-between; gap: 0.75em; margin-top: 0.3em; }
.big {
  display: block;
  flex: 1;
  min-width: 0;
  width: 100%;
  margin: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--_text);
  font-weight: 500;
  font-size: clamp(1.3em, min(9.5cqi, calc((100cqi - 10em) / (var(--chars, 8) * 0.62))), 2.75em);
  line-height: 1.15;
  letter-spacing: -0.04em;
  overflow-wrap: anywhere;
}
.n { font-variant-numeric: tabular-nums; }
.n .p { font-variant-numeric: normal; font-feature-settings: 'tnum' 0; }
input.big { outline: none; }
input.big::placeholder { color: color-mix(in srgb, var(--_text) 30%, var(--_bg)); }
input.big:disabled { color: var(--_text); -webkit-text-fill-color: var(--_text); opacity: 1; }
.big.dim { color: color-mix(in srgb, var(--_text) 40%, var(--_bg)); }
.receive.refused .big { color: var(--_danger); }
.coin {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 0.45em;
  flex: none;
  padding: 0.45em 0.85em 0.45em 0.5em;
  border-radius: 999px;
  background: var(--_raised);
  box-shadow: 0 0 0 1px var(--_rule);
  font-size: 0.9375em;
  font-weight: 600;
  white-space: nowrap;
}
.coin.pick { min-height: 44px; padding-right: 0.6em; cursor: pointer; }
.coin.pick:focus-within { box-shadow: 0 0 0 2px var(--_focus); }
.coin select {
  appearance: none;
  border: 0;
  margin: 0;
  padding: 0 1.2em 0 0;
  background: transparent;
  font-weight: 600;
  cursor: pointer;
  outline: none;
}
.coin.pick svg { position: absolute; right: 0.55em; pointer-events: none; color: var(--_muted); }
.dot {
  width: 1.15em;
  height: 1.15em;
  flex: none;
  border-radius: 50%;
  background: color-mix(in srgb, var(--_text) 35%, var(--_bg));
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 0.08);
}
.dot[data-coin='USDC'] { background: #2775ca; }
.dot[data-coin='EURC'] { background: #1d4fa3; }
.dot[data-coin='ARS'] { background: linear-gradient(#74acdf 0 33%, #fff 33% 67%, #74acdf 67%); }
.dot[data-coin='PEN'] { background: linear-gradient(90deg, #d91023 0 33%, #fff 33% 67%, #d91023 67%); }
.dot[data-coin='NGNC'] { background: linear-gradient(90deg, #008751 0 33%, #fff 33% 67%, #008751 67%); }
.msg { margin-top: 0.4em; color: var(--_danger); font-size: 0.8125em; font-weight: 500; }
.change { display: flex; gap: 0.4em; align-items: flex-start; margin-top: 0.55em; font-size: 0.8125em; font-weight: 500; }
.change:empty { display: none; }
.change svg { margin-top: 0.1em; color: var(--_muted); }

/* How long the floor is held: a thin bar that empties */
.hold { position: absolute; left: 0; right: 0; bottom: 0; height: 3px; background: color-mix(in srgb, var(--_primary) 22%, transparent); }
.hold span { display: block; height: 100%; background: var(--_primary); transform-origin: left; transform: scaleX(var(--left, 1)); transition: transform 1s linear; }

/* Facts */
.facts { display: grid; gap: 0.55em; margin: 0; padding: 0.85em 1em 0.3em; font-size: 0.9375em; }
.facts > div { display: flex; justify-content: space-between; align-items: baseline; gap: 1em; }
.facts dt { flex: none; color: var(--_muted); }
.facts dd { min-width: 0; margin: 0 0 0 auto; text-align: end; font-weight: 500; }
.facts small, .sub { display: block; color: var(--_muted); font-size: 0.866em; font-weight: 400; }
.facts.busy dd { opacity: 0.5; }

/* Fields */
.field { display: grid; gap: 0.35em; padding: 0.7em 1em 0.1em; }
.input {
  width: 100%;
  min-height: 44px;
  padding: 0.55em 0.8em;
  border: 1px solid var(--_rule);
  border-radius: calc(var(--_radius) * 0.5);
  background: var(--_raised);
  color: var(--_text);
}
.input.mono { font-family: var(--_mono); font-size: 0.875em; }
.input:focus { outline: 2px solid var(--_focus); outline-offset: 0; border-color: transparent; }
.input[aria-invalid='true'] { border-color: var(--_danger); }
.input:disabled { opacity: 0.7; }
.fixed { display: grid; gap: 0.1em; }
.fixed .value { font-family: var(--_mono); font-size: 0.8125em; overflow-wrap: anywhere; }

/* Buttons */
.primary, .secondary, .solid {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 0.5em;
  min-height: 48px;
  padding: 0.7em 1.4em;
  border: 0;
  border-radius: 999px;
  font-weight: 600;
  text-decoration: none;
  text-align: center;
  cursor: pointer;
  transition: filter 0.15s, transform 0.15s, background-color 0.15s;
}
.primary { width: 100%; min-height: 52px; background: var(--_primary); color: var(--_on-primary); }
.primary:hover:not(:disabled) { filter: brightness(1.05) saturate(1.05); }
.primary:active:not(:disabled), .secondary:active:not(:disabled), .solid:active:not(:disabled) { transform: translateY(1px); }
.secondary { background: transparent; color: var(--_text); box-shadow: inset 0 0 0 1px var(--_rule); }
.secondary:hover { box-shadow: inset 0 0 0 1px var(--_text); }
.solid { min-height: 44px; padding: 0.55em 1.1em; background: var(--_text); color: var(--_bg); font-size: 0.9375em; }
button:disabled { opacity: 0.45; cursor: not-allowed; }
.link {
  display: inline-flex;
  align-items: center;
  gap: 0.35em;
  min-height: 44px;
  padding: 0 0.2em;
  border: 0;
  background: none;
  color: var(--_muted);
  font-size: 0.875em;
  font-weight: 500;
  text-decoration: underline;
  text-decoration-thickness: 1px;
  text-underline-offset: 0.2em;
  cursor: pointer;
}
.link:hover { color: var(--_text); }

/* Verdict */
.verdict {
  display: grid;
  grid-template-columns: auto minmax(0, 1fr);
  gap: 0.15em 0.6em;
  margin: 0.8em 0.25em 0;
  padding: 0.8em 1em;
  border-radius: var(--_inner);
  background: var(--_surface);
  font-size: 0.9375em;
}
.verdict:empty { display: none; }
.verdict > svg { margin-top: 0.15em; }
.verdict .title { font-weight: 600; }
.verdict .body { grid-column: 2; color: var(--_muted); }
.verdict .act { grid-column: 2; margin-top: 0.55em; }
.verdict.ok { background: var(--_success-wash); }
.verdict.ok > svg, .verdict.ok .title { color: var(--_success); }
.verdict.bad { background: var(--_danger-wash); }
.verdict.bad > svg, .verdict.bad .title { color: var(--_danger); }
.verdict.plain { grid-template-columns: minmax(0, 1fr); color: var(--_muted); }
.verdict.plain .body { grid-column: 1; }

/* Countdown */
.timerline {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75em;
  min-height: 44px;
  padding: 0 0.25em 0 1.25em;
  color: var(--_muted);
  font-size: 0.8125em;
}
.timerline .link { font-size: 1em; color: var(--_text); }

/* Actions */
.actions { display: grid; gap: 0.5em; margin-top: 0.75em; }
.actions:empty { display: none; }
.actions .note { padding: 0 1em; color: var(--_muted); font-size: 0.875em; }
.actions .why { padding: 0 1em; color: var(--_muted); font-size: 0.8125em; text-align: center; }
.split { display: flex; flex-wrap: wrap; justify-content: center; gap: 0.25em 1em; }
.handoff { display: grid; gap: 0.6em; padding: 0.9em 1em 1em; border-radius: var(--_inner); background: var(--_surface); }
.handoff .note { padding: 0; }
.handoff textarea {
  width: 100%;
  min-height: 5.5em;
  padding: 0.6em 0.75em;
  border: 1px solid var(--_rule);
  border-radius: calc(var(--_radius) * 0.45);
  background: var(--_raised);
  color: var(--_text);
  font-family: var(--_mono);
  font-size: 0.75em;
  line-height: 1.45;
  resize: vertical;
  overflow-wrap: anywhere;
}
.buttons { display: grid; grid-template-columns: 1fr 1fr; gap: 0.5em; }
.buttons .primary { min-height: 48px; }
.copied { color: var(--_success); font-size: 0.8125em; font-weight: 500; }

/* Status timeline */
.timeline:focus { outline: none; }
.timeline { list-style: none; margin: 0.8em 0.25em 0; padding: 0.35em 1em; border-radius: var(--_inner); background: var(--_surface); }
.step { position: relative; display: grid; grid-template-columns: 1.5em minmax(0, 1fr); gap: 0.75em; padding: 0.6em 0; }
.step:not(:last-child)::after {
  content: '';
  position: absolute;
  left: calc(0.75em - 1px);
  top: calc(0.6em + 1.6em);
  bottom: -0.45em;
  width: 2px;
  border-radius: 2px;
  background: var(--_rule);
}
.step.done:not(:last-child)::after { background: var(--_success); }
.mark { display: grid; place-items: center; width: 1.5em; height: 1.5em; margin-top: 0.05em; border-radius: 50%; box-shadow: inset 0 0 0 1.5px var(--_rule); color: var(--_muted); }
.mark svg { width: 1em; height: 1em; }
.done .mark { background: var(--_success); box-shadow: none; color: var(--_bg); }
.active .mark { box-shadow: none; color: var(--_text); }
.active .mark svg { width: 1.5em; height: 1.5em; }
.refused .mark { background: var(--_danger); box-shadow: none; color: var(--_bg); }
.step .what { font-weight: 600; }
.todo .what { color: var(--_muted); font-weight: 500; }
.refused .what { color: var(--_danger); }
.step .sub a { color: var(--_text); font-weight: 500; }
.step .sub a svg { width: 0.95em; height: 0.95em; margin-left: 0.25em; vertical-align: -0.12em; }

/* Footer */
.foot {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 0 0.75em;
  margin-top: 0.5em;
  padding: 0 0.5em 0 1em;
  color: var(--_muted);
  font-size: 0.8125em;
}
.foot .who { display: inline-flex; align-items: center; gap: 0.4em; min-height: 44px; }
.foot .who .link { font-size: 1em; }
.brand { display: inline-flex; align-items: center; gap: 0.3em; min-height: 44px; margin-left: auto; color: var(--_muted); text-decoration: none; }
.brand:hover { color: var(--_text); text-decoration: underline; text-underline-offset: 0.2em; }
.fine { flex-basis: 100%; padding-bottom: 0.5em; }

.spin { animation: pappus-spin 0.9s linear infinite; transform-origin: 50% 50%; }
@keyframes pappus-spin { to { transform: rotate(360deg); } }

@container (max-width: 360px) {
  .card { padding: 0.5em; }
  .row { padding: 0.85em 0.8em; }
  .facts, .field { padding-left: 0.8em; padding-right: 0.8em; }
  .coin { padding: 0.35em 0.65em 0.35em 0.4em; font-size: 0.875em; }
  .tab { font-size: 0.875em; padding: 0 0.25em; }
  .tab .dot { display: none; }
  .facts > div { flex-wrap: wrap; gap: 0 1em; }
  .buttons { grid-template-columns: 1fr; }
}
@media (prefers-reduced-motion: reduce) {
  .spin { animation: none; }
  .hold span, .tab, .primary, .secondary, .solid { transition: none; }
}
@media (forced-colors: active) {
  .tab[aria-pressed='true'] { outline: 2px solid CanvasText; }
  .hold span { background: Highlight; }
}
`;

const TEMPLATE = `
<form class="card" part="card" novalidate aria-label="Guarded payment">
  <div class="tabs" id="tabs" part="tabs" role="group" aria-label="They receive" hidden></div>
  <div class="row send" part="send-row">
    <label class="label" for="amount">You send</label>
    <div class="line">
      <input class="big" id="amount" part="amount-input" inputmode="decimal" autocomplete="off" autocorrect="off" spellcheck="false" placeholder="0" aria-describedby="amount-msg">
      <span class="coin" id="from-chip" part="coin"><span class="dot"></span><span class="code"></span></span>
      <label class="coin pick" id="from-pick" part="coin" hidden><span class="dot"></span><span class="sr-only">Currency you send</span><select id="from"></select></label>
    </div>
    <p class="msg" id="amount-msg" hidden></p>
  </div>
  <div class="row receive" id="receive" part="receive-row">
    <span class="label" id="floor-label">They receive at least</span>
    <div class="line">
      <output class="big" id="floor" part="floor" aria-labelledby="floor-label" aria-live="off">—</output>
      <span class="coin" id="to-chip" part="coin"><span class="dot"></span><span class="code"></span></span>
    </div>
    <p class="change" id="change" part="change" aria-live="polite"></p>
    <span class="hold" id="hold" part="hold-bar" aria-hidden="true" hidden><span></span></span>
  </div>
  <dl class="facts" id="facts" part="facts">
    <div><dt>Best route now</dt><dd id="best">—</dd></div>
    <div><dt>Reference rate</dt><dd id="ref">—</dd></div>
    <div><dt>Guard floor</dt><dd id="tol">—</dd></div>
    <div id="fee-row" hidden><dt>Fee</dt><dd id="fee"></dd></div>
  </dl>
  <div class="field" id="dest-field" part="destination">
    <label class="label" for="dest">Recipient’s Stellar address</label>
    <input class="input mono" id="dest" part="input" autocomplete="off" autocorrect="off" autocapitalize="characters" spellcheck="false" placeholder="G…" aria-describedby="dest-msg">
    <div class="fixed" id="dest-fixed" hidden><span class="label">To</span><span class="value" id="dest-value"></span></div>
    <p class="msg" id="dest-msg" hidden></p>
    <div id="memo-box">
      <button type="button" class="link" id="memo-toggle" aria-expanded="false" aria-controls="memo-wrap">Add a memo</button>
      <div class="field" id="memo-wrap" style="padding:0.25em 0 0" hidden>
        <label class="label" for="memo">Memo (optional)</label>
        <input class="input" id="memo" part="input" maxlength="28" autocomplete="off" aria-describedby="memo-msg">
        <p class="msg" id="memo-msg" hidden></p>
      </div>
      <div class="fixed" id="memo-fixed" hidden><span class="label">Memo</span><span class="value" id="memo-value"></span></div>
    </div>
  </div>
  <div class="verdict" id="verdict" part="verdict" role="status" aria-live="polite" aria-atomic="true"></div>
  <ol class="timeline" id="timeline" part="timeline" aria-label="Payment status" tabindex="-1" hidden></ol>
  <div class="timerline" id="timerline" part="timer-row" hidden>
    <span id="timer" part="timer" role="timer" aria-live="off"></span>
    <button type="button" class="link" id="refresh" part="refresh-button" hidden>Refresh quote</button>
  </div>
  <div class="actions" id="actions" part="actions"></div>
  <p class="sr-only" id="announce" aria-live="polite"></p>
  <div class="foot" part="footer">
    <span class="who" id="who"></span>
    <a class="brand" id="brand" target="_blank" rel="noopener"></a>
    <p class="fine" id="fine" hidden></p>
  </div>
</form>`;

// --- The element -----------------------------------------------------------------

const camel = (name) => name.replace(/-(\w)/g, (_, c) => c.toUpperCase());

export class PappusPay extends HTMLElement {
  static observedAttributes = ATTRS;
  static version = VERSION;

  constructor() {
    super();
    this._root = this.attachShadow({ mode: 'open' });
    this._root.innerHTML = `<style>${CSS}</style>${TEMPLATE}`;
    this._signer = null;
    this._appearance = null;
    this._values = { from: '', to: '', amount: '', destination: '', memo: '' };
    this._host = {};
    this._s = {
      pairs: null,
      quote: null,
      quoteKey: '',
      pendingKey: '',
      loading: false,
      quoteError: null,
      change: null,
      expiresAt: 0,
      lockMs: 60_000,
      autoRefreshes: 0,
      phase: 'quote',
      flow: null,
      wallet: null,
      connect: 'idle',
      notice: null,
      amountMsg: '',
      destMsg: '',
      memoMsg: '',
      sourceMsg: '',
      source: '',
      memoOpen: false,
    };
    this._actionsKey = '';
    this._bindStatic();
  }

  // --- Lifecycle ---------------------------------------------------------------

  connectedCallback() {
    for (const prop of ['signer', 'appearance']) {
      if (Object.prototype.hasOwnProperty.call(this, prop)) {
        const value = this[prop];
        delete this[prop];
        this[prop] = value;
      }
    }
    for (const name of EDITABLE) {
      const value = this.getAttribute(name);
      this._host[name] = value;
      this._values[name] = value ?? '';
    }
    this._connected = true;
    this._normalizePair();
    this._syncInputs();
    this._render();
    this._ticker = setInterval(() => this._tick(), 1000);
    this._onVisible = () => {
      if (!document.hidden && this._s.phase === 'quote' && this._s.quote?.verdict === 'ok' && Date.now() >= this._s.expiresAt) this._refreshExpired();
    };
    document.addEventListener('visibilitychange', this._onVisible);
    this._boot();
    if (!this._readyFired) {
      this._readyFired = true;
      // A task later, so listeners added by scripts that run after this one still hear it.
      setTimeout(() => this._emit('pappus:ready', { version: VERSION, network: this._network() }), 0);
    }
  }

  disconnectedCallback() {
    this._connected = false;
    clearInterval(this._ticker);
    clearTimeout(this._debounce);
    this._quoteCtrl?.abort();
    this._stopWatching();
    document.removeEventListener('visibilitychange', this._onVisible);
  }

  attributeChangedCallback(name, oldValue, value) {
    if (this._reflecting || oldValue === value) return;
    if (EDITABLE.has(name)) {
      this._host[name] = value;
      this._values[name] = value ?? '';
    }
    if (!this._connected) return;
    (this._changed ??= new Set()).add(name);
    if (this._changed.size === 1) queueMicrotask(() => this._applyAttributeChanges());
  }

  _applyAttributeChanges() {
    const changed = this._changed ?? new Set();
    this._changed = null;
    if (!this._connected) return;
    this._syncInputs();
    if (changed.has('network') || changed.has('api-base') || changed.has('publishable-key')) {
      this._cancelFlow();
      this._s.pairs = null;
      this._s.quote = null;
      this._boot();
      return;
    }
    if (['from', 'to'].some((n) => changed.has(n))) this._normalizePair();
    if (['from', 'to', 'amount', 'tolerance-bps'].some((n) => changed.has(n)) && this._s.phase === 'quote') this._quoteNow();
    this._render();
  }

  async _boot() {
    const network = this._network();
    const base = this._base();
    try {
      const pairs = await loadPairs(base, network, this._key());
      if (network !== this._network() || base !== this._base()) return;
      this._s.pairs = pairs;
    } catch {
      this._s.pairs = null; // quotes still work without the list
    }
    this._normalizePair();
    this._syncInputs();
    this._render();
    this._quoteNow();
    this._restoreWallet();
  }

  // --- Public API --------------------------------------------------------------

  get signer() {
    return this._signer;
  }

  set signer(value) {
    this._signer = value && typeof value.signTransaction === 'function' ? value : null;
    if (this._signer) this._s.wallet = { kind: 'signer', address: null, name: this._signer.name || 'your wallet' };
    else if (this._s.wallet?.kind === 'signer') this._s.wallet = null;
    if (this._connected) this._render();
  }

  get appearance() {
    return this._appearance;
  }

  set appearance(value) {
    this._appearance = value ?? null;
    const map = {
      colorPrimary: '--pappus-color-primary',
      colorOnPrimary: '--pappus-color-on-primary',
      colorBackground: '--pappus-color-background',
      colorText: '--pappus-color-text',
      colorSuccess: '--pappus-color-success',
      colorDanger: '--pappus-color-danger',
      fontFamily: '--pappus-font-family',
      borderRadius: '--pappus-border-radius',
    };
    for (const [key, prop] of Object.entries(map)) {
      let v = value?.[key];
      if (typeof v === 'number' && key === 'borderRadius') v = `${v}px`;
      if (v === undefined || v === null || v === '') this.style.removeProperty(prop);
      else this.style.setProperty(prop, String(v));
    }
  }

  /** Ask for a new quote with the current inputs. Resolves to the quote, or null. */
  refreshQuote() {
    if (this._s.phase !== 'quote') return Promise.resolve(null);
    this._s.notice = null;
    return this._quoteNow();
  }

  /** Clear the payment and go back to the inputs the page set. */
  reset() {
    this._cancelFlow();
    this._s.notice = null;
    this._s.change = null;
    this._s.amountMsg = this._s.destMsg = this._s.memoMsg = this._s.sourceMsg = '';
    for (const name of EDITABLE) {
      this._values[name] = this._host[name] ?? '';
      this._reflect(name, this._host[name] ?? null);
    }
    this._normalizePair();
    this._syncInputs();
    this._render();
    return this._quoteNow();
  }

  // --- Configuration ------------------------------------------------------------

  _network() {
    const attr = this.getAttribute('network');
    if (attr === 'testnet' || attr === 'mainnet') return attr;
    // Without a network attribute, a test key means testnet; otherwise mainnet.
    return this._key()?.startsWith('pk_test_') ? 'testnet' : 'mainnet';
  }

  /** The publishable key, if a valid one is set. A secret key is refused, never sent. */
  _key() {
    const raw = (this.getAttribute('publishable-key') ?? '').trim();
    if (!raw) return null;
    if (/^pk_(test|live)_[A-Za-z0-9]{32}$/.test(raw)) return raw;
    if (raw.startsWith('sk_') && !this._warnedSecret) {
      this._warnedSecret = true;
      console.error('<pappus-pay>: publishable-key holds a secret key (sk_). It was not sent. Revoke it in the Pappus console now, since it is visible in this page, and use a pk_ key here.');
    }
    return null;
  }

  _base() {
    const raw = this.getAttribute('api-base');
    if (!raw) return DEFAULT_BASE;
    try {
      const url = new URL(raw, document.baseURI);
      if (!url.pathname.endsWith('/')) url.pathname += '/';
      return url.href;
    } catch {
      return DEFAULT_BASE;
    }
  }

  _locked(field) {
    const list = (this.getAttribute('lock') ?? '').toLowerCase().split(/[\s,]+/).filter(Boolean);
    // A field can only be locked to a value the page provided.
    return list.includes(field) && Boolean(this._host[field]);
  }

  _mode() {
    const mode = this.getAttribute('mode');
    if (mode === 'quote-only') return 'quote-only';
    if (this._signer || this._s.wallet) return 'pay';
    return 'connect';
  }

  _tolerance() {
    const raw = this.getAttribute('tolerance-bps');
    if (raw === null || raw.trim() === '') return undefined;
    const n = Number(raw);
    return Number.isInteger(n) ? n : raw;
  }

  _coins() {
    return this._s.pairs?.stablecoins ?? [];
  }

  _fromOptions() {
    const pairs = this._s.pairs?.pairs;
    return pairs ? [...new Set(pairs.map((p) => p.from))] : [];
  }

  _toOptions(from = this._values.from) {
    const pairs = this._s.pairs?.pairs;
    return pairs ? pairs.filter((p) => p.from === from).map((p) => p.to) : [];
  }

  _normalizePair() {
    const v = this._values;
    if (!v.from) v.from = 'USDC';
    const froms = this._fromOptions();
    if (froms.length && !froms.includes(v.from) && !this._locked('from')) v.from = froms.includes('USDC') ? 'USDC' : froms[0];
    const tos = this._toOptions();
    if (tos.length && !tos.includes(v.to) && !this._locked('to')) v.to = tos[0];
    if (!v.to && !tos.length) v.to = this._network() === 'testnet' ? 'ARS' : 'EURC';
  }

  _isSimulated(code) {
    return Boolean(this._coins().find((c) => c.code === code)?.simulated);
  }

  // --- Events --------------------------------------------------------------------

  _emit(type, detail) {
    this.dispatchEvent(new CustomEvent(type, { detail, bubbles: true, composed: true }));
  }

  _emitError(error) {
    this._emit('pappus:error', {
      code: error?.code ?? 'ERROR',
      message: error?.message ?? String(error),
      requestId: error?.requestId ?? null,
      details: error?.details ?? null,
    });
  }

  _reflect(name, value) {
    this._reflecting = true;
    try {
      if (value === null || value === undefined || value === '') this.removeAttribute(name);
      else this.setAttribute(name, value);
    } finally {
      this._reflecting = false;
    }
  }

  _announce(text) {
    const node = this._$('announce');
    node.textContent = '';
    setTimeout(() => (node.textContent = text), 50);
  }

  _$(id) {
    return this._root.getElementById(id);
  }

  _bindStatic() {
    const $ = (id) => this._$(id);
    this._root.querySelector('form').addEventListener('submit', (event) => {
      event.preventDefault();
      if (this._s.phase === 'quote') this._quoteNow();
    });

    const amount = $('amount');
    amount.addEventListener('input', () => {
      this._setChars(amount, amount.value);
      const parsed = parseAmount(amount.value);
      this._s.notice = null;
      this._s.change = null;
      // Errors wait for the debounce, so "1," on the way to "1,000" doesn't flash one.
      if (parsed.value) {
        this._values.amount = parsed.value;
        this._reflect('amount', parsed.value);
      } else if (parsed.empty) {
        this._values.amount = '';
        this._reflect('amount', null);
      }
      this._s.amountMsg = '';
      this._renderAmountMsg();
      clearTimeout(this._debounce);
      this._debounce = setTimeout(() => this._quoteNow(), QUOTE_DEBOUNCE_MS);
    });
    amount.addEventListener('blur', () => {
      const parsed = parseAmount(amount.value);
      if (parsed.value) amount.value = prettyAmount(parsed.value);
      else if (parsed.error) {
        this._s.amountMsg = parsed.error;
        this._renderAmountMsg();
      }
      this._setChars(amount, amount.value);
    });

    $('from').addEventListener('change', (event) => {
      this._values.from = event.target.value;
      this._reflect('from', event.target.value);
      this._normalizePair();
      this._s.notice = null;
      this._syncInputs();
      this._render();
      this._quoteNow();
    });

    $('tabs').addEventListener('click', (event) => {
      const button = event.target.closest('button[data-to]');
      if (!button || button.disabled) return;
      this._chooseTo(button.dataset.to);
    });
    $('tabs').addEventListener('keydown', (event) => {
      const buttons = [...this._$('tabs').querySelectorAll('button')];
      const i = buttons.indexOf(this._root.activeElement);
      if (i < 0) return;
      const rtl = getComputedStyle(this).direction === 'rtl';
      const moves = { ArrowRight: rtl ? -1 : 1, ArrowLeft: rtl ? 1 : -1 };
      let next;
      if (event.key === 'Home') next = 0;
      else if (event.key === 'End') next = buttons.length - 1;
      else if (event.key in moves) next = (i + moves[event.key] + buttons.length) % buttons.length;
      else return;
      event.preventDefault();
      buttons[next].focus();
    });

    const dest = $('dest');
    dest.addEventListener('input', () => {
      const value = dest.value.trim();
      this._values.destination = value;
      this._reflect('destination', value || null);
      if (this._s.destMsg && (!value || isAccountId(value, true))) {
        this._s.destMsg = '';
        this._renderFieldMsgs();
      }
      this._renderActions();
    });
    dest.addEventListener('blur', () => {
      const value = dest.value.trim();
      this._s.destMsg = value && !isAccountId(value, true) ? 'This isn’t a Stellar address. Check for a typo: it starts with G and has 56 characters.' : '';
      this._renderFieldMsgs();
    });

    $('memo-toggle').addEventListener('click', () => {
      this._s.memoOpen = true;
      this._renderFields();
      this._$('memo').focus();
    });
    const memo = $('memo');
    memo.addEventListener('input', () => {
      this._values.memo = memo.value;
      this._reflect('memo', memo.value || null);
      const bytes = new TextEncoder().encode(memo.value).length;
      this._s.memoMsg = bytes > 28 ? 'Keep the memo to 28 bytes.' : '';
      this._renderFieldMsgs();
      this._renderActions();
    });

    $('refresh').addEventListener('click', () => {
      this._s.autoRefreshes = 0;
      this._quoteNow();
    });
  }

  _chooseTo(code) {
    if (this._values.to === code || this._s.phase !== 'quote') return;
    this._values.to = code;
    this._reflect('to', code);
    this._s.notice = null;
    this._s.change = null;
    this._render();
    this._quoteNow();
  }

  _setChars(node, text) {
    node.style.setProperty('--chars', String(Math.max(4, String(text ?? '').length)));
  }

  /** Put attribute values into the inputs. Never called while the person types. */
  _syncInputs() {
    const amount = this._$('amount');
    const v = this._values;
    const parsed = parseAmount(v.amount);
    if (this._root.activeElement !== amount) amount.value = parsed.value ? prettyAmount(parsed.value) : v.amount;
    this._setChars(amount, amount.value);
    const dest = this._$('dest');
    if (this._root.activeElement !== dest) dest.value = v.destination ?? '';
    const memo = this._$('memo');
    if (this._root.activeElement !== memo) memo.value = v.memo ?? '';
    if (v.memo) this._s.memoOpen = true;
  }

  // --- Quotes ---------------------------------------------------------------------

  _quoteBody() {
    const parsed = parseAmount(this._$('amount').value);
    if (parsed.empty) return { empty: true };
    if (parsed.error) return { error: parsed.error };
    const body = { network: this._network(), from: this._values.from, to: this._values.to, amount: parsed.value };
    const tol = this._tolerance();
    if (tol !== undefined) body.toleranceBps = tol;
    return { body };
  }

  async _quoteNow({ auto = false } = {}) {
    clearTimeout(this._debounce);
    const s = this._s;
    if (s.phase !== 'quote' || !this._connected) return null;
    const input = this._quoteBody();
    if (!input.body) {
      this._quoteCtrl?.abort();
      Object.assign(s, { quote: null, quoteKey: '', pendingKey: '', loading: false, quoteError: null, change: null, expiresAt: 0 });
      s.amountMsg = input.error ?? '';
      this._render();
      return null;
    }
    const base = this._base();
    const key = `${base}|${JSON.stringify(input.body)}`;
    const previous = s.quote && s.quoteKey === key ? s.quote : null;
    this._quoteCtrl?.abort();
    const ctrl = (this._quoteCtrl = new AbortController());
    s.loading = true;
    s.pendingKey = key;
    s.amountMsg = '';
    if (!auto) s.autoRefreshes = 0;
    this._render();
    try {
      const q = await api(base, 'v1/quotes', { method: 'POST', body: input.body, signal: ctrl.signal, timeoutMs: 45_000, key: this._key() });
      if (ctrl !== this._quoteCtrl) return null;
      s.loading = false;
      s.quoteError = null;
      s.change =
        previous && previous.minOut && q.minOut && previous.minOut !== q.minOut
          ? { now: q.minOut, was: previous.minOut, code: q.to?.code ?? this._values.to }
          : previous
            ? null
            : s.change;
      s.quote = q;
      s.quoteKey = key;
      if (q.verdict !== 'ok') s.notice = null;
      if (q.verdict === 'ok' && q.expiresAt) {
        const span = Math.max(1000, Date.parse(q.expiresAt) - Date.parse(q.quotedAt));
        s.lockMs = span;
        s.expiresAt = Date.now() + span;
      } else {
        s.expiresAt = 0;
      }
      this._render();
      this._emit('pappus:quote', { quote: q });
      if (q.verdict !== 'ok') this._emit('pappus:guard-blocked', { quote: q, maxSafe: q.maxSafe ?? null });
      return q;
    } catch (error) {
      if (ctrl !== this._quoteCtrl || ctrl.signal.aborted) return null;
      s.loading = false;
      if (error.code === 'INVALID_AMOUNT') {
        s.quote = null;
        s.quoteKey = '';
        s.amountMsg = sentence(error.message);
      } else {
        s.quoteError = error;
        if (s.quoteKey !== key) {
          s.quote = null;
          s.quoteKey = key;
          s.expiresAt = 0;
        }
      }
      this._render();
      this._emitError(error);
      return null;
    }
  }

  _refreshExpired() {
    const s = this._s;
    if (s.loading) return;
    if (document.hidden) return; // picked up again when the page is visible
    if (s.autoRefreshes >= MAX_AUTO_REFRESHES) return this._renderTimer();
    s.autoRefreshes += 1;
    this._quoteNow({ auto: true });
  }

  _tick() {
    const s = this._s;
    if (s.phase === 'quote' && s.quote?.verdict === 'ok' && s.expiresAt) {
      if (Date.now() >= s.expiresAt && !s.loading) this._refreshExpired();
      this._renderTimer();
    } else if (s.phase === 'handoff-wait') {
      this._renderTimer();
    }
  }

  // --- Paying -----------------------------------------------------------------------

  _walletApi() {
    const s = this._s;
    if (this._signer) {
      const signer = this._signer;
      const name = signer.name || 'your wallet';
      const fail = (r) => {
        const e = r?.error;
        if (e) throw new WalletError(e.message ?? String(e), { declined: isDecline(e), code: e.code ?? null });
      };
      return {
        name,
        async getAddress() {
          if (s.wallet?.address) return s.wallet.address;
          let r = signer.getAddress ? await signer.getAddress() : (signer.address ?? signer.publicKey);
          fail(r);
          let address = typeof r === 'string' ? r : r?.address;
          if (!address && signer.requestAccess) {
            r = await signer.requestAccess();
            fail(r);
            address = typeof r === 'string' ? r : r?.address;
          }
          if (!isAccountId(address)) throw new WalletError(`${sentence(name).slice(0, -1)} didn’t share a Stellar address.`);
          if (s.wallet) s.wallet.address = address;
          return address;
        },
        async sign(xdr, opts) {
          const r = await signer.signTransaction(xdr, opts);
          if (typeof r === 'string') return r;
          fail(r);
          const signed = r?.signedTxXdr ?? r?.signedTransaction ?? r?.xdr;
          if (!signed) throw new WalletError(`${sentence(name).slice(0, -1)} didn’t return a signed transaction.`);
          return signed;
        },
      };
    }
    const wallet = WALLETS[s.wallet?.kind] ?? varial;
    return {
      name: wallet.name,
      getAddress: async () => s.wallet?.address || wallet.requestAccess(),
      sign: (xdr, opts) => wallet.sign(xdr, opts),
      async checkNetwork(passphrase) {
        if (wallet === metamask && passphrase !== MAINNET_PASSPHRASE) return 'MetaMask signs on Stellar mainnet only. Use Varial or another wallet for testnet.';
        const current = await wallet.networkPassphrase();
        if (!current?.passphrase || current.passphrase === passphrase) return null;
        const theirs = /public/i.test(current.name ?? '') ? 'Mainnet' : /test/i.test(current.name ?? '') ? 'Testnet' : sentence(current.name).slice(0, -1) || 'another network';
        return `${wallet.name} is set to ${theirs}. Switch it to ${passphrase.startsWith('Test') ? 'Testnet' : 'Mainnet'}, then choose Review and sign again.`;
      },
    };
  }

  _destination() {
    const value = (this._values.destination ?? '').trim();
    if (!value) return { ok: false, msg: 'Add the recipient’s Stellar address.' };
    if (!isAccountId(value, true)) return { ok: false, msg: 'This isn’t a Stellar address. Check for a typo: it starts with G and has 56 characters.' };
    return { ok: true, value };
  }

  /** Before building: make sure the floor is still held, and never swap it silently. */
  async _freshQuote() {
    const s = this._s;
    if (s.expiresAt - Date.now() > 8000) return s.quote;
    const before = s.quote?.minOut;
    const q = await this._quoteNow({ auto: true });
    if (!q || q.verdict !== 'ok' || q.minOut !== before) return null;
    return q;
  }

  _startFlow(walletName, manual) {
    const s = this._s;
    const q = s.quote;
    s.notice = null;
    s.change = null;
    s.phase = 'building';
    s.flow = {
      manual,
      walletName,
      network: this._network(),
      from: q.from?.code ?? this._values.from,
      to: q.to?.code ?? this._values.to,
      amount: q.amountIn,
      floor: q.minOut,
      destination: this._destination().value,
    };
    // Keep keyboard and screen reader users with the payment as the buttons change.
    this._focusInside = Boolean(this._root.activeElement);
    this._render();
    this._refocus('timeline');
  }

  _refocus(where) {
    if (!this._focusInside) return;
    const target =
      where === 'timeline'
        ? this._$('timeline')
        : this._root.querySelector('#verdict button, .actions button:not(:disabled), .actions a, #timeline');
    target?.focus({ preventScroll: true });
  }

  async _reviewAndSign() {
    const s = this._s;
    if (s.phase !== 'quote' || s.quote?.verdict !== 'ok' || s.loading) return;
    const dest = this._destination();
    if (!dest.ok) {
      s.destMsg = dest.msg;
      this._renderFieldMsgs();
      this._$('dest').focus();
      return;
    }
    if (s.memoMsg) return this._$('memo').focus();
    const q = await this._freshQuote();
    if (!q) return;
    const wallet = this._walletApi();
    this._startFlow(wallet.name, false);
    this._announce('Building the transaction.');

    let address;
    try {
      address = await wallet.getAddress();
      if (s.wallet) s.wallet.address = address;
    } catch (error) {
      return this._walletFailed(error, wallet.name);
    }
    if (s.phase !== 'building') return;

    let payment;
    try {
      payment = await this._buildPayment(q, address, dest.value);
    } catch (error) {
      return this._paymentFailed(error);
    }
    if (s.phase !== 'building') return;
    Object.assign(s.flow, { address, xdr: payment.xdr, hash: payment.hash, passphrase: payment.networkPassphrase });

    if (wallet.checkNetwork) {
      const problem = await wallet.checkNetwork(payment.networkPassphrase);
      if (problem) return this._failFlow({ tone: 'warn', title: 'Nothing was sent.', body: problem });
    }

    s.phase = 'signing';
    this._render();
    this._announce(`Confirm the payment in ${wallet.name}.`);
    this._emit('pappus:sign-request', { xdr: payment.xdr, hash: payment.hash, networkPassphrase: payment.networkPassphrase, address });
    let signed;
    try {
      signed = await wallet.sign(payment.xdr, { networkPassphrase: payment.networkPassphrase, address });
    } catch (error) {
      return this._walletFailed(error, wallet.name);
    }
    if (s.phase !== 'signing') return;
    this._submit(signed);
  }

  _buildPayment(q, source, destination) {
    const body = { quoteId: q.id, source, destination };
    const memo = (this._values.memo ?? '').trim();
    if (memo) body.memo = memo;
    return api(this._base(), 'v1/payments', { method: 'POST', body, timeoutMs: 45_000, key: this._key() });
  }

  async _submit(signedXdr) {
    const s = this._s;
    const flow = s.flow;
    s.phase = 'submitting';
    this._render();
    this._announce(`Signed. Sending to ${NET_LABEL[flow.network]}.`);
    this._emit('pappus:submitted', { hash: flow.hash });
    try {
      const r = await api(this._base(), 'v1/transactions', { method: 'POST', body: { network: flow.network, xdr: signedXdr }, timeoutMs: 60_000, key: this._key() });
      if (s.flow !== flow) return;
      this._settled({ hash: r.hash ?? flow.hash, ledger: r.ledger, explorer: r.explorer });
    } catch (error) {
      if (s.flow !== flow) return;
      if (error.code === 'TRANSACTION_FAILED') return this._submitFailed(error);
      // The outcome is unknown: watch the network for the transaction instead of guessing.
      s.phase = 'confirming';
      this._render();
      this._watch(flow.hash, Date.now() + TX_WINDOW_MS + 15_000);
    }
  }

  _settled({ hash, ledger, explorer }) {
    const s = this._s;
    this._stopWatching();
    Object.assign(s.flow, { hash, ledger, explorer: safeHttpUrl(explorer) });
    s.phase = 'settled';
    this._render();
    this._refocus();
    const f = s.flow;
    this._announce(`Sent. Settled in ledger ${ledger ?? ''}. They receive at least ${money(f.floor)} ${f.to}.`);
    this._emit('pappus:success', { hash, explorer: f.explorer, ledger: ledger ?? null });
  }

  _refusedOnChain({ hash, resultCodes, explorer }) {
    const s = this._s;
    this._stopWatching();
    Object.assign(s.flow, { hash, explorer: safeHttpUrl(explorer), resultCodes: resultCodes ?? null });
    s.phase = 'refused';
    this._render();
    this._refocus();
    this._announce('Refused by the network: the floor held, nothing moved.');
    this._emit('pappus:refused-onchain', { hash, resultCodes: resultCodes ?? null, explorer: s.flow.explorer });
  }

  _submitFailed(error) {
    const details = error.details ?? {};
    const codes = details.resultCodes ?? null;
    const ops = codes?.operations ?? [];
    const tx = codes?.transaction ?? '';
    if (ops.includes('op_under_dest_min')) return this._refusedOnChain({ hash: details.hash ?? this._s.flow.hash, resultCodes: codes, explorer: details.explorer });
    const f = this._s.flow;
    let body = 'The network rejected the transaction.';
    if (tx === 'tx_too_late') body = 'The transaction expired before it reached the network.';
    else if (tx === 'tx_bad_seq') body = 'Your account sent another transaction first. Review and sign again to build a new one.';
    else if (tx === 'tx_insufficient_balance' || tx === 'tx_insufficient_fee') body = 'Your account needs a little more XLM to pay the network fee.';
    else if (ops.includes('op_underfunded')) body = `Your account doesn’t hold enough ${f.from} for this amount now.`;
    else if (ops.includes('op_no_trust')) body = `The recipient’s account can’t hold ${f.to} yet.`;
    else if (ops.includes('op_too_few_offers')) body = 'The route ran out of offers before the payment settled.';
    const included = tx === 'tx_failed';
    this._failFlow({ tone: 'warn', title: included ? 'Nothing moved.' : 'Nothing was sent.', body }, error);
  }

  _walletFailed(error, name) {
    if (error?.declined) return this._failFlow({ tone: 'info', title: 'Nothing was sent.', body: `You declined in ${name}.` });
    const message = error instanceof WalletError ? sentence(error.message) : `${sentence(name).slice(0, -1)} returned an error: ${sentence(error?.message ?? error)}`;
    this._failFlow({ tone: 'warn', title: 'Nothing was sent.', body: message }, { code: 'WALLET_ERROR', message: error?.message ?? String(error) });
  }

  _paymentFailed(error) {
    const s = this._s;
    const f = s.flow ?? {};
    const net = NET_LABEL[f.network ?? this._network()];
    const nothing = 'Nothing was sent.';
    switch (error.code) {
      case 'QUOTE_EXPIRED':
      case 'INVALID_QUOTE':
        this._failFlow({ tone: 'info', title: nothing, body: 'The quote expired before the payment was built. Here’s a fresh one: check the floor, then try again.' });
        this._quoteNow();
        return;
      case 'NO_SAFE_ROUTE':
      case 'NO_ROUTE':
      case 'NO_REFERENCE':
        this._emit('pappus:guard-blocked', { quote: error.details ?? s.quote, maxSafe: error.details?.maxSafe ?? null });
        return this._failFlow({
          tone: 'bad',
          title: 'We didn’t build this payment.',
          body: 'The market moved since the quote and no route pays your floor now. Nothing was sent.',
          action: { label: 'Check again', run: () => this.refreshQuote() },
        });
      case 'SOURCE_NOT_FOUND':
        return this._failFlow({ tone: 'warn', title: nothing, body: `Your account ${short(f.address)} doesn’t exist on ${net} yet. Fund it with XLM first.` }, error);
      case 'SOURCE_NO_TRUSTLINE':
        return this._failFlow({ tone: 'warn', title: nothing, body: `Your account can’t hold ${f.from} yet. Add ${f.from} to it in your wallet first.` }, error);
      case 'INSUFFICIENT_BALANCE':
        return this._failFlow({ tone: 'warn', title: nothing, body: `Your account holds less than ${money(f.amount)} ${f.from}.`, action: { label: 'Change amount', run: () => this._$('amount').focus() } }, error);
      case 'DESTINATION_NOT_FOUND':
        return this._failFlow({ tone: 'warn', title: nothing, body: `The recipient’s account doesn’t exist on ${net}.` }, error);
      case 'DESTINATION_NO_TRUSTLINE':
        return this._failFlow({ tone: 'warn', title: nothing, body: `The recipient’s account can’t receive ${f.to} yet: it needs to add ${f.to} first.` }, error);
      case 'INVALID_ACCOUNT':
        return this._failFlow({ tone: 'warn', title: nothing, body: 'One of the addresses isn’t a valid Stellar account.' }, error);
      case 'INVALID_MEMO':
        return this._failFlow({ tone: 'warn', title: nothing, body: 'The memo is too long. Keep it to 28 bytes.' }, error);
      case 'RATE_LIMITED': {
        const wait = error.details?.retryAfterSec;
        return this._failFlow({ tone: 'warn', title: nothing, body: `Too many payments from this browser. Try again${wait ? ` in ${wait} s` : ' shortly'}.` }, error);
      }
      default:
        return this._failFlow({ tone: 'warn', title: nothing, body: sentence(error.message) }, error);
    }
  }

  /** Back to the quote with a message. `error` is reported as pappus:error when given. */
  _failFlow(notice, error) {
    const s = this._s;
    this._stopWatching();
    s.phase = 'quote';
    s.flow = null;
    s.notice = notice;
    this._render();
    this._refocus();
    this._announce(`${notice.title} ${notice.body}`);
    if (error) this._emitError(error);
  }

  _cancelFlow() {
    this._stopWatching();
    this._s.phase = 'quote';
    this._s.flow = null;
  }

  // --- Paying with another wallet: copy the transaction, or open it with SEP-7 -------

  async _connectWallet(kind = 'varial') {
    const s = this._s;
    const wallet = WALLETS[kind] ?? varial;
    s.connect = 'checking';
    s.notice = null;
    this._renderActions();
    if (!(await wallet.available())) {
      s.connect = 'missing';
      this._render();
      this._root.getElementById('source')?.focus();
      return;
    }
    try {
      const address = await wallet.requestAccess();
      s.wallet = { kind: wallet.kind, address, name: wallet.name };
      s.connect = 'idle';
    } catch (error) {
      s.connect = 'idle';
      s.notice = error.declined
        ? { tone: 'info', title: 'Not connected.', body: `You declined in ${wallet.name}.` }
        : { tone: 'warn', title: 'Not connected.', body: sentence(error.message) };
    }
    this._render();
    this._root.querySelector('.actions button')?.focus();
  }

  async _restoreWallet() {
    if (this._signer || this._s.wallet || this.getAttribute('mode') === 'quote-only') return;
    const address = await varial.knownAddress();
    if (address && !this._s.wallet && !this._signer) {
      this._s.wallet = { kind: 'varial', address, name: 'Varial' };
      this._render();
      return;
    }
    // MetaMask is offered beside Varial on mainnet once it's found in this browser.
    if (this._network() === 'mainnet' && (await metamask.available()) && !this._s.wallet) this._renderActions();
  }

  async _buildForHandoff() {
    const s = this._s;
    const source = s.source.trim();
    if (!isAccountId(source)) {
      s.sourceMsg = source ? 'This isn’t a Stellar address. It starts with G and has 56 characters.' : 'Add the address you’re paying from.';
      this._renderActions(true);
      this._root.getElementById('source')?.focus();
      return;
    }
    const dest = this._destination();
    if (!dest.ok) {
      s.destMsg = dest.msg;
      this._renderFieldMsgs();
      this._$('dest').focus();
      return;
    }
    if (s.memoMsg) return this._$('memo').focus();
    const q = await this._freshQuote();
    if (!q) return;
    this._startFlow('your wallet', true);
    let payment;
    try {
      payment = await this._buildPayment(q, source, dest.value);
    } catch (error) {
      return this._paymentFailed(error);
    }
    if (s.phase !== 'building') return;
    Object.assign(s.flow, {
      address: source,
      xdr: payment.xdr,
      hash: payment.hash,
      passphrase: payment.networkPassphrase,
      txExpiresAt: Date.now() + TX_WINDOW_MS,
    });
    s.phase = 'handoff-wait';
    this._render();
    this._refocus();
    this._announce('The transaction is ready. Sign it in your wallet within two minutes.');
    this._emit('pappus:sign-request', { xdr: payment.xdr, hash: payment.hash, networkPassphrase: payment.networkPassphrase, address: source });
    this._watch(payment.hash, s.flow.txExpiresAt + 15_000);
  }

  /** Look for the transaction on the network until it lands or can no longer land. */
  _watch(hash, until) {
    this._stopWatching();
    const flow = this._s.flow;
    const ctrl = (this._watchCtrl = new AbortController());
    const poll = async () => {
      if (ctrl.signal.aborted || this._s.flow !== flow) return;
      try {
        const tx = await api(this._base(), `v1/transactions/${hash}?network=${flow.network}`, { signal: ctrl.signal, timeoutMs: 15_000, key: this._key() });
        if (ctrl.signal.aborted || this._s.flow !== flow) return;
        if (tx.successful) return this._settled({ hash, ledger: tx.ledger, explorer: tx.explorer });
        // The read-back names the result (path payment codes like "under_destmin", or a tx_ code);
        // put it in Horizon's result_codes shape so both paths report failures the same way.
        const code = tx.payment?.resultCode ?? null;
        const resultCodes = !code
          ? null
          : code.startsWith('tx_')
            ? { transaction: code, operations: [] }
            : { transaction: 'tx_failed', operations: [code === 'under_destmin' ? 'op_under_dest_min' : `op_${code}`] };
        if (resultCodes && !resultCodes.operations.includes('op_under_dest_min')) {
          return this._submitFailed({ code: 'TRANSACTION_FAILED', message: `the transaction failed: ${code}`, details: { hash, explorer: tx.explorer, resultCodes } });
        }
        return this._refusedOnChain({ hash, resultCodes, explorer: tx.explorer });
      } catch (error) {
        if (ctrl.signal.aborted) return;
        if (error.code !== 'NOT_FOUND' && error.code !== 'NETWORK_ERROR' && error.code !== 'TIMEOUT') {
          // keep watching; a status endpoint hiccup isn't the payment's outcome
        }
      }
      if (Date.now() > until) {
        const unknown = this._s.phase === 'confirming';
        return this._failFlow(
          unknown
            ? { tone: 'warn', title: 'We couldn’t confirm the result.', body: 'Check the transaction on stellar.expert before sending again.' }
            : { tone: 'info', title: 'Nothing was sent.', body: 'The transaction expired before it was signed and submitted.' },
        );
      }
      this._watchTimer = setTimeout(poll, POLL_MS);
    };
    this._watchTimer = setTimeout(poll, POLL_MS);
  }

  _stopWatching() {
    clearTimeout(this._watchTimer);
    this._watchCtrl?.abort();
    this._watchCtrl = null;
  }

  _sep7(flow) {
    return `web+stellar:tx?xdr=${encodeURIComponent(flow.xdr)}&network_passphrase=${encodeURIComponent(flow.passphrase)}`;
  }

  // --- Rendering ------------------------------------------------------------------

  _render() {
    if (!this._connected) return;
    this._renderInputs();
    this._renderFields();
    this._renderQuote();
    this._renderVerdict();
    this._renderTimer();
    this._renderTimeline();
    this._renderActions();
    this._renderFoot();
  }

  _renderInputs() {
    const s = this._s;
    const v = this._values;
    const busy = s.phase !== 'quote';
    const $ = (id) => this._$(id);

    const amount = $('amount');
    const amountLocked = this._locked('amount');
    amount.readOnly = amountLocked;
    amount.disabled = busy;
    amount.setAttribute('aria-readonly', String(amountLocked));
    this._renderAmountMsg();

    // From: a chip, or a select when there is a choice.
    const froms = this._fromOptions();
    const pickFrom = froms.length > 1 && !this._locked('from');
    $('from-chip').hidden = pickFrom;
    $('from-pick').hidden = !pickFrom;
    for (const chip of [$('from-chip'), $('from-pick')]) chip.querySelector('.dot').dataset.coin = v.from;
    $('from-chip').querySelector('.code').textContent = v.from;
    const select = $('from');
    if (pickFrom) {
      if (select.dataset.options !== froms.join()) {
        select.replaceChildren(...froms.map((code) => h('option', { value: code, text: code })));
        select.dataset.options = froms.join();
      }
      select.value = v.from;
      select.disabled = busy;
    }

    // To: a segmented control when there is a choice.
    const tos = this._toOptions();
    const tabs = $('tabs');
    const showTabs = tos.length > 1 && !this._locked('to');
    tabs.hidden = !showTabs;
    if (showTabs) {
      if (tabs.dataset.options !== tos.join()) {
        tabs.replaceChildren(
          ...tos.map((code) => h('button', { type: 'button', class: 'tab', 'data-to': code }, h('span', { class: 'dot', 'data-coin': code }), h('span', { text: code }))),
        );
        tabs.dataset.options = tos.join();
      }
      for (const b of tabs.querySelectorAll('button')) {
        const on = b.dataset.to === v.to;
        b.setAttribute('aria-pressed', String(on));
        b.setAttribute('part', on ? 'tab tab-selected' : 'tab');
        b.disabled = busy;
      }
    }
    $('to-chip').querySelector('.dot').dataset.coin = v.to;
    $('to-chip').querySelector('.code').textContent = v.to;
  }

  _renderAmountMsg() {
    const msg = this._$('amount-msg');
    msg.textContent = this._s.amountMsg;
    msg.hidden = !this._s.amountMsg;
    this._$('amount').setAttribute('aria-invalid', String(Boolean(this._s.amountMsg)));
  }

  _renderFields() {
    const s = this._s;
    const $ = (id) => this._$(id);
    const field = $('dest-field');
    field.hidden = this._mode() === 'quote-only';
    const busy = s.phase !== 'quote';

    const destLocked = this._locked('destination');
    $('dest').hidden = destLocked;
    $('dest').disabled = busy;
    field.querySelector('label[for="dest"]').hidden = destLocked;
    $('dest-fixed').hidden = !destLocked;
    $('dest-value').textContent = this._values.destination ?? '';

    const memoLocked = this._locked('memo');
    $('memo-fixed').hidden = !memoLocked;
    $('memo-value').textContent = this._values.memo ?? '';
    $('memo-toggle').hidden = memoLocked || s.memoOpen;
    $('memo-toggle').disabled = busy;
    $('memo-toggle').setAttribute('aria-expanded', String(s.memoOpen));
    $('memo-wrap').hidden = memoLocked || !s.memoOpen;
    $('memo').disabled = busy;
    this._renderFieldMsgs();
  }

  _renderFieldMsgs() {
    const s = this._s;
    for (const [id, text] of [
      ['dest', s.destMsg],
      ['memo', s.memoMsg],
    ]) {
      const msg = this._$(`${id}-msg`);
      msg.textContent = text;
      msg.hidden = !text;
      this._$(id).setAttribute('aria-invalid', String(Boolean(text)));
    }
  }

  _renderQuote() {
    const s = this._s;
    const $ = (id) => this._$(id);
    const q = s.quote;
    const to = q?.to?.code ?? this._values.to;
    const from = q?.from?.code ?? this._values.from;
    const stale = s.loading && s.pendingKey !== s.quoteKey;
    const settled = s.phase === 'settled';

    const floor = $('floor');
    const receive = $('receive');
    const refused = Boolean(q && q.verdict !== 'ok');
    receive.classList.toggle('refused', refused && !stale);
    $('floor-label').textContent = settled
      ? 'They received at least'
      : s.phase === 'refused'
        ? 'The floor that held'
        : refused && q.minOut && !stale
          ? 'Floor, not met by any route right now'
          : 'They receive at least';
    const text = q?.minOut ? money(q.minOut) : '—';
    floor.replaceChildren(num(text));
    this._setChars(floor, text);
    floor.classList.toggle('dim', !q || stale);
    receive.setAttribute('aria-busy', String(s.loading));

    const change = $('change');
    change.replaceChildren();
    if (s.change && !stale) change.append(icon('info'), h('span', { text: `Now at least ${money(s.change.now)} ${s.change.code}, was ${money(s.change.was)}.` }));

    const facts = $('facts');
    facts.classList.toggle('busy', stale);
    const top = q?.best ?? q?.routes?.[0] ?? null;
    const best = $('best');
    if (!q) best.textContent = '—';
    else if (!top) best.replaceChildren('None', h('small', { text: 'on the Stellar exchange' }));
    else {
      const dev = Number(top.deviationBps ?? 0);
      const gap = top.deviationBps === null || top.deviationBps === undefined ? '' : dev === 0 ? 'At the reference rate' : `${pct(dev)} ${dev < 0 ? 'under' : 'over'} the reference rate`;
      best.replaceChildren(num(`${money(top.amountOut)} ${to}`), gap ? h('small', { text: gap }) : '');
    }
    const ref = $('ref');
    if (!q?.reference?.rate) ref.textContent = q?.verdict === 'no_reference' ? 'Unavailable' : '—';
    else ref.replaceChildren(num(rateText(q.reference.rate, from, to)), h('small', { text: this._sourceText(q.reference) }));
    $('tol').textContent = q ? `Reference less ${tolText(q.toleranceBps)}` : '—';
    const feeUnits = toUnits(q?.fee?.amount ?? '0') ?? 0n;
    $('fee-row').hidden = !(feeUnits > 0n);
    if (feeUnits > 0n) $('fee').textContent = `${money(feeUnits)} ${q.fee.asset} (${tolText(q.fee.bps)})`;
  }

  _sourceText(reference) {
    const feeds = (reference.feeds ?? []).filter((f) => f.rate && !f.error);
    const kinds = [...new Set(feeds.map((f) => (f.name === 'fiat' ? 'FX' : f.name === 'market' ? 'market' : f.name)))];
    const what = kinds.length ? `Reflector ${kinds.join(' and ')} ${kinds.length > 1 ? 'feeds' : 'feed'}` : 'Reflector oracle';
    const age = Math.max(0, ...feeds.map((f) => Number(f.ageSec) || 0));
    const when = !feeds.length ? '' : age < 90 ? ', updated just now' : age < 3600 ? `, updated ${Math.round(age / 60)} min ago` : `, updated ${Math.round(age / 3600)} h ago`;
    return `${what}${when}${reference.source === 'on-chain' ? ', checked on-chain' : ''}`;
  }

  _renderVerdict() {
    const s = this._s;
    const node = this._$('verdict');
    const show = (tone, iconName, title, body, action) => {
      const parts = [];
      if (iconName) parts.push(icon(iconName));
      if (title) parts.push(h('p', { class: 'title', text: title }));
      if (body) parts.push(h('p', { class: 'body', text: body }));
      if (action) parts.push(h('div', { class: 'act' }, h('button', { type: 'button', class: 'solid', part: 'verdict-button', onclick: action.run }, action.label)));
      const key = JSON.stringify([tone, iconName, title, body, action?.label]);
      if (node.dataset.key === key) return;
      node.dataset.key = key;
      node.className = `verdict ${tone}`;
      node.replaceChildren(...parts);
    };
    const clear = () => {
      node.dataset.key = '';
      node.className = 'verdict';
      node.replaceChildren();
    };

    if (s.phase !== 'quote') return clear();
    const quoteOnly = this._mode() === 'quote-only';
    const net = NET_LABEL[this._network()];
    const q = s.quote;
    const stale = s.loading && s.pendingKey !== s.quoteKey;

    if (s.notice) {
      const n = s.notice;
      return show(n.tone === 'bad' ? 'bad' : '', n.tone === 'bad' ? 'refused' : n.tone === 'info' ? 'info' : 'alert', n.title, n.body, n.action);
    }
    if (s.amountMsg) return clear(); // the message under the amount says what to fix
    if (parseAmount(this._$('amount').value).empty) return show('plain', null, '', 'Enter an amount to see the floor they’ll receive.');
    if (stale || (s.loading && !q)) return show('', 'spin', `Asking ${net} for routes…`, '');
    if (s.quoteError && !s.loading) return show('', 'alert', 'Couldn’t get a quote.', this._quoteErrorText(s.quoteError), { label: 'Try again', run: () => this.refreshQuote() });
    if (!q) return clear();

    const from = q.from?.code ?? this._values.from;
    const to = q.to?.code ?? this._values.to;
    if (q.verdict === 'ok') {
      const top = q.best;
      const floorUnits = toUnits(q.minOut);
      const outUnits = toUnits(top?.amountOut);
      const margin = floorUnits && outUnits ? Number(((outUnits - floorUnits) * 10_000n) / floorUnits) : null;
      return show(
        'ok',
        'check',
        margin === null ? 'Clears the floor' : `Clears the floor by ${(margin / 100).toFixed(2)}%`,
        'If the price drops below the floor before it settles, the network refuses the payment and nothing moves.',
      );
    }
    const title = quoteOnly ? 'We wouldn’t build this payment.' : 'We didn’t build this payment.';
    const nothing = quoteOnly ? 'Nothing would be sent.' : 'Nothing was sent.';
    const yours = quoteOnly ? 'the floor allows' : 'your floor allows';
    let body;
    let action = { label: 'Check again', run: () => this.refreshQuote() };
    if (q.verdict === 'no_safe_route') {
      const top = q.routes?.[0];
      body = `The best route pays ${pct(top?.deviationBps ?? -10000)} under the reference rate and ${yours} ${tolText(q.toleranceBps)}. ${nothing}`;
      const safe = q.maxSafe ? toUnits(q.maxSafe.amount) : null;
      if (safe && safe >= 100_000n) {
        const amount = plain2(safe);
        action = {
          label: `${quoteOnly ? 'Try' : 'Send'} ${prettyAmount(amount)} ${from} instead`,
          run: () => this._useAmount(amount),
        };
      }
    } else if (q.verdict === 'no_route') {
      body = `There’s no ${from} to ${to} route on the Stellar exchange right now. ${nothing}`;
    } else {
      // The guard says why: stale or missing feeds, feeds that disagree, a market far from the
      // official rate, or a market moving fast. Each means there's no price safe enough to set a floor from.
      const why = {
        NOT_ENOUGH_FRESH_FEEDS: 'The price feeds are missing or too old to trust',
        SPREAD_TOO_WIDE: 'The price feeds disagree with each other',
        BASIS_TOO_WIDE: 'The market price is too far from the official rate',
        MARKET_MOVING: 'The market price is moving too fast',
      }[q.reference?.error?.code] ?? 'The reference rate is missing or too old to trust';
      body = `${why}, so there’s no safe floor to set. ${nothing}`;
    }
    return show('bad', 'refused', title, body, action);
  }

  _quoteErrorText(error) {
    switch (error.code) {
      case 'NETWORK_ERROR':
        return 'The Pappus API didn’t answer. Check your connection.';
      case 'TIMEOUT':
        return 'Stellar took too long to answer.';
      case 'RATE_LIMITED':
        return `Too many quotes from this browser. Try again${error.details?.retryAfterSec ? ` in ${error.details.retryAfterSec} s` : ' shortly'}.`;
      case 'UNSUPPORTED_PAIR':
      case 'UNSUPPORTED_ASSET':
      case 'SAME_ASSET':
        return `${this._values.from} to ${this._values.to} isn’t offered on ${NET_LABEL[this._network()]}.`;
      default:
        return sentence(error.message);
    }
  }

  _useAmount(amount) {
    this._values.amount = amount;
    this._reflect('amount', amount);
    this._s.notice = null;
    this._s.change = null;
    this._syncInputs();
    this._quoteNow();
    this._$('amount').focus();
  }

  _renderTimer() {
    const s = this._s;
    const line = this._$('timerline');
    const timer = this._$('timer');
    const refresh = this._$('refresh');
    const hold = this._$('hold');
    let text = '';
    let showRefresh = false;
    let left = null;
    if (s.phase === 'quote' && s.quote?.verdict === 'ok' && s.expiresAt && !(s.loading && s.pendingKey !== s.quoteKey)) {
      const ms = s.expiresAt - Date.now();
      if (s.loading) text = 'Getting a new quote…';
      else if (ms > 0) {
        const sec = Math.ceil(ms / 1000);
        text = `Floor held · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
        left = Math.min(1, ms / s.lockMs);
        showRefresh = ms <= REFRESH_SHOWN_AT_MS;
      } else {
        text = 'The floor is no longer held. Refresh to lock a new one.';
        left = 0;
        showRefresh = true;
      }
    } else if (s.phase === 'handoff-wait' && s.flow?.txExpiresAt) {
      const ms = Math.max(0, s.flow.txExpiresAt - Date.now());
      const sec = Math.ceil(ms / 1000);
      text = `Sign within ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`;
    }
    line.hidden = !text;
    if (timer.textContent !== text) timer.replaceChildren(num(text));
    refresh.hidden = !showRefresh;
    hold.hidden = left === null;
    if (left !== null) hold.firstElementChild.style.setProperty('--left', left.toFixed(4));
  }

  _renderTimeline() {
    const s = this._s;
    const list = this._$('timeline');
    const f = s.flow;
    if (!f || s.phase === 'quote') {
      list.hidden = true;
      list.replaceChildren();
      return;
    }
    list.hidden = false;
    const net = NET_LABEL[f.network];
    const order = { building: 1, signing: 1, 'handoff-wait': 1, submitting: 2, confirming: 2, settled: 4, refused: 3 };
    const at = order[s.phase] ?? 1;
    const status = (i) => (s.phase === 'refused' && i === 3 ? 'refused' : i < at ? 'done' : i === at && s.phase !== 'settled' ? 'active' : i <= at ? 'done' : 'todo');
    const link = f.explorer ? h('a', { href: f.explorer, target: '_blank', rel: 'noopener' }, 'View on stellar.expert', icon('out')) : null;
    const steps = [
      ['Quoted', `At least ${money(f.floor)} ${f.to}`],
      [
        'Signed',
        s.phase === 'building'
          ? 'Building the transaction'
          : s.phase === 'signing'
            ? `Confirm in ${f.walletName}`
            : s.phase === 'handoff-wait'
              ? 'Sign it in your wallet'
              : f.address
                ? `By ${short(f.address)}`
                : '',
      ],
      ['Submitted', s.phase === 'submitting' ? `Sending to ${net}` : s.phase === 'confirming' ? `Waiting for ${net} to confirm` : at > 2 ? `On ${net}` : ''],
      s.phase === 'refused'
        ? ['Refused by the network: the floor held, nothing moved.', ['Only the network fee was charged. ', link]]
        : s.phase === 'settled'
          ? [`Settled in ledger ${f.ledger ? group(String(f.ledger)) : ''}`.trim(), link ? [link] : '']
          : ['Settled', ''],
    ];
    const marks = { done: 'check', active: 'spin', refused: 'cross' };
    const words = { done: 'Done', active: 'In progress', todo: 'Not started', refused: 'Refused' };
    list.replaceChildren(
      ...steps.map(([what, sub], i) => {
        const st = status(i);
        return h(
          'li',
          { class: `step ${st}`, part: 'step', 'aria-current': st === 'active' ? 'step' : null },
          h('span', { class: 'mark' }, marks[st] ? icon(marks[st]) : ''),
          h('div', {}, h('p', { class: 'what' }, h('span', { class: 'sr-only', text: `${words[st]}: ` }), what), sub ? h('p', { class: 'sub' }, ...[sub].flat()) : ''),
        );
      }),
    );
  }

  _renderActions(force = false) {
    const s = this._s;
    const node = this._$('actions');
    const mode = this._mode();
    const q = s.quote;
    const quoteOk = q?.verdict === 'ok' && !s.quoteError && !(s.loading && s.pendingKey !== s.quoteKey);
    const dest = this._destination();
    const memoBad = Boolean(s.memoMsg);

    // Readiness is applied in place below, so a quote renewing every minute never
    // rebuilds the buttons or the address field under someone's cursor.
    const ready = quoteOk && !s.loading && dest.ok && !memoBad;
    const why = !this._values.destination ? 'Add the recipient’s address to send.' : !dest.ok ? 'Check the recipient’s address.' : '';
    const handoff = s.connect === 'missing' || s.connect === 'manual';
    let key;
    if (mode === 'quote-only') key = 'none';
    else if (s.phase === 'settled' || s.phase === 'refused') key = s.phase;
    else if (s.phase === 'handoff-wait') key = `handoff-wait|${s.flow?.hash}`;
    else if (s.phase !== 'quote') key = 'busy';
    else if (!q || q.verdict !== 'ok') key = handoff ? `handoff|${s.connect}|no-quote|${s.sourceMsg}` : 'none';
    else if (mode === 'pay') key = `pay|${why}`;
    else if (handoff) key = `handoff|${s.connect}|quote|${s.sourceMsg}`;
    else key = `connect|${s.connect}|${this._network() === 'mainnet' && metamask.present === true ? 'metamask' : ''}`;
    const apply = () => {
      const button = node.querySelector('[data-ready]');
      if (button) button.disabled = !(button.dataset.ready === 'pay' ? ready : quoteOk && !s.loading);
    };
    if (key === this._actionsKey && !force) return apply();
    this._actionsKey = key;

    const primary = (label, props = {}) => h('button', { type: 'button', class: 'primary', part: 'primary-button', ...props }, label);
    const link = (label, run) => h('button', { type: 'button', class: 'link', onclick: run }, label);
    const parts = [];
    const kind = key.split('|')[0];

    if (kind === 'pay') {
      parts.push(primary('Review and sign', { 'data-ready': 'pay', 'aria-describedby': why ? 'why' : null, onclick: () => this._reviewAndSign() }));
      if (why) parts.push(h('p', { class: 'why', id: 'why', text: why }));
    } else if (kind === 'connect') {
      const checking = s.connect === 'checking';
      parts.push(h('p', { class: 'note', text: 'Connect a wallet to send.' }));
      parts.push(primary(checking ? [icon('spin'), 'Looking for your wallet…'] : 'Connect Varial', { disabled: checking, onclick: () => this._connectWallet('varial') }));
      const offerMetaMask = !checking && this._network() === 'mainnet' && metamask.present === true;
      parts.push(
        h(
          'div',
          { class: 'split' },
          ...(offerMetaMask ? [link('Connect MetaMask', () => this._connectWallet('metamask'))] : []),
          link('Use another wallet', () => this._manual()),
        ),
      );
    } else if (kind === 'handoff') {
      const missing = s.connect === 'missing';
      const box = h('div', { class: 'handoff', part: 'handoff' });
      box.append(
        h('p', {
          class: 'note',
          text: missing
            ? 'That wallet isn’t installed in this browser. You can still send from any Stellar wallet: enter the address you’re paying from and we’ll build the transaction for you to sign.'
            : 'Enter the address you’re paying from. We’ll build the transaction for you to sign in any Stellar wallet.',
        }),
      );
      const input = h('input', {
        class: 'input mono',
        id: 'source',
        part: 'input',
        autocomplete: 'off',
        autocapitalize: 'characters',
        spellcheck: 'false',
        placeholder: 'G…',
        'aria-describedby': 'source-msg',
        'aria-invalid': String(Boolean(s.sourceMsg)),
        oninput: (event) => {
          s.source = event.target.value;
        },
      });
      input.value = s.source;
      box.append(
        h('div', { class: 'field', style: 'padding:0' }, h('label', { class: 'label', for: 'source', text: 'Your Stellar address' }), input, h('p', { class: 'msg', id: 'source-msg', hidden: !s.sourceMsg, text: s.sourceMsg })),
      );
      if (q?.verdict === 'ok') box.append(primary('Build transaction', { 'data-ready': 'handoff', onclick: () => this._buildForHandoff() }));
      parts.push(box);
      parts.push(
        h(
          'div',
          { class: 'split' },
          link(missing ? 'Try Varial again' : 'Connect Varial instead', () => this._connectWallet('varial')),
        ),
      );
    } else if (kind === 'handoff-wait') {
      const f = s.flow;
      const copied = h('p', { class: 'copied', 'aria-live': 'polite' });
      const area = h('textarea', { readonly: true, rows: '4', 'aria-label': 'Unsigned transaction (XDR)', part: 'xdr', spellcheck: 'false' });
      area.value = f.xdr;
      area.addEventListener('focus', () => area.select());
      const copy = async () => {
        try {
          await navigator.clipboard.writeText(f.xdr);
          copied.textContent = 'Copied. Paste it into your wallet to sign.';
        } catch {
          area.focus();
          area.select();
          copied.textContent = 'Select the text above and copy it.';
        }
      };
      parts.push(
        h(
          'div',
          { class: 'handoff', part: 'handoff' },
          h('p', { class: 'note', text: `Sign this transaction in your wallet. It already carries the floor of ${money(f.floor)} ${f.to}. We’ll watch ${NET_LABEL[f.network]} and update here.` }),
          area,
          h(
            'div',
            { class: 'buttons' },
            h('button', { type: 'button', class: 'primary', part: 'primary-button', onclick: copy }, 'Copy transaction'),
            h('a', { class: 'secondary', part: 'secondary-button', href: this._sep7(f) }, 'Open in wallet app'),
          ),
          copied,
        ),
      );
      parts.push(h('div', { class: 'split' }, link('Start over', () => this.reset())));
    } else if (kind === 'settled') {
      parts.push(primary('Send another', { onclick: () => this.reset() }));
    } else if (kind === 'refused') {
      parts.push(primary('Check again', { onclick: () => this._backToQuote() }));
    }
    node.replaceChildren(...parts);
    apply();
  }

  _manual() {
    this._s.connect = 'manual';
    this._s.notice = null;
    this._render();
    this._root.getElementById('source')?.focus();
  }

  _backToQuote() {
    this._cancelFlow();
    this._render();
    this.refreshQuote();
  }

  _renderFoot() {
    const s = this._s;
    const who = this._$('who');
    const parts = [];
    if (s.wallet?.address && this._mode() !== 'quote-only') {
      parts.push(h('span', { text: `Sending from ${short(s.wallet.address)}` }));
      if (WALLETS[s.wallet.kind] && s.phase === 'quote') {
        parts.push(
          h('button', {
            type: 'button',
            class: 'link',
            onclick: () => {
              s.wallet = null;
              s.connect = 'idle';
              this._render();
            },
          }, 'Disconnect'),
        );
      }
    }
    who.replaceChildren(...parts);
    const brand = this._$('brand');
    brand.href = new URL('docs#guard', this._base()).href;
    if (!brand.firstChild) brand.append(icon('seed'), 'Guarded by Pappus');
    const fine = this._$('fine');
    const to = this._values.to;
    const testnet = this._network() === 'testnet';
    const text = !testnet ? '' : this._isSimulated(to) ? `Testnet: ${to} here is a test coin with a simulated market. The official rate is real.` : 'Testnet: test coins with no value.';
    fine.hidden = !text;
    fine.textContent = text;
  }
}

for (const name of ATTRS) {
  Object.defineProperty(PappusPay.prototype, camel(name), {
    configurable: true,
    get() {
      return this.getAttribute(name);
    },
    set(value) {
      if (value === null || value === undefined) this.removeAttribute(name);
      else this.setAttribute(name, String(value));
    },
  });
}

if (!customElements.get(TAG)) customElements.define(TAG, PappusPay);
