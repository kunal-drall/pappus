// Checks, in the browser, what an owner or agent key is about to sign.
//
// POST /v1/accounts/:a/calls returns `authEntry` (the Soroban authorization the
// network will check) and `payload` (the 32 bytes to sign). A signature is only as
// safe as that pair: a faulty or compromised server could describe one action and
// hand over the payload of another. So before signing, this reads the entry, checks
// it is the requested action on this account, and recomputes the payload from it:
//
//   payload = SHA-256(HashIdPreimage::SorobanAuthorization{ networkId, nonce,
//                     signatureExpirationLedger, invocation })        (credentials v1)
//   payload = SHA-256(HashIdPreimage::SorobanAuthorizationWithAddress{ ...,
//                     address, invocation })                          (credentials v2)
//
// Only the few XDR shapes these calls use are read; anything else is refused.

const TESTNET_PASSPHRASE = 'Test SDF Network ; September 2015';
const ENVELOPE_SOROBAN_AUTHORIZATION = 9;
const ENVELOPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS = 10;
const STROOPS = 10_000_000n;

export class AuthCheckError extends Error {
  constructor(message) {
    super(`Not signed: ${message}`);
    this.code = 'AUTH_MISMATCH';
  }
}

const fail = (message) => {
  throw new AuthCheckError(message);
};

// --- Bytes --------------------------------------------------------------------------

const unhex = (text) => Uint8Array.from(String(text ?? '').match(/.{2}/g) ?? [], (b) => parseInt(b, 16));
const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
const same = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);

function fromBase64(text) {
  try {
    return Uint8Array.from(atob(String(text ?? '')), (c) => c.charCodeAt(0));
  } catch {
    return fail('the authorization isn’t valid base64');
  }
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** The 32-byte key inside a Stellar address (G… account or C… contract). */
export function addressBytes(address) {
  const text = String(address ?? '');
  let bits = 0;
  let value = 0;
  const out = [];
  for (const c of text) {
    const v = BASE32.indexOf(c);
    if (v < 0) return fail(`${text.slice(0, 8)}… isn’t a Stellar address`);
    value = (value << 5) | v;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  // version byte, 32-byte key, 2-byte checksum
  if (out.length !== 35) return fail(`${text.slice(0, 8)}… isn’t a Stellar address`);
  return { version: out[0], key: Uint8Array.from(out.slice(1, 33)) };
}

/** A cursor over XDR bytes: big-endian, four-byte aligned. */
class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this.at = 0;
  }
  need(n) {
    if (this.at + n > this.bytes.length) fail('the authorization is cut short');
  }
  u32() {
    this.need(4);
    const v = this.view.getUint32(this.at);
    this.at += 4;
    return v;
  }
  i32() {
    this.need(4);
    const v = this.view.getInt32(this.at);
    this.at += 4;
    return v;
  }
  take(n) {
    this.need(n);
    const out = this.bytes.subarray(this.at, this.at + n);
    this.at += n;
    return out;
  }
  opaque() {
    const n = this.u32();
    const out = this.take(n);
    this.take((4 - (n % 4)) % 4);
    return out;
  }
  bool() {
    const v = this.u32();
    if (v > 1) fail('the authorization has a malformed flag');
    return v === 1;
  }
}

// --- The XDR shapes these calls use ---------------------------------------------------

/** SCAddress: { kind, key } for accounts and contracts; other kinds are skipped. */
function readAddress(r) {
  const type = r.i32();
  if (type === 0) {
    if (r.i32() !== 0) fail('the authorization names an unknown key type');
    return { kind: 'account', key: r.take(32) };
  }
  if (type === 1) return { kind: 'contract', key: r.take(32) };
  if (type === 2) return { kind: 'muxed', key: r.take(40) };
  if (type === 3) {
    r.i32();
    return { kind: 'claimable-balance', key: r.take(32) };
  }
  if (type === 4) return { kind: 'liquidity-pool', key: r.take(32) };
  if (type === 5) return { kind: 'muxed-contract', key: r.take(40) };
  return fail('the authorization names an unknown address type');
}

