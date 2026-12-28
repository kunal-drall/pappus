// Cash-out to a bank account through a Stellar anchor.
//
//   SEP-1   read the anchor's stellar.toml: its signing key and endpoints
//   SEP-10  the payer's wallet signs the anchor's challenge, proving it holds the account
//   SEP-24  the anchor's own page collects identity and bank details
//
// Pappus never holds funds or keys. The wallet signs the challenge and, later, the
// payment to the anchor. Pappus keeps the anchor's session token (sealed, until it
// expires) only to follow the withdrawal and send webhooks.

import { Account, Asset, Memo, Operation, StrKey, TransactionBuilder, WebAuth, type Transaction } from '@stellar/stellar-sdk';
import { isNetworkName, network, type NetworkConfig, type NetworkName, type Stablecoin } from './config.ts';
import { all, get, newId, run } from './db.ts';
import { PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import { balanceOf, loadAccount } from './horizon.ts';
import { getQuote, sizeForFloor } from './quote.ts';
import { getTransaction } from './payments.ts';
import { emit, seal, unseal } from './webhooks.ts';
import type { ApiKeyContext, Mode } from './context.ts';

// --- Directory ---------------------------------------------------------------------------

export interface AnchorEntry {
  id: string;
  name: string;
  network: NetworkName;
  /** Domain whose stellar.toml and SEP-10 challenges the anchor serves. */
  authDomain: string;
  /** Asset codes (as Pappus names them on this network) the anchor pays out. */
  assets: string[];
  payout: string;
}

// Checked 2026-12-27. Anclap serves its stellar.toml and SEP-10 from api.anclap.com
// (the certificate on anclap.com itself has expired).
export const ANCHORS: AnchorEntry[] = [
  { id: 'anclap', name: 'Anclap', network: 'mainnet', authDomain: 'api.anclap.com', assets: ['ARS', 'PEN'], payout: 'Bank transfer in Argentina or Peru' },
  { id: 'link', name: 'Link', network: 'mainnet', authDomain: 'ngnc.online', assets: ['NGNC'], payout: 'Nigerian bank transfer' },
  {
    id: 'testanchor',
    name: 'Stellar test anchor',
    network: 'testnet',
    authDomain: 'testanchor.stellar.org',
    assets: ['USDC'],
    payout: 'A simulated bank transfer: no real money moves',
  },
];

function anchorFor(net: NetworkConfig, id: unknown): AnchorEntry {
  const entry = ANCHORS.find((a) => a.id === id && a.network === net.name);
  if (!entry) {
    const ids = ANCHORS.filter((a) => a.network === net.name).map((a) => a.id);
    throw new PappusError('UNKNOWN_ANCHOR', `anchor must be one of ${ids.join(', ')} on ${net.name}`);
  }
  return entry;
}

function networkOf(value: unknown): NetworkConfig {
  const name = value ?? 'testnet';
  if (!isNetworkName(name)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  return network(name);
}

function accountOf(value: unknown): string {
  const id = typeof value === 'string' ? value.trim() : '';
  if (!StrKey.isValidEd25519PublicKey(id)) throw new PappusError('INVALID_ACCOUNT', 'account must be a Stellar account (G...)');
  return id;
}

// --- SEP-1: stellar.toml -------------------------------------------------------------------

export interface StellarToml {
  values: Record<string, string>;
  currencies: Array<Record<string, string>>;
}

/**
 * Reads the parts of a stellar.toml Pappus uses: top-level string values and the
 * [[CURRENCIES]] tables. Other tables are skipped.
 */
export function parseStellarToml(text: string): StellarToml {
  const values: Record<string, string> = {};
  const currencies: Array<Record<string, string>> = [];
  let table: Record<string, string> | null = values;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      if (line === '[[CURRENCIES]]') {
        table = {};
        currencies.push(table);
      } else {
        table = null;
      }
      continue;
    }
    const m = /^([A-Za-z0-9_]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|([^#\s]+))/.exec(line);
    if (m && table) table[m[1]] = m[2] ?? m[3] ?? m[4];
  }
  return { values, currencies };
}

interface AnchorInfo {
  signingKey: string;
  webAuth: string;
  transferServer: string;
  currencies: Array<Record<string, string>>;
}

const TOML_MAX_BYTES = 100_000;
const tomlCache = new Map<string, { at: number; info: AnchorInfo | null; error: string | null }>();

async function anchorInfo(net: NetworkConfig, entry: AnchorEntry): Promise<AnchorInfo> {
  const cached = tomlCache.get(entry.authDomain);
  const fresh = cached && Date.now() - cached.at < (cached.info ? 10 * 60_000 : 20_000);
  if (fresh && cached.info) return cached.info;
  if (fresh && cached.error) throw unavailable(entry, cached.error);
  try {
    const res = await fetch(`https://${entry.authDomain}/.well-known/stellar.toml`, { signal: AbortSignal.timeout(12_000) });
    if (!res.ok) throw new Error(`stellar.toml answered ${res.status}`);
    const text = await res.text();
    if (text.length > TOML_MAX_BYTES) throw new Error('stellar.toml is too large');
    const toml = parseStellarToml(text);
    const { SIGNING_KEY, WEB_AUTH_ENDPOINT, TRANSFER_SERVER_SEP0024, NETWORK_PASSPHRASE } = toml.values;
    if (NETWORK_PASSPHRASE && NETWORK_PASSPHRASE !== net.passphrase) throw new Error(`stellar.toml is for another network (${NETWORK_PASSPHRASE})`);
    if (!SIGNING_KEY || !StrKey.isValidEd25519PublicKey(SIGNING_KEY)) throw new Error('stellar.toml has no valid SIGNING_KEY');
    if (!isHttps(WEB_AUTH_ENDPOINT)) throw new Error('stellar.toml has no https WEB_AUTH_ENDPOINT');
    if (!isHttps(TRANSFER_SERVER_SEP0024)) throw new Error('stellar.toml has no https TRANSFER_SERVER_SEP0024');
    const info = {
      signingKey: SIGNING_KEY,
      webAuth: WEB_AUTH_ENDPOINT,
      transferServer: TRANSFER_SERVER_SEP0024.replace(/\/+$/, ''),
      currencies: toml.currencies,
    };
    tomlCache.set(entry.authDomain, { at: Date.now(), info, error: null });
    return info;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    tomlCache.set(entry.authDomain, { at: Date.now(), info: null, error: message });
    throw unavailable(entry, message);
  }
}

const isHttps = (value: string | undefined): value is string => {
  try {
    return !!value && new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
};

const unavailable = (entry: AnchorEntry, why: string) =>
  new PappusError('ANCHOR_UNAVAILABLE', `${entry.name} (${entry.authDomain}) can't be reached for cash-out: ${why}`, 502);

/** Only for tests: forget cached stellar.toml files. */
export function clearAnchorCache() {
  tomlCache.clear();
}

/** The anchor's asset must be the very coin Pappus knows, issuer included, before any money is sent to it. */
function checkAsset(net: NetworkConfig, entry: AnchorEntry, info: AnchorInfo, code: unknown): Stablecoin {
  const coin = typeof code === 'string' && entry.assets.includes(code) ? net.stablecoins[code] : undefined;
  if (!coin) throw new PappusError('UNSUPPORTED_ASSET', `${entry.name} pays out ${entry.assets.join(' or ')} on ${net.name}`);
  const listed = info.currencies.find((c) => c.code === coin.code);
  if (!listed || listed.issuer !== coin.issuer) {
    throw new PappusError('ANCHOR_ASSET_MISMATCH', `${entry.name}'s stellar.toml doesn't list ${coin.code} from ${coin.issuer}; Pappus won't send it there`, 502);
  }
  return coin;
}

// --- Anchor HTTP ----------------------------------------------------------------------------

async function anchorCall<T>(entry: AnchorEntry, url: string, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url, { ...init, headers: { accept: 'application/json', ...init.headers }, signal: AbortSignal.timeout(12_000) });
  } catch (error) {
    throw unavailable(entry, error instanceof Error ? error.message : String(error));
  }
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    // not JSON; the status code says enough
  }
  if (!res.ok) {
    const said = typeof body.error === 'string' ? body.error : `answered ${res.status}`;
    throw new PappusError('ANCHOR_REFUSED', `${entry.name}: ${said}`, res.status >= 500 ? 502 : 422, { anchorStatus: res.status });
  }
  return body as T;
}

const postJson = (body: unknown, token?: string): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
});

