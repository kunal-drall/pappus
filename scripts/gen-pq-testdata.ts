// Writes the ML-DSA-44 vectors used by contracts/pq-account tests, made with
// the same library the browser wallet uses. Deterministic: rerunning gives
// identical files.
import { writeFileSync } from 'node:fs';
import { ml_dsa44 } from '@noble/post-quantum/ml-dsa.js';
import { Address, StrKey } from '@stellar/stellar-sdk';

const dir = new URL('../contracts/pq-account/testdata/', import.meta.url);
const { publicKey, secretKey } = ml_dsa44.keygen(new Uint8Array(32).fill(7));
const other = ml_dsa44.keygen(new Uint8Array(32).fill(9));
const payload = (b: number) => new Uint8Array(32).fill(b);
const sign = (msg: Uint8Array, sk: Uint8Array) => ml_dsa44.sign(msg, sk, { extraEntropy: false });

writeFileSync(new URL('owner.pk', dir), publicKey);
writeFileSync(new URL('owner_payload1.sig', dir), sign(payload(1), secretKey));
writeFileSync(new URL('other.pk', dir), other.publicKey);
writeFileSync(new URL('other_payload1.sig', dir), sign(payload(1), other.secretKey));
// rotate_owner proofs: the new key signs the account's address (ScVal XDR) with
// the context "pappus:rotate_owner". The tests register the account at this id.
const account = StrKey.encodeContract(Buffer.alloc(32, 5));
const rotation = new Uint8Array(new Address(account).toScVal().toXDR());
const context = new TextEncoder().encode('pappus:rotate_owner');
const prove = (sk: Uint8Array) => ml_dsa44.sign(rotation, sk, { context, extraEntropy: false });
writeFileSync(new URL('other_rotate.sig', dir), prove(other.secretKey));
writeFileSync(new URL('owner_rotate.sig', dir), prove(secretKey));
console.log('account', account, 'rotation message', rotation.length, 'bytes');
console.log('pk', publicKey.length, 'sig', sign(payload(1), secretKey).length);
console.log('self-check', ml_dsa44.verify(sign(payload(1), secretKey), payload(1), publicKey));
