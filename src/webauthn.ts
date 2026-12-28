// Passkey (WebAuthn) verification for console sign-in, with no dependencies.
// Registration asks for no attestation: a developer proves they hold the key
// each time they sign in, which is all a console needs. Verification follows
// WebAuthn Level 2, sections 7.1 and 7.2.

import { createHash, createPublicKey, verify, type KeyObject } from 'node:crypto';
import { PappusError } from './errors.ts';

// --- CBOR (RFC 8949), only what attestation objects and COSE keys use ---------

type Cbor = number | bigint | string | Uint8Array | boolean | null | undefined | Cbor[] | Map<Cbor, Cbor>;

export function decodeCbor(bytes: Uint8Array): Cbor {
  let at = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const need = (n: number) => {
    if (at + n > bytes.length) throw new Error('CBOR: truncated');
  };
  const length = (info: number): number => {
    if (info < 24) return info;
    if (info === 24) return need(1), bytes[at++];
    if (info === 25) return need(2), (at += 2), view.getUint16(at - 2);
    if (info === 26) return need(4), (at += 4), view.getUint32(at - 4);
    if (info === 27) {
      need(8);
      const big = view.getBigUint64(at);
      at += 8;
      if (big > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error('CBOR: length too large');
      return Number(big);
    }
    throw new Error('CBOR: indefinite lengths are not supported');
  };
  const item = (depth: number): Cbor => {
    if (depth > 16) throw new Error('CBOR: nested too deep');
    need(1);
    const head = bytes[at++];
    const major = head >> 5;
    const info = head & 31;
    switch (major) {
      case 0:
        return length(info);
      case 1:
        return -1 - length(info);
      case 2: {
        const n = length(info);
        need(n);
        return bytes.slice(at, (at += n));
      }
      case 3: {
        const n = length(info);
        need(n);
        return new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(at, (at += n)));
      }
      case 4: {
        const n = length(info);
        return Array.from({ length: n }, () => item(depth + 1));
      }
      case 5: {
        const n = length(info);
        const map = new Map<Cbor, Cbor>();
        for (let i = 0; i < n; i++) map.set(item(depth + 1), item(depth + 1));
        return map;
      }
      case 7:
        if (info === 20) return false;
        if (info === 21) return true;
        if (info === 22) return null;
        if (info === 23) return undefined;
        throw new Error('CBOR: floats are not supported');
      default:
        throw new Error('CBOR: tags are not supported');
    }
  };
  // Trailing bytes are allowed: authenticator data can carry extensions after the key.
  return item(0);
}

// --- Authenticator data ---------------------------------------------------------

export interface AuthenticatorData {
  rpIdHash: Buffer;
  userPresent: boolean;
  userVerified: boolean;
  signCount: number;
  credentialId?: Buffer;
  publicKey?: KeyObject;
  alg?: number;
}

const FLAG_UP = 0x01;
const FLAG_UV = 0x04;
const FLAG_AT = 0x40;

export function parseAuthenticatorData(data: Buffer): AuthenticatorData {
  if (data.length < 37) throw new PappusError('INVALID_CREDENTIAL', 'authenticator data is too short');
  const flags = data[32];
  const out: AuthenticatorData = {
    rpIdHash: data.subarray(0, 32),
    userPresent: (flags & FLAG_UP) !== 0,
    userVerified: (flags & FLAG_UV) !== 0,
    signCount: data.readUInt32BE(33),
  };
  if (flags & FLAG_AT) {
    if (data.length < 55) throw new PappusError('INVALID_CREDENTIAL', 'attested credential data is too short');
    const idLength = data.readUInt16BE(53);
    if (data.length < 55 + idLength) throw new PappusError('INVALID_CREDENTIAL', 'credential id is truncated');
    out.credentialId = data.subarray(55, 55 + idLength);
    let cose: Cbor;
    try {
      cose = decodeCbor(data.subarray(55 + idLength));
    } catch (error) {
      throw new PappusError('INVALID_CREDENTIAL', `credential public key: ${(error as Error).message}`);
    }
    const { key, alg } = coseToKey(cose);
    out.publicKey = key;
    out.alg = alg;
  }
  return out;
}