// --- SEP-10: challenge ------------------------------------------------------------------------

/**
 * Checks a challenge is a real SEP-10 challenge from this anchor for this account:
 * signed by the anchor's SIGNING_KEY, sequence 0 (so it can never be submitted),
 * inside its time bounds, for the anchor's home and web-auth domains.
 */
function readChallenge(net: NetworkConfig, entry: AnchorEntry, info: AnchorInfo, xdrText: string, account: string) {
  let read: ReturnType<typeof WebAuth.readChallengeTx>;
  try {
    read = WebAuth.readChallengeTx(xdrText, info.signingKey, net.passphrase, entry.authDomain, new URL(info.webAuth).host);
  } catch (error) {
    throw new PappusError('INVALID_CHALLENGE', `not a valid challenge from ${entry.name}: ${error instanceof Error ? error.message : String(error)}`, 422);
  }
  if (read.clientAccountID !== account) throw new PappusError('INVALID_CHALLENGE', `the challenge is for ${read.clientAccountID}, not ${account}`, 422);
  return read.tx;
}

export async function cashoutChallenge(input: { network?: unknown; anchor?: unknown; account?: unknown }) {
  const net = networkOf(input.network);
  const entry = anchorFor(net, input.anchor);
  const account = accountOf(input.account);
  const info = await anchorInfo(net, entry);
  const url = new URL(info.webAuth);
  url.searchParams.set('account', account);
  url.searchParams.set('home_domain', entry.authDomain);
  const body = await anchorCall<{ transaction?: string; network_passphrase?: string }>(entry, url.toString());
  if (!body.transaction) throw new PappusError('ANCHOR_REFUSED', `${entry.name} sent no challenge`, 502);
  if (body.network_passphrase && body.network_passphrase !== net.passphrase) {
    throw new PappusError('INVALID_CHALLENGE', `${entry.name} sent a challenge for another network`, 502);
  }
  const tx = readChallenge(net, entry, info, body.transaction, account);
  return {
    network: net.name,
    networkPassphrase: net.passphrase,
    anchor: { id: entry.id, name: entry.name, homeDomain: entry.authDomain },
    account,
    challenge: body.transaction,
    expiresAt: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
    next: 'Sign the challenge with the account (it has sequence number 0, so it can never be submitted), then POST it to /v1/cashouts.',
  };
}

