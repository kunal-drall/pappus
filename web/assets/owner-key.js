// Owner and agent keys in this browser, shared by the dashboard and the approval page.
//
// The owner key is ML-DSA-44 (FIPS 204). Its 32-byte seed comes from
// crypto.getRandomValues, is sealed with a passphrase (PBKDF2-SHA-256, 600,000
// rounds, to an AES-256-GCM key) and kept in localStorage. The backup file holds
// the sealed seed, so it needs the passphrase too. Agent secret keys kept here are
// sealed too, with a key derived from the owner's seed, so they open only while
// the owner key is unlocked. Only public keys and signatures ever leave this browser.

import { checkPrepared } from '/assets/auth-check.js';

export const STORE = {
  owner: 'pappus.v1.owner',
  address: 'pappus.v1.address',
  agents: 'pappus.v1.agents',
  activity: 'pappus.v1.activity',
};
export const PBKDF2_ITERATIONS = 600_000;
export const MIN_PASSPHRASE = 8;

export const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
export const unhex = (text) => Uint8Array.from(String(text ?? '').match(/.{2}/g) ?? [], (b) => parseInt(b, 16));
export const pq = () => import('@noble/post-quantum/ml-dsa.js').then((m) => m.ml_dsa44);
export const ed = () => import('@noble/curves/ed25519.js').then((m) => m.ed25519);

let owner = null; // { publicKey, secretKey, seed } while unlocked

export const currentOwner = () => owner;
export const ownerRecord = () => JSON.parse(localStorage.getItem(STORE.owner) ?? 'null');
export const accountAddress = () => localStorage.getItem(STORE.address);

async function passKey(passphrase, salt) {
  const base = await crypto.subtle.importKey('raw', new TextEncoder().encode(passphrase), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey({ name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' }, base, { name: 'AES-GCM', length: 256 }, false, [
    'encrypt',
    'decrypt',
  ]);
}

/** A fresh seed and its public key, held in memory only until it is sealed. */
export async function makeKey() {
  const seed = crypto.getRandomValues(new Uint8Array(32));
  const { publicKey } = (await pq()).keygen(seed);
  return { seed, publicKey: hex(publicKey) };
}

/** Seal `seed` with `passphrase` and keep it in this browser; the key stays unlocked for this page. */
export async function storeOwner(seed, passphrase, extra = {}) {
  if (!passphrase || passphrase.length < MIN_PASSPHRASE) throw new Error(`Use a passphrase of at least ${MIN_PASSPHRASE} characters.`);
  const ml = await pq();
  const keys = ml.keygen(seed);
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, await passKey(passphrase, salt), seed));
  const record = { v: 1, publicKey: hex(keys.publicKey), sealed: true, salt: hex(salt), iv: hex(iv), ct: hex(ct), createdAt: Date.now(), ...extra };
  localStorage.setItem(STORE.owner, JSON.stringify(record));
  owner = { ...keys, seed };
  await sealStoredAgents();
  return record;
}

export function updateOwnerRecord(patch) {
  const record = ownerRecord();
  if (record) localStorage.setItem(STORE.owner, JSON.stringify({ ...record, ...patch }));
}

export async function unlockWith(passphrase) {
  const record = ownerRecord();
  const seed = new Uint8Array(
    await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(record.iv) }, await passKey(passphrase, unhex(record.salt)), unhex(record.ct)),
  );
  const keys = (await pq()).keygen(seed);
  if (hex(keys.publicKey) !== record.publicKey) throw new Error('This passphrase opens a different key.');
  owner = { ...keys, seed };
  await sealStoredAgents().catch(() => undefined);
}

/** Keys stored unsealed by earlier versions of the dashboard load without a passphrase. */
export async function loadOwner() {
  const record = ownerRecord();
  if (record && !record.sealed && record.seed) owner = { ...(await pq()).keygen(unhex(record.seed)), seed: unhex(record.seed) };
}

export function lockOwner() {
  owner = null;
}

