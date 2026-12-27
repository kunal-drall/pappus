// Payment links: a price in one stablecoin, payable from any coin Pappus can route,
// on a hosted checkout page at /pay/{id}. The payer's wallet signs; the merchant
// receives at least the price, because the price is the payment's destMin.

import { StrKey } from '@stellar/stellar-sdk';
import { isNetworkName, network, type NetworkConfig, type Stablecoin } from './config.ts';
import { all, get, newId, run } from './db.ts';
import { PappusError } from './errors.ts';
import { fromStroops, toStroops } from './amount.ts';
import { balanceOf, loadAccount } from './horizon.ts';
import { buildGuardedPathPayment, buildPayment } from './payments.ts';
import { getQuote, sizeForFloor } from './quote.ts';
import { requireReturnUrl } from './grants.ts';
import { trackBuiltPayment } from './ledger.ts';
import { publicOrigin, type ApiKeyContext, type Mode } from './context.ts';

const MAX_LABEL = 60;
const MAX_DESCRIPTION = 280;
const MAX_LINKS = 500;
/** A link's price is capped so a typo can't ask a payer for millions. */
const MAX_PRICE = toStroops('1000000');

interface LinkRow {
  id: string;
  workspace_id: string;
  mode: Mode;
  network: string;
  label: string;
  description: string | null;
  to_code: string;
  amount: string;
  destination: string;
  memo: string | null;
  return_url: string | null;
  active: number;
  created_at: number;
  updated_at: number;
}

const iso = (ms: number) => new Date(ms).toISOString();
const plainText = (value: string) => !/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(value);

function requireLabel(value: unknown): string {
  const label = typeof value === 'string' ? value.trim() : '';
  if (!label || label.length > MAX_LABEL || !plainText(label) || label.includes('\n')) {
    throw new PappusError('INVALID_LABEL', `label must say what the payer pays for, 1 to ${MAX_LABEL} characters, e.g. "Annual plan"`);
  }
  return label;
}

function optionalDescription(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text || text.length > MAX_DESCRIPTION || !plainText(text)) {
    throw new PappusError('INVALID_DESCRIPTION', `description must be plain text of at most ${MAX_DESCRIPTION} characters`);
  }
  return text;
}

function optionalMemo(value: unknown): string | null {
  if (value === undefined || value === null || value === '') return null;
  const memo = String(value);
  if (Buffer.byteLength(memo, 'utf8') > 28) throw new PappusError('INVALID_MEMO', 'memo must be at most 28 bytes');
  return memo;
}

function coinOf(net: NetworkConfig, code: unknown, field: string): Stablecoin {
  const coin = typeof code === 'string' ? net.stablecoins[code] : undefined;
  if (!coin) {
    throw new PappusError('UNSUPPORTED_ASSET', `${field} must be one of ${Object.keys(net.stablecoins).join(', ')} on ${net.name}`);
  }
  return coin;
}

function linkRow(id: string): LinkRow {
  const row = typeof id === 'string' ? get<LinkRow>('SELECT * FROM payment_links WHERE id = ?', id) : undefined;
  if (!row) throw new PappusError('LINK_NOT_FOUND', `no payment link ${id}`, 404);
  return row;
}

function ownRow(key: Pick<ApiKeyContext, 'workspaceId' | 'mode'>, id: string): LinkRow {
  const row = linkRow(id);
  if (row.workspace_id !== key.workspaceId || row.mode !== key.mode) throw new PappusError('LINK_NOT_FOUND', `no payment link ${id}`, 404);
  return row;
}

export const linkUrl = (id: string) => `${publicOrigin()}/pay/${encodeURIComponent(id)}`;

/** What the workspace sees: the link, and what has been paid through it. */
export function linkJson(row: LinkRow) {
  const paid = get<{ count: number; total: string | null }>(
    "SELECT COUNT(*) AS count, group_concat(COALESCE(delivered, dest_min), ',') AS total FROM payments WHERE link_id = ? AND status = 'succeeded'",
    row.id,
  )!;
  const total = (paid.total ?? '')
    .split(',')
    .filter(Boolean)
    .reduce((sum, v) => sum + toStroops(v), 0n);
  return {
    ...checkoutJson(row),
    mode: row.mode,
    destination: row.destination,
    memo: row.memo,
    paid: { count: paid.count, total: fromStroops(total) },
    updatedAt: iso(row.updated_at),
  };
}

/** What the payer's checkout page sees. */
export function checkoutJson(row: LinkRow) {
  const merchant = get<{ name: string }>('SELECT name FROM workspaces WHERE id = ?', row.workspace_id);
  const net = network(row.network as 'testnet' | 'mainnet');
  return {
    id: row.id,
    object: 'payment_link',
    url: linkUrl(row.id),
    network: row.network,
    active: row.active === 1,
    merchant: merchant?.name ?? null,
    label: row.label,
    description: row.description,
    amount: row.amount,
    currency: row.to_code,
    issuer: net.stablecoins[row.to_code]?.issuer ?? null,
    /** The last characters of the address being paid, so the payer can match it in their wallet. */
    destinationHint: `${row.destination.slice(0, 4)}…${row.destination.slice(-4)}`,
    /** Where the checkout page sends the payer after paying, with pappus_payment and pappus_link added. */
    returnUrl: row.return_url,
    createdAt: iso(row.created_at),
  };
}