// --- SEP-24: the withdrawal ------------------------------------------------------------------

export type CashoutStatus = 'needs_info' | 'awaiting_payment' | 'processing' | 'completed' | 'refunded' | 'expired' | 'failed';

const STATUS: Record<string, CashoutStatus> = {
  incomplete: 'needs_info',
  pending_user: 'needs_info',
  pending_customer_info_update: 'needs_info',
  pending_user_transfer_start: 'awaiting_payment',
  pending_user_transfer_complete: 'processing',
  pending_external: 'processing',
  pending_anchor: 'processing',
  pending_stellar: 'processing',
  pending_trust: 'processing',
  completed: 'completed',
  refunded: 'refunded',
  expired: 'expired',
  no_market: 'failed',
  too_small: 'failed',
  too_large: 'failed',
  error: 'failed',
};

export const cashoutStatus = (anchorStatus: string): CashoutStatus => STATUS[anchorStatus] ?? 'processing';
const OPEN: CashoutStatus[] = ['needs_info', 'awaiting_payment', 'processing'];

/** What each status change tells a workspace's webhooks. */
const EVENT_FOR: Partial<Record<CashoutStatus, string>> = {
  awaiting_payment: 'cashout.awaiting_payment',
  completed: 'cashout.completed',
  refunded: 'cashout.failed',
  expired: 'cashout.failed',
  failed: 'cashout.failed',
};

interface CashoutRow {
  id: string;
  workspace_id: string | null;
  mode: Mode | null;
  network: NetworkName;
  anchor: string;
  account: string;
  asset: string;
  amount: string | null;
  anchor_tx_id: string;
  status: CashoutStatus;
  anchor_status: string;
  detail: string | null;
  token: string | null;
  token_expires_at: number | null;
  payment_hash: string | null;
  created_at: number;
  updated_at: number;
  checked_at: number | null;
}

