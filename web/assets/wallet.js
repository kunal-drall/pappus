// Browser wallets for the checkout and the console, behind one shape:
//   available() -> boolean, connect() -> G… address, network() -> { name, passphrase } | null,
//   sign(xdr, { networkPassphrase, address }) -> signed XDR
//
// Varial (Freighter until 2026-10-29) is spoken directly over window.postMessage: the
// protocol its official @stellar/varial-sdk uses, which ships no ES module build. The
// extension still answers the FREIGHTER_* message names.
// MetaMask (Stellar is a default network since 2026-10-29) goes through MetaMask's own
// SEP-43 adapter, @metamask/connect-stellar, served from /vendor. It signs on mainnet only.
// The checkout widget (/widget/v1.js) carries its own copy of the Varial part, since it ships as one file.

export class WalletError extends Error {
  constructor(message, { declined = false } = {}) {
    super(message);
    this.declined = declined;
  }
}

const MAINNET = 'Public Global Stellar Network ; September 2015';
const isDecline = (e) => e && (e.code === -4 || /reject|declin|denied|cancel/i.test(String(e.message ?? e)));
const isAccountId = (value) => typeof value === 'string' && /^G[A-Z2-7]{55}$/.test(value);

// --- Varial -----------------------------------------------------------------------------

function request(type, payload = {}, timeoutMs = 0) {
  return new Promise((resolve) => {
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
    window.postMessage({ source: 'FREIGHTER_EXTERNAL_MSG_REQUEST', messageId, type, ...payload }, location.origin);
  });
}

function check(r, what) {
  if (!r) throw new WalletError('Varial didn’t answer. Is the extension unlocked?');
  if (r.apiError) throw new WalletError(r.apiError.message ?? `Varial refused to ${what}.`, { declined: isDecline(r.apiError) });
  return r;
}

export const varial = {
  id: 'varial',
  name: 'Varial',
  install: 'https://varialwallet.com',
  networks: ['mainnet', 'testnet'],

  /** Is the extension installed? */
  async available() {
    if (window.freighter === true) return true;
    const r = await request('REQUEST_CONNECTION_STATUS', {}, 1500);
    return Boolean(r?.isConnected);
  },

  /** Asks for the account. Opens Varial's prompt the first time a site asks. */
  async connect() {
    const r = check(await request('REQUEST_ACCESS', {}, 300_000), 'share an address');
    if (!isAccountId(r.publicKey)) throw new WalletError('Varial didn’t share an address.');
    return r.publicKey;
  },

  /** The network Varial is set to, so a mismatch can be named before signing. */
  async network() {
    const r = await request('REQUEST_NETWORK_DETAILS', {}, 3000);
    return r?.networkDetails ? { name: r.networkDetails.network, passphrase: r.networkDetails.networkPassphrase } : null;
  },

  async sign(xdr, { networkPassphrase, address }) {
    const r = check(await request('SUBMIT_TRANSACTION', { transactionXdr: xdr, networkPassphrase, accountToSign: address }, 600_000), 'sign');
    if (!r.signedTransaction) throw new WalletError('Varial didn’t return a signed transaction.');
    return r.signedTransaction;
  },
};

// --- MetaMask ---------------------------------------------------------------------------

let adapter = null;
async function metamaskAdapter() {
  if (!adapter) {
    const { MetaMaskStellarAdapter } = await import('/vendor/@metamask/connect-stellar/dist/adapter.mjs');
    adapter = new MetaMaskStellarAdapter();
  }
  return adapter;
}

function adapterError(error, fallback) {
  return new WalletError(error?.message || fallback, { declined: isDecline(error) });
}

export const metamask = {
  id: 'metamask',
  name: 'MetaMask',
  install: 'https://metamask.io/download/',
  networks: ['mainnet'],

  /** Is MetaMask installed? It announces itself to the page (EIP-6963); nothing is asked of the user. */
  async available() {
    try {
      const { isMetamaskInstalled } = await import('/vendor/@metamask/multichain-api-client/dist/index.mjs');
      return await isMetamaskInstalled({ timeout: 1500 });
    } catch {
      return false;
    }
  },

  /** Asks for the account's Stellar address. Opens MetaMask's prompt the first time a site asks. */
  async connect() {
    const a = await metamaskAdapter();
    const { address, error } = await a.requestAccess();
    if (error || !isAccountId(address)) throw adapterError(error, 'MetaMask didn’t share a Stellar address.');
    return address;
  },

  /** MetaMask's Stellar network is always mainnet. */
  async network() {
    return { name: 'PUBLIC', passphrase: MAINNET };
  },

  async sign(xdr, { networkPassphrase, address }) {
    if (networkPassphrase !== MAINNET) throw new WalletError('MetaMask signs on Stellar mainnet only. Use Varial or another wallet for testnet.');
    const a = await metamaskAdapter();
    const { signedTxXdr, error } = await a.signTransaction(xdr, { networkPassphrase, address });
    if (error || !signedTxXdr) throw adapterError(error, 'MetaMask didn’t return a signed transaction.');
    return signedTxXdr;
  },
};

/** Every wallet, in the order they're offered. */
export const wallets = [varial, metamask];
export const walletById = (id) => wallets.find((w) => w.id === id) ?? null;

/** Names a wallet set to the wrong network before it's asked to sign. */
export async function checkNetwork(wallet, networkPassphrase) {
  const net = await wallet.network();
  if (net && net.passphrase !== networkPassphrase) {
    const want = networkPassphrase === MAINNET ? 'Mainnet' : 'Testnet';
    throw new WalletError(`${wallet.name} is set to ${net.name}. Switch it to ${want} in ${wallet.name}’s settings, then try again.`);
  }
}