/** Ask for the passphrase in the page's #unlock-dialog. Resolves true once the key is open. */
export function askUnlock() {
  const $ = (id) => document.getElementById(id);
  const dialog = $('unlock-dialog');
  $('unlock-error').textContent = '';
  $('unlock-pass').value = '';
  return new Promise((resolve) => {
    const onSubmit = async (event) => {
      if (event.submitter && event.submitter.value !== 'ok') return;
      event.preventDefault();
      try {
        $('unlock-ok').disabled = true;
        await unlockWith($('unlock-pass').value);
        dialog.close('ok');
      } catch {
        $('unlock-error').textContent = 'That passphrase does not open this key.';
      } finally {
        $('unlock-ok').disabled = false;
      }
    };
    // "Not now" is type="button", so Enter in the passphrase field submits "Unlock".
    const cancel = dialog.querySelector('button[value="cancel"]');
    const onCancel = () => dialog.close('cancel');
    cancel?.addEventListener('click', onCancel);
    $('unlock-form').addEventListener('submit', onSubmit);
    dialog.addEventListener(
      'close',
      () => {
        $('unlock-form').removeEventListener('submit', onSubmit);
        cancel?.removeEventListener('click', onCancel);
        resolve(Boolean(owner));
      },
      { once: true },
    );
    dialog.showModal();
  });
}

export async function requireOwner() {
  if (owner) return true;
  if (ownerRecord()?.sealed) return askUnlock();
  return false;
}

/** SHA-256 of the public key, first 8 bytes, in groups of four hex digits. */
export async function fingerprint(publicKeyHex) {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', unhex(publicKeyHex)));
  return hex(digest.slice(0, 8)).match(/.{4}/g).join(' ');
}

// --- Backup -------------------------------------------------------------------

/** The backup file: the sealed seed, so it is useless without the passphrase. */
export function backupFile(address) {
  const r = ownerRecord();
  const body = {
    kind: 'pappus-owner-key',
    format: 2,
    network: 'testnet',
    algorithm: 'ML-DSA-44',
    publicKey: r.publicKey,
    sealed: { cipher: 'AES-256-GCM', kdf: 'PBKDF2-SHA-256', iterations: PBKDF2_ITERATIONS, salt: r.salt, iv: r.iv, ct: r.ct },
    address: address ?? null,
    savedAt: new Date().toISOString(),
  };
  return new Blob([JSON.stringify(body, null, 2)], { type: 'application/json' });
}

export function downloadBackup(address) {
  const link = Object.assign(document.createElement('a'), { href: URL.createObjectURL(backupFile(address)), download: 'pappus-owner-key.json' });
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

/**
 * Restore from a backup file. Sealed backups go back as they are and open with
 * their passphrase; older files with a plain seed are sealed with `passphrase`.
 */
export async function restoreBackup(backup, passphrase) {
  if (backup?.kind !== 'pappus-owner-key') throw new Error('This is not a Pappus owner key backup.');
  if (backup.sealed && typeof backup.sealed === 'object') {
    const s = backup.sealed;
    if (![s.salt, s.iv, s.ct, backup.publicKey].every((v) => typeof v === 'string' && /^[0-9a-f]+$/.test(v))) throw new Error('The backup file is damaged.');
    localStorage.setItem(
      STORE.owner,
      JSON.stringify({ v: 1, publicKey: backup.publicKey, sealed: true, salt: s.salt, iv: s.iv, ct: s.ct, createdAt: Date.now(), backedUpAt: Date.now() }),
    );
    owner = null;
  } else if (/^[0-9a-f]{64}$/.test(backup.seed ?? '')) {
    await storeOwner(unhex(backup.seed), passphrase, { backedUpAt: Date.now() });
  } else {
    throw new Error('The backup file has no key in it.');
  }
  if (backup.address) localStorage.setItem(STORE.address, backup.address);
}

export function forgetEverything() {
  for (const key of Object.values(STORE)) localStorage.removeItem(key);
  owner = null;
}

// --- Agents kept in this browser ------------------------------------------------

export const loadAgents = () => JSON.parse(localStorage.getItem(STORE.agents) ?? '[]');
export const saveAgents = (agents) => localStorage.setItem(STORE.agents, JSON.stringify(agents));

/** Add an agent or update the one with the same public key, keeping fields it already has (its secret, say). */
export function upsertAgent(agent) {
  const agents = loadAgents();
  const i = agents.findIndex((a) => a.publicKey === agent.publicKey);
  if (i === -1) agents.unshift(agent);
  else agents[i] = { ...agents[i], ...agent };
  saveAgents(agents);
}

export const markAgents = (predicate, patch) => saveAgents(loadAgents().map((a) => (predicate(a) ? { ...a, ...patch } : a)));

/** AES-GCM key for agent secrets, derived from the owner's seed: there only while the owner key is unlocked. */
async function agentSealKey() {
  if (!owner) throw Object.assign(new Error('Unlock your owner key first.'), { code: 'KEY_LOCKED' });
  const base = await crypto.subtle.importKey('raw', owner.seed, 'HKDF', false, ['deriveKey']);
  const info = new TextEncoder().encode('pappus agent secrets v1');
  return crypto.subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

async function sealSecret(secretHex, publicKey) {
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const additionalData = new TextEncoder().encode(publicKey);
  const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData }, await agentSealKey(), unhex(secretHex));
  return { iv: hex(iv), ct: hex(new Uint8Array(ct)) };
}