export async function createLink(
  key: Pick<ApiKeyContext, 'workspaceId' | 'mode'>,
  input: { label?: unknown; description?: unknown; amount?: unknown; currency?: unknown; destination?: unknown; memo?: unknown; returnUrl?: unknown; network?: unknown },
  now = Date.now(),
) {
  const netName = input.network ?? (key.mode === 'live' ? 'mainnet' : 'testnet');
  if (!isNetworkName(netName)) throw new PappusError('INVALID_NETWORK', 'network must be "testnet" or "mainnet"');
  if ((netName === 'mainnet') !== (key.mode === 'live')) {
    throw new PappusError('KEY_MODE_MISMATCH', `${key.mode} links are on ${key.mode === 'live' ? 'mainnet' : 'testnet'}`, 403);
  }
  const net = network(netName);
  const label = requireLabel(input.label);
  const description = optionalDescription(input.description);
  const coin = coinOf(net, input.currency, 'currency');
  const amount = toStroops(String(input.amount ?? ''), 'amount');
  if (amount > MAX_PRICE) throw new PappusError('INVALID_AMOUNT', `amount must be at most ${fromStroops(MAX_PRICE)}`);
  const destination = typeof input.destination === 'string' ? input.destination.trim() : '';
  if (!StrKey.isValidEd25519PublicKey(destination)) throw new PappusError('INVALID_ACCOUNT', 'destination must be a Stellar account (G...)');
  const memo = optionalMemo(input.memo);
  const returnUrl = requireReturnUrl(input.returnUrl);

  // The merchant's account must be able to receive the coin, or every payment would fail.
  if (destination !== coin.issuer) {
    const receiver = await loadAccount(net, destination);
    if (!receiver) throw new PappusError('DESTINATION_NOT_FOUND', `${destination} does not exist on ${net.name}`, 422);
    if (balanceOf(receiver, coin) === null) throw new PappusError('DESTINATION_NO_TRUSTLINE', `${destination} has no ${coin.code} trustline`, 422);
  }
  const count = get<{ n: number }>('SELECT COUNT(*) AS n FROM payment_links WHERE workspace_id = ? AND mode = ?', key.workspaceId, key.mode)!.n;
  if (count >= MAX_LINKS) throw new PappusError('TOO_MANY_LINKS', `a workspace can have ${MAX_LINKS} links in each mode; switch off ones you no longer use`, 409);

  const id = newId('pl', 16);
  run(
    `INSERT INTO payment_links (id, workspace_id, mode, network, label, description, to_code, amount, destination, memo, return_url, active, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    id,
    key.workspaceId,
    key.mode,
    net.name,
    label,
    description,
    coin.code,
    fromStroops(amount),
    destination,
    memo,
    returnUrl,
    now,
    now,
  );
  return linkJson(linkRow(id));
}

export function listLinks(key: Pick<ApiKeyContext, 'workspaceId' | 'mode'>, options: { before?: string; limit?: number } = {}) {
  const limit = Math.min(Math.max(Math.floor(options.limit ?? 25), 1), 100);
  const cursor = options.before
    ? get<LinkRow>('SELECT created_at, id FROM payment_links WHERE id = ? AND workspace_id = ?', options.before, key.workspaceId)
    : undefined;
  const rows = cursor
    ? all<LinkRow>(
        'SELECT * FROM payment_links WHERE workspace_id = ? AND mode = ? AND (created_at < ? OR (created_at = ? AND id < ?)) ORDER BY created_at DESC, id DESC LIMIT ?',
        key.workspaceId,
        key.mode,
        cursor.created_at,
        cursor.created_at,
        cursor.id,
        limit + 1,
      )
    : all<LinkRow>('SELECT * FROM payment_links WHERE workspace_id = ? AND mode = ? ORDER BY created_at DESC, id DESC LIMIT ?', key.workspaceId, key.mode, limit + 1);
  return { object: 'list', data: rows.slice(0, limit).map(linkJson), hasMore: rows.length > limit };
}

/** A link by id: the full record for its own workspace's keys, the checkout view for anyone else. */
export function getLink(id: string, key: Pick<ApiKeyContext, 'workspaceId' | 'mode'> | null | undefined) {
  const row = linkRow(id);
  return key && key.workspaceId === row.workspace_id && key.mode === row.mode ? linkJson(row) : checkoutJson(row);
}

export function updateLink(key: Pick<ApiKeyContext, 'workspaceId' | 'mode'>, id: string, input: { active?: unknown; label?: unknown; description?: unknown }, now = Date.now()) {
  const row = ownRow(key, id);
  if (input.active !== undefined && typeof input.active !== 'boolean') throw new PappusError('INVALID_ARGUMENTS', 'active must be true or false');
  const active = input.active === undefined ? row.active : input.active ? 1 : 0;
  const label = input.label === undefined ? row.label : requireLabel(input.label);
  const description = input.description === undefined ? row.description : optionalDescription(input.description);
  run('UPDATE payment_links SET active = ?, label = ?, description = ?, updated_at = ? WHERE id = ?', active, label, description, now, row.id);
  return linkJson(linkRow(row.id));
}

/**
 * The payment for one payer: an unsigned transaction that pays the link's price.
 * In the link's coin it is a plain payment; from another coin it is a guarded
 * conversion sized so its floor alone covers the price. The floor is the payment's
 * destMin, so the network refuses to settle for less than the price.
 */
export async function linkPayment(id: string, input: { source?: unknown; from?: unknown }, now = Date.now()) {
  const row = linkRow(id);
  if (row.active !== 1) throw new PappusError('LINK_INACTIVE', 'this payment link has been switched off by the merchant', 410);
  const net = network(row.network as 'testnet' | 'mainnet');
  const to = coinOf(net, row.to_code, 'currency');
  const from = input.from === undefined || input.from === null || input.from === '' ? to : coinOf(net, input.from, 'from');
  const source = typeof input.source === 'string' ? input.source.trim() : '';
  if (!StrKey.isValidEd25519PublicKey(source)) throw new PappusError('INVALID_ACCOUNT', 'source must be a Stellar account (G...)');
  const price = toStroops(row.amount);
  const owner = { workspaceId: row.workspace_id, mode: row.mode, id: null };

  if (from.code === to.code) {
    const sender = await loadAccount(net, source);
    if (!sender) throw new PappusError('SOURCE_NOT_FOUND', `${source} does not exist on ${net.name}`, 404);
    const have = balanceOf(sender, to);
    if (have === null) throw new PappusError('SOURCE_NO_TRUSTLINE', `${source} has no ${to.code} trustline`, 422);
    if (have < price) throw new PappusError('INSUFFICIENT_BALANCE', `${source} holds ${fromStroops(have)} ${to.code}, needs ${row.amount}`, 422);
    // Same coin in and out: a path payment with an empty path is a plain payment whose floor is the price.
    const tx = buildGuardedPathPayment(net, {
      source,
      sequence: sender.sequence,
      destination: row.destination,
      from: to,
      to,
      amountIn: price,
      destMin: price,
      path: [],
      memo: row.memo ?? undefined,
    });
    const built = {
      network: net.name,
      networkPassphrase: net.passphrase,
      xdr: tx.toXDR(),
      hash: Buffer.from(tx.hash()).toString('hex'),
      destMin: row.amount,
      expectedOut: row.amount,
      expiresAt: new Date(Number(tx.timeBounds?.maxTime ?? 0) * 1000).toISOString(),
    };
    trackBuiltPayment(owner, { ...built, quote: { from: to.code, to: to.code, amount: row.amount } }, { source, destination: row.destination }, now, row.id);
    return checkoutPaymentJson(row, built, { coin: to.code, amount: row.amount });
  }

  // Size the conversion from a probe quote, then quote that size for real and lock its floor.
  const probe = await getQuote({ network: net.name, from: from.code, to: to.code, amount: '10' });
  if (probe.minOut === null) throw new PappusError('NO_REFERENCE', probe.reason ?? `no reference price for ${from.code} to ${to.code}`, 422);
  const send = sizeForFloor(price, probe.netIn, probe.minOut);
  const quote = await getQuote({ network: net.name, from: from.code, to: to.code, amount: fromStroops(send) });
  if (quote.verdict !== 'ok' || !quote.id || quote.minOut === null || quote.minOut < price) {
    throw new PappusError('NO_SAFE_ROUTE', quote.reason ?? `no route converts ${from.code} into ${row.amount} ${to.code} above the guard floor right now`, 422);
  }
  const built = await buildPayment({ quoteId: quote.id, source, destination: row.destination, memo: row.memo ?? undefined });
  trackBuiltPayment(owner, { ...built, quote: { from: from.code, to: to.code, amount: fromStroops(send) } }, { source, destination: row.destination }, now, row.id);
  return checkoutPaymentJson(row, built, { coin: from.code, amount: fromStroops(send) });
}

function checkoutPaymentJson(
  row: LinkRow,
  built: { network: string; networkPassphrase: string; xdr: string; hash: string; destMin: string; expectedOut: string; expiresAt: string },
  pays: { coin: string; amount: string },
) {
  return {
    network: built.network,
    networkPassphrase: built.networkPassphrase,
    xdr: built.xdr,
    hash: built.hash,
    pays,
    receives: { coin: row.to_code, atLeast: built.destMin, expected: built.expectedOut },
    expiresAt: built.expiresAt,
    receipt: `${publicOrigin()}/t/${built.hash}?network=${built.network}`,
    next: 'Sign the xdr with the source account, then POST it to /v1/transactions.',
  };
}
