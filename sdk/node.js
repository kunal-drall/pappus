/**
 * Node-only helpers for the Pappus SDK. Import from "@pappus/sdk/node".
 *
 * Needs @stellar/stellar-sdk (an optional peer dependency). Browsers should sign with a
 * wallet instead (Stellar Wallets Kit, Varial or MetaMask), so the secret never reaches a page.
 *
 * @module
 */

import { Keypair, TransactionBuilder } from '@stellar/stellar-sdk';
import { PappusError } from './index.js';

/**
 * A signer backed by a Stellar secret key (S...), for servers, scripts and tests.
 * The key stays in this process: it is held in a closure and never sent anywhere.
 *
 *   const signer = keypairSigner(process.env.STELLAR_SECRET);
 *   await pappus.pay({ from: 'USDC', to: 'EURC', amount: '10', signer });
 *
 * @param {string} secret
 * @returns {import('./node.js').KeypairSigner}
 */
export function keypairSigner(secret) {
  let keypair;
  try {
    keypair = Keypair.fromSecret(String(secret ?? '').trim());
  } catch {
    // Deliberately not echoing the value.
    throw new PappusError('INVALID_SECRET', 'keypairSigner needs a Stellar secret key (S...)');
  }
  const address = keypair.publicKey();

  return Object.freeze({
    async getAddress() {
      return { address };
    },

    /**
     * @param {string} xdr
     * @param {{ networkPassphrase: string, address?: string }} options
     */
    async signTransaction(xdr, options) {
      const networkPassphrase = options?.networkPassphrase;
      if (typeof networkPassphrase !== 'string' || !networkPassphrase) {
        throw new PappusError('SIGNER_ERROR', 'signTransaction needs options.networkPassphrase');
      }
      if (options.address && options.address !== address) {
        throw new PappusError('SIGNER_ERROR', `this signer holds the key for ${address}, not ${options.address}`);
      }
      let tx;
      try {
        tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      } catch (error) {
        throw new PappusError('SIGNER_ERROR', 'xdr is not a transaction envelope for this network', { cause: error });
      }
      tx.sign(keypair);
      return { signedTxXdr: tx.toXDR(), signerAddress: address };
    },
  });
}