/** Whether this browser holds the agent's secret key (sealed, or in the clear from an earlier version). */
export const hasAgentSecret = (agent) => Boolean(agent?.secret || agent?.sealedSecret);

/** The agent's secret key as hex. A sealed secret needs the owner key unlocked first. */
export async function agentSecret(agent) {
  if (agent.secret) return agent.secret;
  if (!agent.sealedSecret) throw new Error('This browser has no secret key for that agent.');
  const s = agent.sealedSecret;
  try {
    const additionalData = new TextEncoder().encode(agent.publicKey);
    return hex(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unhex(s.iv), additionalData }, await agentSealKey(), unhex(s.ct))));
  } catch (error) {
    if (error.code === 'KEY_LOCKED') throw error;
    throw new Error('This agent’s secret was sealed by a different owner key, so this browser can’t open it.');
  }
}

/** Keep a new agent with its secret sealed. Needs the owner key unlocked. */
export async function storeAgent(agent, secretHex) {
  upsertAgent({ ...agent, sealedSecret: await sealSecret(secretHex, agent.publicKey) });
}

/** Seal agent secrets that earlier versions kept in the clear. Runs whenever the owner key opens. */
export async function sealStoredAgents() {
  if (!owner) return;
  const agents = loadAgents();
  if (!agents.some((a) => a.secret)) return;
  const sealed = await Promise.all(
    agents.map(async (a) => {
      if (!a.secret) return a;
      const { secret, ...rest } = a;
      return { ...rest, sealedSecret: await sealSecret(secret, a.publicKey) };
    }),
  );
  saveAgents(sealed);
}

// --- Signing account calls ----------------------------------------------------------

/**
 * prepare -> sign here -> submit. `api(path, body)` posts JSON and throws on errors.
 * signer: { type: 'owner' } (the key must be unlocked) or { type: 'agent', agent: { publicKey, secret } }.
 */
export async function accountCall(api, address, action, signer) {
  const prepared = await api(`/v1/accounts/${address}/calls`, { network: 'testnet', action });
  // Sign only what was asked for: the payload must hash this exact call on this account.
  const payload = await checkPrepared(address, action, prepared);
  let signature;
  if (signer.type === 'owner') {
    if (!owner) throw Object.assign(new Error('Unlock your owner key first.'), { code: 'KEY_LOCKED' });
    signature = { type: 'owner', signature: hex((await pq()).sign(payload, owner.secretKey)) };
  } else {
    const secret = await agentSecret(signer.agent);
    signature = { type: 'agent', publicKey: signer.agent.publicKey, signature: hex((await ed()).sign(payload, unhex(secret))) };
  }
  return api(`/v1/accounts/${address}/calls/submit`, {
    network: 'testnet',
    authEntry: prepared.authEntry,
    validUntilLedger: prepared.validUntilLedger,
    signature,
  });
}