/** Reads one SCVal; returns the few kinds the checks compare, and skips the rest exactly. */
function readVal(r) {
  const type = r.i32();
  switch (type) {
    case 0: // bool
    case 3: // u32
    case 4: // i32
      r.take(4);
      return { type };
    case 5: // u64
      return { type, u64: (BigInt(r.u32()) << 32n) | BigInt(r.u32()) };
    case 1: // void
    case 20: // ledger key: contract instance
      return { type };
    case 2: // error: kind and code
      r.take(8);
      return { type };
    case 6: // i64
    case 7: // timepoint
    case 8: // duration
    case 21: // ledger key: nonce
      r.take(8);
      return { type };
    case 9: // u128
      r.take(16);
      return { type };
    case 10: {
      // i128: hi (int64), lo (uint64)
      const hi = BigInt.asIntN(64, (BigInt(r.u32()) << 32n) | BigInt(r.u32()));
      const lo = (BigInt(r.u32()) << 32n) | BigInt(r.u32());
      return { type, i128: (hi << 64n) | lo };
    }
    case 11: // u256
    case 12: // i256
      r.take(32);
      return { type };
    case 13: // bytes
      return { type, bytes: r.opaque() };
    case 14: // string
    case 15: // symbol
    case 22: // executable tag
      return { type, text: new TextDecoder().decode(r.opaque()) };
    case 16: {
      // vec (optional)
      const items = [];
      if (r.bool()) for (let n = r.u32(); n > 0; n--) items.push(readVal(r));
      return { type, items };
    }
    case 17: {
      // map (optional)
      const entries = [];
      if (r.bool()) for (let n = r.u32(); n > 0; n--) entries.push([readVal(r), readVal(r)]);
      return { type, entries };
    }
    case 18: // address
      return { type, address: readAddress(r) };
    case 19: {
      // contract instance: executable, then an optional storage map
      const executable = r.i32();
      if (executable === 0) r.take(32);
      else if (executable !== 1) fail('the authorization has an unknown contract executable');
      if (r.bool()) for (let n = r.u32(); n > 0; n--) (readVal(r), readVal(r));
      return { type };
    }
    default:
      return fail('the authorization has a value of an unknown type');
  }
}

/** SorobanAuthorizedInvocation: the contract call and its sub-invocations. */
function readInvocation(r) {
  if (r.i32() !== 0) fail('the authorization isn’t a contract call');
  const contract = readAddress(r);
  const fn = new TextDecoder().decode(r.opaque());
  const args = [];
  for (let n = r.u32(); n > 0; n--) args.push(readVal(r));
  const subs = [];
  for (let n = r.u32(); n > 0; n--) subs.push(readInvocation(r));
  return { contract, fn, args, subs };
}

/** SorobanAuthorizationEntry with address credentials (v1 or v2). */
export function readEntry(bytes) {
  const r = new Reader(bytes);
  const credentialsType = r.i32();
  if (credentialsType !== 1 && credentialsType !== 2) fail('the authorization isn’t signed by an address');
  const addressStart = r.at;
  const address = readAddress(r);
  const addressXdr = bytes.slice(addressStart, r.at);
  const nonce = r.take(8).slice();
  r.u32(); // signatureExpirationLedger: set by the signature, not here
  readVal(r); // signature: empty until signed
  const invocationStart = r.at;
  const invocation = readInvocation(r);
  const invocationXdr = bytes.slice(invocationStart, r.at);
  if (r.at !== bytes.length) fail('the authorization has trailing bytes');
  return { version: credentialsType, address, addressXdr, nonce, invocation, invocationXdr };
}

// --- The checks ---------------------------------------------------------------------

function toStroops(amount) {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(String(amount ?? '').trim());
  if (!m) return fail('the amount isn’t a decimal number');
  return BigInt(m[1]) * STROOPS + BigInt((m[2] ?? '').padEnd(7, '0'));
}

const field = (map, name) => map?.type === 17 ? map.entries.find(([k]) => k.type === 15 && k.text === name)?.[1] : undefined;
const DEFAULT_PERIOD_HOURS = 24;

/**
 * The policy the owner approves for an agent: the same per-token amounts, period and
 * recipients. Token contracts aren't known here, so limits compare as a set of amounts.
 */
function checkPolicy(action, policy) {
  const wrong = (what) => fail(`the agent’s ${what} differ from what you approved`);
  const want = Object.values(action.limits ?? {})
    .map((spec) => (spec !== null && typeof spec === 'object' ? spec : { perPeriod: spec }))
    .map((spec) => `${toStroops(spec.perPeriod)}/${spec.perTx == null || String(spec.perTx).trim() === '' ? 0n : toStroops(spec.perTx)}`)
    .sort();
  const limits = field(policy, 'limits');
  if (limits?.type !== 17) wrong('limits');
  const got = limits.entries
    .map(([, v]) => {
      const limit = field(v, 'limit');
      const perTx = field(v, 'max_per_tx');
      if (limit?.type !== 10 || perTx?.type !== 10) wrong('limits');
      return `${limit.i128}/${perTx.i128}`;
    })
    .sort();
  if (got.join() !== want.join()) wrong('limits');

  const hours = action.periodHours == null ? DEFAULT_PERIOD_HOURS : Number(action.periodHours);
  const period = field(policy, 'period');
  if (period?.type !== 5 || period.u64 !== BigInt(Math.round(hours * 3600))) wrong('period');

  const recipients = field(policy, 'recipients');
  if (recipients?.type !== 16) wrong('recipients');
  const wantTo = [...new Set((action.recipients ?? []).map((a) => hex(addressBytes(String(a).trim()).key)))].sort();
  const gotTo = recipients.items.map((v) => (v.type === 18 ? hex(v.address.key) : '')).sort();
  if (gotTo.join() !== wantTo.join()) wrong('recipients');

  const expires = field(policy, 'expires_at');
  if (expires?.type !== 5) wrong('expiry');
  const days = Number(action.expiresInDays);
  if (action.expiresAt != null && expires.u64 !== BigInt(action.expiresAt)) wrong('expiry');
  // expiresInDays is counted from the server's clock: allow it a day of skew, no more.
  if (action.expiresAt == null && Number.isFinite(days) && expires.u64 > BigInt(Math.ceil(Date.now() / 1000 + (days + 1) * 86400))) wrong('expiry');
}