/** The fields of a SEP-24 transaction Pappus keeps and shows. */
interface AnchorTransaction {
  id: string;
  status: string;
  amount_in?: string | null;
  amount_out?: string | null;
  amount_fee?: string | null;
  amount_out_asset?: string | null;
  withdraw_anchor_account?: string | null;
  withdraw_memo?: string | null;
  withdraw_memo_type?: string | null;
  stellar_transaction_id?: string | null;
  external_transaction_id?: string | null;
  message?: string | null;
  completed_at?: string | null;
}

const KEPT: Array<keyof AnchorTransaction> = [
  'id',
  'status',
  'amount_in',
  'amount_out',
  'amount_fee',
  'amount_out_asset',
  'withdraw_anchor_account',
  'withdraw_memo',
  'withdraw_memo_type',
  'stellar_transaction_id',
  'external_transaction_id',
  'message',
  'completed_at',
];

function keep(tx: Record<string, unknown>): AnchorTransaction {
  const kept = Object.fromEntries(KEPT.filter((k) => tx[k] !== undefined && tx[k] !== null).map((k) => [k, String(tx[k])])) as unknown as AnchorTransaction;
  // Newer anchors report the fee as fee_details.total; amount_fee is the older field.
  const details = tx.fee_details as { total?: unknown } | undefined;
  if (kept.amount_fee === undefined && details?.total !== undefined && details.total !== null) kept.amount_fee = String(details.total);
  return kept;
}

/** A JWT's expiry, read without verifying it: Pappus only needs to know when to stop asking. */
export function tokenExpiry(token: string, now = Date.now()): number {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8')) as { exp?: unknown };
    if (typeof payload.exp === 'number' && payload.exp > 0) return payload.exp * 1000;
  } catch {
    // opaque token
  }
  return now + 60 * 60_000;
}

export async function createCashout(
  input: { network?: unknown; anchor?: unknown; account?: unknown; asset?: unknown; amount?: unknown; signedChallenge?: unknown; lang?: unknown },
  key: Pick<ApiKeyContext, 'workspaceId' | 'mode'> | null | undefined,
  now = Date.now(),
) {
  const net = networkOf(input.network);
  const entry = anchorFor(net, input.anchor);
  const account = accountOf(input.account);
  const amount = input.amount === undefined || input.amount === null || input.amount === '' ? null : fromStroops(toStroops(String(input.amount)));
  if (typeof input.signedChallenge !== 'string' || !input.signedChallenge) {
    throw new PappusError('INVALID_CHALLENGE', 'signedChallenge is required: the challenge from /v1/cashouts/challenge, signed by the account');
  }
  const info = await anchorInfo(net, entry);
  const coin = checkAsset(net, entry, info, input.asset);
  readChallenge(net, entry, info, input.signedChallenge, account);

  const auth = await anchorCall<{ token?: string }>(entry, info.webAuth, postJson({ transaction: input.signedChallenge }));
  if (!auth.token) throw new PappusError('ANCHOR_REFUSED', `${entry.name} accepted the challenge but sent no token`, 502);

  const lang = typeof input.lang === 'string' && /^[a-z]{2}(-[A-Z]{2})?$/.test(input.lang) ? input.lang : 'en';
  const started = await anchorCall<{ type?: string; url?: string; id?: string }>(
    entry,
    `${info.transferServer}/transactions/withdraw/interactive`,
    postJson({ asset_code: coin.code, asset_issuer: coin.issuer, account, lang, ...(amount ? { amount } : {}) }, auth.token),
  );
  if (!started.id || !isHttps(started.url)) throw new PappusError('ANCHOR_REFUSED', `${entry.name} didn't start a withdrawal`, 502);

  const id = newId('co');
  run(
    `INSERT INTO cashouts (id, workspace_id, mode, network, anchor, account, asset, amount, anchor_tx_id, status, anchor_status, token, token_expires_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'needs_info', 'incomplete', ?, ?, ?, ?)`,
    id,
    key?.workspaceId ?? null,
    key?.mode ?? null,
    net.name,
    entry.id,
    account,
    coin.code,
    amount,
    started.id,
    seal(auth.token),
    tokenExpiry(auth.token, now),
    now,
    now,
  );
  return {
    ...cashoutJson(getRow(id)),
    // The anchor's page carries a short-lived session: shown once, here, never stored.
    url: started.url,
    next: 'Open url in a popup or new tab. The anchor collects identity and bank details there; then poll GET /v1/cashouts/{id}.',
  };
}