// --- COSE keys (RFC 9053) -------------------------------------------------------

/** The algorithms we accept, in the order we ask for them. */
export const COSE_ALGS = { EdDSA: -8, ES256: -7, RS256: -257 } as const;

function coseToKey(cose: Cbor): { key: KeyObject; alg: number } {
  if (!(cose instanceof Map)) throw new PappusError('INVALID_CREDENTIAL', 'credential public key is not a COSE map');
  const kty = cose.get(1);
  const alg = cose.get(3);
  const b64 = (v: Cbor) => {
    if (!(v instanceof Uint8Array)) throw new PappusError('INVALID_CREDENTIAL', 'COSE key is missing a coordinate');
    return Buffer.from(v).toString('base64url');
  };
  try {
    if (kty === 2 && alg === COSE_ALGS.ES256 && cose.get(-1) === 1) {
      return { key: createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: b64(cose.get(-2)), y: b64(cose.get(-3)) }, format: 'jwk' }), alg };
    }
    if (kty === 1 && alg === COSE_ALGS.EdDSA && cose.get(-1) === 6) {
      return { key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: b64(cose.get(-2)) }, format: 'jwk' }), alg };
    }
    if (kty === 3 && alg === COSE_ALGS.RS256) {
      return { key: createPublicKey({ key: { kty: 'RSA', n: b64(cose.get(-1)), e: b64(cose.get(-2)) }, format: 'jwk' }), alg };
    }
  } catch (error) {
    if (error instanceof PappusError) throw error;
    throw new PappusError('INVALID_CREDENTIAL', 'credential public key is not a valid key');
  }
  throw new PappusError('UNSUPPORTED_CREDENTIAL', `passkey algorithm ${String(alg)} is not supported; use one that signs with EdDSA, ES256 or RS256`);
}

// --- Client data ----------------------------------------------------------------

interface ClientData {
  type: string;
  challenge: string;
  origin: string;
  crossOrigin?: boolean;
}

function parseClientData(raw: Buffer): ClientData {
  let value: unknown;
  try {
    value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new PappusError('INVALID_CREDENTIAL', 'clientDataJSON is not JSON');
  }
  const c = value as Partial<ClientData>;
  if (typeof c?.type !== 'string' || typeof c.challenge !== 'string' || typeof c.origin !== 'string') {
    throw new PappusError('INVALID_CREDENTIAL', 'clientDataJSON is missing type, challenge or origin');
  }
  return c as ClientData;
}

export const sha256 = (data: Uint8Array | string) => createHash('sha256').update(data).digest();

export function b64url(value: unknown, field: string): Buffer {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]*={0,2}$/.test(value) || value.length === 0) {
    throw new PappusError('INVALID_CREDENTIAL', `${field} must be base64url`);
  }
  return Buffer.from(value, 'base64url');
}

export interface Expectation {
  type: 'webauthn.create' | 'webauthn.get';
  /** Challenges this server issued and hasn't used: the one in clientDataJSON must be among them. */
  takeChallenge: (challenge: string) => boolean;
  /** Origins allowed to sign in, e.g. https://pappus.dev. */
  origins: string[];
}

/** Checks client data and the relying party; returns the origin the browser was on and the parsed data. */
function checkCommon(clientDataJSON: Buffer, authData: Buffer, expect: Expectation) {
  const client = parseClientData(clientDataJSON);
  if (client.type !== expect.type) throw new PappusError('INVALID_CREDENTIAL', `expected a ${expect.type} response`);
  if (client.crossOrigin) throw new PappusError('INVALID_CREDENTIAL', 'passkeys must be used on Pappus itself, not in a frame');
  if (!expect.origins.includes(client.origin)) throw new PappusError('INVALID_ORIGIN', `passkeys made on ${client.origin} can't sign in here`, 403);
  if (!expect.takeChallenge(client.challenge)) {
    throw new PappusError('CHALLENGE_EXPIRED', 'this sign-in attempt expired or was already used; start again', 400);
  }
  const parsed = parseAuthenticatorData(authData);
  const rpId = new URL(client.origin).hostname;
  if (!parsed.rpIdHash.equals(sha256(rpId))) throw new PappusError('INVALID_CREDENTIAL', 'the passkey belongs to a different site');
  if (!parsed.userPresent) throw new PappusError('INVALID_CREDENTIAL', 'the authenticator did not confirm a person was present');
  // A passkey is the only factor, so it must check who is there (PIN, face or fingerprint), not just that someone is.
  if (!parsed.userVerified) throw new PappusError('INVALID_CREDENTIAL', 'the authenticator did not verify you (PIN, face or fingerprint); use a passkey that does');
  return { parsed, origin: client.origin, rpId };
}