const isAddress = (val, expected) => val?.type === 18 && val.address.key && same(val.address.key, addressBytes(expected).key);
/** A key as the API takes it: hex (with or without 0x), or a G… address for an Ed25519 key. */
function keyHex(value) {
  const text = String(value ?? '').trim();
  if (/^G[A-Z2-7]{55}$/.test(text)) return hex(addressBytes(text).key);
  return text.replace(/^0x/, '').toLowerCase();
}
const isBytes = (val, key) => val?.type === 13 && hex(val.bytes) === keyHex(key);

/** The account call the action asks for, as the account contract will see it. */
function checkAction(account, action, inv) {
  const own = inv.contract.kind === 'contract' && same(inv.contract.key, addressBytes(account).key);
  const wrong = (what) => fail(`the server prepared ${inv.fn} where ${action.type} was asked for (${what})`);
  switch (action.type) {
    case 'transfer':
      if (inv.fn !== 'transfer' || inv.args.length !== 3) wrong('function');
      if (!isAddress(inv.args[0], account)) wrong('sender');
      if (!isAddress(inv.args[1], action.to)) wrong('recipient');
      if (inv.args[2].type !== 10 || inv.args[2].i128 !== toStroops(action.amount)) wrong('amount');
      return;
    case 'add_agent':
      if (!own || inv.fn !== 'add_agent' || inv.args.length !== 2 || !isBytes(inv.args[0], action.agent) || inv.args[1].type !== 17) wrong('agent key');
      checkPolicy(action, inv.args[1]);
      return;
    case 'remove_agent':
      if (!own || inv.fn !== 'remove_agent' || inv.args.length !== 1 || !isBytes(inv.args[0], action.agent)) wrong('agent key');
      return;
    case 'revoke_all':
      if (!own || inv.fn !== 'revoke_all' || inv.args.length !== 0) wrong('arguments');
      return;
    case 'set_swaps': {
      // The router and pools agents may swap through. The page names them (from the
      // deployment it shows the owner), so the server can't slip in a contract of its own.
      if (!own || inv.fn !== 'set_swaps' || inv.args.length !== 2) wrong('arguments');
      if (!isAddress(inv.args[0], action.router)) wrong('router');
      const pools = inv.args[1];
      const want = action.disable ? [] : (action.pools ?? []);
      if (pools?.type !== 16 || pools.items.length !== want.length || !want.every((p, i) => isAddress(pools.items[i], p))) wrong('pools');
      return;
    }
    case 'rotate_owner':
      // Accounts from v3 on also take the new key's proof.
      if (!own || inv.fn !== 'rotate_owner' || !isBytes(inv.args[0], action.newOwner)) wrong('new owner key');
      if (inv.args.length === 2 ? !isBytes(inv.args[1], action.proof) : inv.args.length !== 1) wrong('rotation proof');
      return;
    default:
      fail(`${String(action.type)} isn’t an action this page signs`);
  }
}

/**
 * Throws AuthCheckError unless `prepared` (the answer to POST /v1/accounts/:a/calls)
 * authorizes exactly `action` for `account` on testnet, and its payload is the hash
 * of that authorization. Returns the payload bytes to sign.
 */
export async function checkPrepared(account, action, prepared, passphrase = TESTNET_PASSPHRASE) {
  const entry = readEntry(fromBase64(prepared.authEntry));
  if (entry.address.kind !== 'contract' || !same(entry.address.key, addressBytes(account).key)) fail('the authorization is for another account');
  checkAction(account, action, entry.invocation);
  if (entry.invocation.subs.length) fail('the authorization carries extra calls');

  const ledger = Number(prepared.validUntilLedger);
  if (!Number.isInteger(ledger) || ledger <= 0 || ledger > 0xffffffff) fail('the expiry ledger is missing');
  const networkId = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(passphrase)));
  const head = new Uint8Array(4 + 32 + 8 + 4);
  const view = new DataView(head.buffer);
  view.setInt32(0, entry.version === 1 ? ENVELOPE_SOROBAN_AUTHORIZATION : ENVELOPE_SOROBAN_AUTHORIZATION_WITH_ADDRESS);
  head.set(networkId, 4);
  head.set(entry.nonce, 36);
  view.setUint32(44, ledger);
  const parts = entry.version === 1 ? [head, entry.invocationXdr] : [head, entry.addressXdr, entry.invocationXdr];
  const preimage = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    preimage.set(p, at);
    at += p.length;
  }
  const payload = new Uint8Array(await crypto.subtle.digest('SHA-256', preimage));
  if (!same(payload, unhex(prepared.payload))) fail('the payload to sign doesn’t match the authorization');
  return payload;
}
