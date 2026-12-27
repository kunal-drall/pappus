// Type declarations for "@pappus/sdk/node" (node.js). Node-only; needs @stellar/stellar-sdk.

import type { Signer, SignTransactionOptions } from './index.js';

export interface KeypairSigner extends Signer {
  /** The public key (G...) of the secret. */
  getAddress(): Promise<{ address: string }>;
  /** Signs with the secret. Throws SIGNER_ERROR if `address` names another account. */
  signTransaction(xdr: string, options: SignTransactionOptions): Promise<{ signedTxXdr: string; signerAddress: string }>;
}

/**
 * A signer backed by a Stellar secret key (S...), for servers, scripts and tests.
 * Throws INVALID_SECRET (without echoing the value) if it is not a valid secret key.
 */
export declare function keypairSigner(secret: string): KeypairSigner;