function getRow(id: string): CashoutRow {
  const row = get<CashoutRow>('SELECT * FROM cashouts WHERE id = ?', id);
  if (!row) throw new PappusError('CASHOUT_NOT_FOUND', `no cash-out ${id}`, 404);
  return row;
}

/** "iso4217:ARS" -> "ARS", "stellar:USDC:G…" -> "USDC" (SEP-38 asset names). */
export function assetLabel(value: string | null | undefined): string | null {
  if (!value) return null;
  const [scheme, code] = value.split(':');
  return (scheme === 'iso4217' || scheme === 'stellar') && code ? code : value;
}

export function cashoutJson(row: CashoutRow) {
  const entry = ANCHORS.find((a) => a.id === row.anchor);
  const detail = row.detail ? (JSON.parse(row.detail) as AnchorTransaction) : null;
  const net = network(row.network);
  const coin = net.stablecoins[row.asset];
  return {
    id: row.id,
    object: 'cashout',
    network: row.network,
    anchor: { id: row.anchor, name: entry?.name ?? row.anchor, homeDomain: entry?.authDomain ?? null, payout: entry?.payout ?? null },
    account: row.account,
    asset: { code: row.asset, issuer: coin?.issuer ?? null },
    amount: row.amount,
    status: row.status,
    anchorStatus: row.anchor_status,
    anchorTransactionId: row.anchor_tx_id,
    amountIn: detail?.amount_in ?? null,
    amountOut: detail?.amount_out ?? null,
    amountOutCurrency: assetLabel(detail?.amount_out_asset),
    amountFee: detail?.amount_fee ?? null,
    message: detail?.message ?? null,
    // What to send the anchor, once it's ready for the money.
    payment:
      row.status === 'awaiting_payment' && detail?.withdraw_anchor_account && detail.amount_in
        ? {
            destination: detail.withdraw_anchor_account,
            amount: detail.amount_in,
            memo: detail.withdraw_memo ?? null,
            memoType: detail.withdraw_memo_type ?? null,
          }
        : null,
    // The anchor's record of the payment; failing that, the one Pappus built, but only once the
    // anchor has moved past waiting for it: a built payment may never have been signed or sent.
    stellarTransaction: detail?.stellar_transaction_id ?? (row.status === 'needs_info' || row.status === 'awaiting_payment' ? null : row.payment_hash) ?? null,
    tracking: OPEN.includes(row.status) ? (row.token && (row.token_expires_at ?? 0) > Date.now() ? 'active' : 'stopped') : 'done',
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

/** Asks the anchor where the withdrawal stands and records any change. Emits a webhook on each change that matters. */
export async function refreshCashout(id: string, now = Date.now()) {
  const row = getRow(id);
  if (!OPEN.includes(row.status) || !row.token || (row.token_expires_at ?? 0) <= now) return row;
  const net = network(row.network);
  const entry = anchorFor(net, row.anchor);
  run('UPDATE cashouts SET checked_at = ? WHERE id = ?', now, id);
  const info = await anchorInfo(net, entry);
  const url = new URL(`${info.transferServer}/transaction`);
  url.searchParams.set('id', row.anchor_tx_id);
  const body = await anchorCall<{ transaction?: Record<string, unknown> }>(entry, url.toString(), { headers: { authorization: `Bearer ${unseal(row.token)}` } });
  if (!body.transaction || typeof body.transaction.status !== 'string') return row;
  const tx = keep(body.transaction);
  const status = cashoutStatus(tx.status);
  const detail = JSON.stringify(tx);
  if (tx.status === row.anchor_status && detail === row.detail) return row;
  // Once the withdrawal is over, the anchor session is no longer needed.
  const done = !OPEN.includes(status);
  // Written only if nobody else recorded a change since this row was read, so two
  // refreshes racing each other (a poll and the watcher) can't announce it twice.
  const changed = run(
    `UPDATE cashouts SET status = ?, anchor_status = ?, detail = ?, updated_at = ?, token = CASE WHEN ? THEN NULL ELSE token END
     WHERE id = ? AND status = ? AND anchor_status IS ? AND detail IS ?`,
    status,
    tx.status,
    detail,
    now,
    done ? 1 : 0,
    id,
    row.status,
    row.anchor_status,
    row.detail,
  );
  const next = getRow(id);
  if (Number(changed.changes) === 0) return next;
  const event = status !== row.status ? EVENT_FOR[status] : undefined;
  if (event && next.workspace_id && next.mode) emit(next.workspace_id, next.mode, event, cashoutJson(next), now);
  return next;
}

/** A cash-out by id. The id is unguessable; with a key, it must be the workspace's own. */
export async function getCashout(id: string, key: Pick<ApiKeyContext, 'workspaceId'> | null | undefined, now = Date.now()) {
  let row = getRow(id);
  if (row.workspace_id && key && key.workspaceId !== row.workspace_id) throw new PappusError('CASHOUT_NOT_FOUND', `no cash-out ${id}`, 404);
  if (OPEN.includes(row.status) && now - (row.checked_at ?? 0) > 5_000) {
    row = await refreshCashout(id, now).catch(() => getRow(id));
  }
  return cashoutJson(row);
}

export function listCashouts(workspaceId: string, mode: Mode, options: { before?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(Math.floor(options.limit ?? 25), 1), 100);
  const cursor = options.before ? get<CashoutRow>('SELECT created_at, id FROM cashouts WHERE id = ? AND workspace_id = ?', options.before, workspaceId) : undefined;
  const rows = cursor
    ? all<CashoutRow>(
        'SELECT * FROM cashouts WHERE workspace_id = ? AND mode = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?',
        workspaceId,
        mode,
        cursor.created_at,
        cursor.created_at,
        cursor.id,
        limit + 1,
      )
    : all<CashoutRow>('SELECT * FROM cashouts WHERE workspace_id = ? AND mode = ? ORDER BY created_at DESC, id DESC LIMIT ?', workspaceId, mode, limit + 1);
  return { object: 'list', data: rows.slice(0, limit).map(cashoutJson), hasMore: rows.length > limit };
}

/** The watcher: follows open cash-outs whose anchor session is still valid. */
export async function checkCashouts(now = Date.now()) {
  const open = all<{ id: string }>(
    `SELECT id FROM cashouts WHERE status IN ('needs_info', 'awaiting_payment', 'processing') AND token IS NOT NULL AND token_expires_at > ?
       AND (checked_at IS NULL OR checked_at < ?) ORDER BY checked_at LIMIT 25`,
    now,
    now - 20_000,
  );
  for (const c of open) await refreshCashout(c.id, now).catch(() => undefined);
}

// --- The payment to the anchor -----------------------------------------------------------------

const TX_TIMEOUT_SEC = 300;
const MAX_FEE_STROOPS = '10000';

const MAX_UINT64 = 18_446_744_073_709_551_615n;

/** The anchor's memo, checked for its type; null if it sent none. Throws ANCHOR_REFUSED on one Stellar can't carry. */
export function anchorMemo(type: string | null | undefined, value: string | null | undefined): Memo | null {
  if (!value) return null;
  const refuse = (why: string) => new PappusError('ANCHOR_REFUSED', `the anchor's memo ${why}, so Pappus won't build the payment`, 502);
  if (type === 'id') {
    if (!/^\d{1,20}$/.test(value) || BigInt(value) > MAX_UINT64) throw refuse('is not a valid id');
    return Memo.id(value);
  }
  if (type === 'hash') {
    const bytes = Buffer.from(value, 'base64');
    if (bytes.length !== 32) throw refuse('is not a 32-byte hash');
    return Memo.hash(bytes.toString('hex'));
  }
  if (Buffer.byteLength(value, 'utf8') > 28) throw refuse('is longer than 28 bytes');
  return Memo.text(value);
}

/**
 * The anchor's payment instructions, checked before Pappus builds anything from them:
 * a Stellar account, a positive amount with at most 7 decimals, and no more than the
 * amount the cash-out was started with.
 */
export function anchorPayment(row: Pick<CashoutRow, 'amount'>, p: { destination: string; amount: string; memo: string | null; memoType: string | null }) {
  const refuse = (why: string) => new PappusError('ANCHOR_REFUSED', `the anchor asked for a payment Pappus won't send: ${why}`, 502);
  if (!StrKey.isValidEd25519PublicKey(p.destination) && !StrKey.isValidMed25519PublicKey(p.destination)) throw refuse(`${p.destination} is not a Stellar account`);
  let amount: bigint;
  try {
    amount = toStroops(p.amount);
  } catch {
    throw refuse(`${p.amount} is not an amount`);
  }
  if (amount <= 0n) throw refuse('the amount is zero');
  if (row.amount && amount > toStroops(row.amount)) {
    throw refuse(`it asks for ${p.amount}, more than the ${row.amount} this cash-out was started with; start a new cash-out for the larger amount`);
  }
  return { destination: p.destination, amount, memo: anchorMemo(p.memoType, p.memo) };
}

export interface CashoutTransactionPlan {
  source: string;
  sequence: string;
  coin: Stablecoin;
  destination: string;
  amount: bigint;
  memo: Memo | null;
  /** Converts `from` into the payout coin first, guarded: the network refuses it below `destMin`. */
  conversion?: { from: Stablecoin; sendAmount: bigint; destMin: bigint; path: Array<{ code: string; issuer: string | null }> };
}

/**
 * One transaction: optionally a guarded path payment from `from` into the payout coin,
 * back to the payer, then the payment to the anchor. If the market can't pay the floor,
 * the network fails the whole transaction and nothing reaches the anchor.
 */
export function buildCashoutTransaction(net: NetworkConfig, plan: CashoutTransactionPlan): Transaction {
  const builder = new TransactionBuilder(new Account(plan.source, plan.sequence), { fee: MAX_FEE_STROOPS, networkPassphrase: net.passphrase });
  const payout = new Asset(plan.coin.code, plan.coin.issuer);
  if (plan.conversion) {
    builder.addOperation(
      Operation.pathPaymentStrictSend({
        sendAsset: new Asset(plan.conversion.from.code, plan.conversion.from.issuer),
        sendAmount: fromStroops(plan.conversion.sendAmount),
        destination: plan.source,
        destAsset: payout,
        destMin: fromStroops(plan.conversion.destMin),
        path: plan.conversion.path.map((p) => (p.issuer === null ? Asset.native() : new Asset(p.code, p.issuer))),
      }),
    );
  }
  builder.addOperation(Operation.payment({ destination: plan.destination, asset: payout, amount: fromStroops(plan.amount) }));
  if (plan.memo) builder.addMemo(plan.memo);
  return builder.setTimeout(TX_TIMEOUT_SEC).build();
}

export { sizeForFloor as sizeConversion } from './quote.ts';

export async function cashoutTransaction(id: string, input: { from?: unknown }, key: Pick<ApiKeyContext, 'workspaceId'> | null | undefined, now = Date.now()) {
  let row = getRow(id);
  if (row.workspace_id && key && key.workspaceId !== row.workspace_id) throw new PappusError('CASHOUT_NOT_FOUND', `no cash-out ${id}`, 404);
  if (row.status !== 'awaiting_payment') row = await refreshCashout(id, now).catch(() => row);
  const view = cashoutJson(row);
  if (row.status !== 'awaiting_payment' || !view.payment) {
    throw new PappusError('CASHOUT_NOT_READY', `the anchor isn't waiting for a payment (status ${row.status}); finish the anchor's form first`, 409);
  }
  const net = network(row.network);
  const coin = net.stablecoins[row.asset];
  const pay = anchorPayment(row, view.payment);
  const amount = pay.amount;
  // A payment already built for this cash-out that reached a ledger is the payment:
  // the anchor just hasn't seen it yet. One that hasn't landed can be rebuilt, since
  // the new one reuses its sequence number and at most one of them can ever land.
  if (row.payment_hash) {
    const sent = await getTransaction(net.name, row.payment_hash).catch((error: unknown) => {
      if (error instanceof PappusError && error.code === 'NOT_FOUND') return null;
      throw error;
    });
    if (sent?.successful === true) {
      throw new PappusError('CASHOUT_PAYMENT_SENT', `the payment for this cash-out is in ledger ${sent.ledger}; the anchor pays out once it sees it`, 409, { hash: row.payment_hash });
    }
  }
  const sender = await loadAccount(net, row.account);
  if (!sender) throw new PappusError('SOURCE_NOT_FOUND', `${row.account} does not exist on ${net.name}`, 404);

  const fromCode = typeof input.from === 'string' && input.from !== coin.code ? input.from : null;
  let conversion: CashoutTransactionPlan['conversion'];
  let quote: { from: string; sendAmount: string; floor: string; expectedOut: string } | null = null;
  if (fromCode) {
    // Size the conversion from a probe quote, then quote that size for real and check its floor covers the payout.
    const probe = await getQuote({ network: net.name, from: fromCode, to: coin.code, amount: '10' });
    if (probe.minOut === null) throw new PappusError('NO_REFERENCE', probe.reason ?? 'no reference price for the conversion', 422);
    const sendAmount = sizeForFloor(amount, probe.netIn, probe.minOut);
    const q = await getQuote({ network: net.name, from: fromCode, to: coin.code, amount: fromStroops(sendAmount) });
    if (q.verdict !== 'ok' || !q.best || q.minOut === null || q.minOut < amount) {
      throw new PappusError('NO_SAFE_ROUTE', q.reason ?? `no route converts ${fromStroops(sendAmount)} ${fromCode} into ${view.payment.amount} ${coin.code} above the guard floor`, 422);
    }
    const have = balanceOf(sender, q.from);
    if (have === null || have < sendAmount) {
      throw new PappusError('INSUFFICIENT_BALANCE', `${row.account} needs ${fromStroops(sendAmount)} ${fromCode} for this cash-out`, 422);
    }
    conversion = { from: q.from, sendAmount, destMin: q.minOut, path: q.best.path };
    quote = { from: fromCode, sendAmount: fromStroops(sendAmount), floor: fromStroops(q.minOut), expectedOut: fromStroops(q.best.amountOut) };
  } else {
    const have = balanceOf(sender, coin);
    if (have === null) throw new PappusError('SOURCE_NO_TRUSTLINE', `${row.account} has no ${coin.code} trustline`, 422);
    if (have < amount) throw new PappusError('INSUFFICIENT_BALANCE', `${row.account} holds ${fromStroops(have)} ${coin.code}, needs ${view.payment.amount}`, 422);
  }

  const tx = buildCashoutTransaction(net, {
    source: row.account,
    sequence: sender.sequence,
    coin,
    destination: pay.destination,
    amount,
    memo: pay.memo,
    conversion,
  });
  const hash = Buffer.from(tx.hash()).toString('hex');
  run('UPDATE cashouts SET payment_hash = ?, updated_at = ? WHERE id = ?', hash, now, id);
  return {
    network: net.name,
    networkPassphrase: net.passphrase,
    xdr: tx.toXDR(),
    hash,
    conversion: quote,
    pays: { destination: view.payment.destination, amount: view.payment.amount, asset: coin.code, memo: view.payment.memo },
    expiresAt: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
    next: 'Sign the xdr with the account, then POST it to /v1/transactions. The anchor pays out once it sees the payment.',
  };
}

// --- Directory with live terms ------------------------------------------------------------------

export async function listAnchors(input: { network?: unknown }) {
  const net = networkOf(input.network ?? 'mainnet');
  const anchors = await Promise.all(
    ANCHORS.filter((a) => a.network === net.name).map(async (entry) => {
      try {
        const info = await anchorInfo(net, entry);
        const terms = await anchorCall<{ withdraw?: Record<string, { enabled?: boolean; min_amount?: number; max_amount?: number; fee_fixed?: number; fee_percent?: number }> }>(
          entry,
          `${info.transferServer}/info`,
        ).catch(() => ({ withdraw: undefined }));
        return {
          id: entry.id,
          name: entry.name,
          homeDomain: entry.authDomain,
          payout: entry.payout,
          available: true,
          assets: entry.assets.map((code) => {
            const w = terms.withdraw?.[code];
            const listed = info.currencies.some((c) => c.code === code && c.issuer === net.stablecoins[code]?.issuer);
            return {
              code,
              issuer: net.stablecoins[code]?.issuer ?? null,
              enabled: listed && (w?.enabled ?? false),
              minAmount: typeof w?.min_amount === 'number' ? String(w.min_amount) : null,
              maxAmount: typeof w?.max_amount === 'number' ? String(w.max_amount) : null,
            };
          }),
          error: null,
        };
      } catch (error) {
        return { id: entry.id, name: entry.name, homeDomain: entry.authDomain, payout: entry.payout, available: false, assets: [], error: error instanceof Error ? error.message : String(error) };
      }
    }),
  );
  return { network: net.name, anchors };
}