export interface Registration {
  credentialId: string;
  publicKey: Buffer;
  alg: number;
  signCount: number;
  origin: string;
}

/** Verifies a navigator.credentials.create() response. */
export function verifyRegistration(
  response: { id?: unknown; clientDataJSON?: unknown; attestationObject?: unknown },
  expect: Omit<Expectation, 'type'>,
): Registration {
  const clientDataJSON = b64url(response.clientDataJSON, 'clientDataJSON');
  let attestation: Cbor;
  try {
    attestation = decodeCbor(b64url(response.attestationObject, 'attestationObject'));
  } catch (error) {
    if (error instanceof PappusError) throw error;
    throw new PappusError('INVALID_CREDENTIAL', 'attestationObject is not valid CBOR');
  }
  const authData = attestation instanceof Map ? attestation.get('authData') : undefined;
  if (!(authData instanceof Uint8Array)) throw new PappusError('INVALID_CREDENTIAL', 'attestationObject has no authData');
  const { parsed, origin } = checkCommon(clientDataJSON, Buffer.from(authData), { ...expect, type: 'webauthn.create' });
  if (!parsed.credentialId || !parsed.publicKey || parsed.alg === undefined) {
    throw new PappusError('INVALID_CREDENTIAL', 'the response carries no credential');
  }
  const credentialId = parsed.credentialId.toString('base64url');
  if (typeof response.id === 'string' && response.id !== credentialId) {
    throw new PappusError('INVALID_CREDENTIAL', 'credential id does not match the authenticator data');
  }
  return {
    credentialId,
    publicKey: parsed.publicKey.export({ format: 'der', type: 'spki' }),
    alg: parsed.alg,
    signCount: parsed.signCount,
    origin,
  };
}

/** Verifies a navigator.credentials.get() response against a stored passkey. Returns the new signature counter. */
export function verifyAssertion(
  response: { clientDataJSON?: unknown; authenticatorData?: unknown; signature?: unknown },
  stored: { publicKey: Uint8Array; alg: number; signCount: number },
  expect: Omit<Expectation, 'type'>,
): { signCount: number; origin: string } {
  const clientDataJSON = b64url(response.clientDataJSON, 'clientDataJSON');
  const authData = b64url(response.authenticatorData, 'authenticatorData');
  const signature = b64url(response.signature, 'signature');
  const { parsed, origin } = checkCommon(clientDataJSON, authData, { ...expect, type: 'webauthn.get' });
  const key = createPublicKey({ key: Buffer.from(stored.publicKey), format: 'der', type: 'spki' });
  const signed = Buffer.concat([authData, sha256(clientDataJSON)]);
  const ok = stored.alg === COSE_ALGS.EdDSA ? verify(null, signed, key, signature) : verify('sha256', signed, key, signature);
  if (!ok) throw new PappusError('INVALID_CREDENTIAL', 'the passkey signature does not verify', 401);
  // A counter that goes backwards means the key may have been cloned. Synced
  // passkeys always report 0, which is allowed.
  if (parsed.signCount !== 0 || stored.signCount !== 0) {
    if (parsed.signCount <= stored.signCount) throw new PappusError('INVALID_CREDENTIAL', 'the passkey counter went backwards; it may have been copied', 401);
  }
  return { signCount: parsed.signCount, origin };
}
