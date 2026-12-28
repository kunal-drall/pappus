# Pappus SDK for JavaScript

The official JavaScript and TypeScript client for [Pappus](https://pappus.dev): stablecoin payments on Stellar behind an on-chain oracle price guard. It is one ES module with no dependencies, and it runs in browsers, Node 18+, Deno and Bun. Types are included.

## Install

The package isn't on npm yet. Import it straight from Pappus, which works in browsers without a build step and in Deno:

```html
<script type="module">
  import { Pappus } from 'https://pappus.dev/sdk/v1/index.js';
</script>
```

In Node or a bundler, copy the `sdk/` folder of this repository into your project and import it by path, or install it from the folder with `npm install ./sdk`. The examples below use the package name `@pappus/sdk`, which is what that install gives you.

## Quickstart

Send 100 USDC as ARS, signed in the user's wallet. `kit` is a [Stellar Wallets Kit](https://stellarwalletskit.dev) instance; Varial's SDK and MetaMask's Stellar adapter (`@metamask/connect-stellar`) work the same way, since all of them return SEP-43 results.

```js
import { Pappus } from '@pappus/sdk';

const pappus = new Pappus({ network: 'testnet' });

const result = await pappus.pay({
  from: 'USDC',
  to: 'ARS',
  amount: '100.00',
  destination: 'GB...', // who receives the ARS
  signer: kit,
});
console.log(result.hash, result.explorer);
```

`pay()` gets a quote, builds the payment from the quote's id (which locks the guard floor), asks the signer to sign, submits, and waits until the transaction is in a ledger. The Stellar network itself refuses to deliver less than the floor.

The same steps, one at a time:

```js
const quote = await pappus.quotes.create({ from: 'USDC', to: 'EURC', amount: '250' });
if (quote.verdict !== 'ok') throw new Error(`${quote.reason} (largest safe amount: ${quote.maxSafe?.amount})`);

const payment = await pappus.payments.create({ quoteId: quote.id, source, destination });
const { signedTxXdr } = await kit.signTransaction(payment.xdr, {
  networkPassphrase: payment.networkPassphrase,
  address: source,
});
const submitted = await pappus.transactions.submit({ xdr: signedTxXdr });
const tx = await pappus.transactions.wait(submitted.hash);
```

A quote id is good for 60 seconds.

## Handling errors

Every failure is a `PappusError` with a stable `code`, the HTTP `status`, a `message`, the `requestId` to quote to support, a `docs` link and sometimes `details`.

A refused quote is not an error from `quotes.create`: it comes back with `verdict` set to `no_safe_route`, `no_route` or `no_reference`. `pay()` turns a refusal into an error with that code in capitals, and nothing is signed:

```js
import { PappusError } from '@pappus/sdk';

try {
  await pappus.pay({ from: 'USDC', to: 'ARS', amount: '5000', destination, signer: kit });
} catch (error) {
  if (error instanceof PappusError && error.code === 'NO_SAFE_ROUTE') {
    console.log(`Only ${error.details.maxSafe?.amount} USDC converts safely right now`);
  } else {
    throw error;
  }
}
```

API codes are listed at [pappus.dev/docs#ref-errors](https://pappus.dev/docs#ref-errors). The SDK adds these, with `status` 0 unless noted:

| Code | Means |
| --- | --- |
| `NETWORK_ERROR` | The request did not reach Pappus. |
| `REQUEST_TIMEOUT` | No response within `timeoutMs`. |
| `UNEXPECTED_RESPONSE` | A response that isn't Pappus JSON, such as a proxy error page. `status` is the HTTP status. |
| `WAIT_TIMEOUT` | `transactions.wait()` did not find the transaction in time. |
| `SIGNER_ERROR` | The signer refused or returned no signed transaction. |
| `INVALID_ARGUMENT` | A call was missing something the SDK needs, such as a signer. |
| `INVALID_SECRET` | `keypairSigner` was given something that isn't a Stellar secret key. |

## Retries and idempotency

The SDK retries network errors, timeouts, 5xx responses, `RATE_LIMITED` (429) and `IDEMPOTENCY_IN_PROGRESS` (409), up to `maxRetries` times (default 2), with exponential backoff and jitter. It honours `retry-after`. If the server asks it to wait more than 30 seconds, it doesn't wait: it throws the error, and `details.retryAfterSec` says when to try again.

Every POST carries an `Idempotency-Key`, the same one on every retry, so a retry never does the work twice. By default the key is a random UUID. Pass your own to make a call safe to repeat after a crash or restart:

```js
const payment = await pappus.payments.create(
  { quoteId: quote.id, source, destination },
  { idempotencyKey: `order-${order.id}` },
);
payment.lastResponse.replayed; // true if Pappus returned the first answer for this key
```

The same key with the same body within 24 hours replays the first response. The same key with a different body fails with `IDEMPOTENCY_KEY_REUSED`.

Every result has a non-enumerable `lastResponse`: `{ status, requestId, idempotencyKey, replayed }`.

## Signing on a server

In Node, sign with a secret key using `keypairSigner`. It needs `@stellar/stellar-sdk` installed. Keep the secret on the server; never send it to a browser.

```js
import { Pappus } from '@pappus/sdk';
import { keypairSigner } from '@pappus/sdk/node';

const pappus = new Pappus({ network: 'testnet' });
const signer = keypairSigner(process.env.STELLAR_SECRET);
await pappus.pay({ from: 'USDC', to: 'EURC', amount: '10', destination: 'GB...', signer });
```

Any object with `signTransaction(xdr, { networkPassphrase, address })` returning `{ signedTxXdr }` (or the base64 string) is a signer. Add `getAddress()` returning `{ address }` and `pay()` doesn't need `source`.

## Amounts

Amounts are decimal strings, such as `"100.50"`, never JS numbers. To do arithmetic, convert to `bigint` subunits and back:

```js
import { toUnits, fromUnits } from '@pappus/sdk';

const margin = toUnits(quote.best.amountOut) - toUnits(quote.minOut); // 7 decimals by default
fromUnits(margin); // e.g. "0.4000000": how far the best route clears the floor
```

## Options

```js
new Pappus({
  apiKey: process.env.PAPPUS_KEY, // sent as Authorization: Bearer; sk_live_ picks mainnet, sk_test_ testnet
  network: 'testnet',          // optional; defaults from the key, else testnet. Contradicting the key throws KEY_MODE_MISMATCH
  baseUrl: 'https://pappus.dev',
  maxRetries: 2,
  timeoutMs: 20000,            // per attempt
  fetch,                       // your own fetch, if the runtime has none
});
```

Every method also takes per-call options: `{ idempotencyKey, timeoutMs, maxRetries, signal, headers }`.

## All methods

| Method | Endpoint |
| --- | --- |
| `quotes.create(params)` | `POST /v1/quotes` |
| `payments.create(params)` | `POST /v1/payments` |
| `payments.list({ status, limit, startingAfter })` | `GET /v1/payments` (secret key) |
| `payments.retrieve(id)` | `GET /v1/payments/:id` (secret key) |
| `events.list({ type, limit, startingAfter })` | `GET /v1/events` (secret key) |
| `events.retrieve(id)` | `GET /v1/events/:id` (secret key) |
| `transactions.submit({ xdr })` | `POST /v1/transactions` |
| `transactions.retrieve(hash)` | `GET /v1/transactions/:hash` |
| `transactions.wait(hash, { timeoutMs, intervalMs })` | polls `GET /v1/transactions/:hash` |
| `pay(params)` | quote, payment, sign, submit, wait |
| `pairs.list()` | `GET /v1/pairs` |
| `corridors.list({ network: 'mainnet' })` | `GET /v1/corridors` (mainnet only today) |
| `pulse.get()` | `GET /v1/pulse` |
| `proof.get()` | `GET /v1/proof` |
| `accounts.create({ ownerPublicKey })` | `POST /v1/accounts` |
| `accounts.retrieve(address)` | `GET /v1/accounts/:address` |
| `accounts.agents.retrieve(address, key)` | `GET /v1/accounts/:address/agents/:key` |
| `accounts.calls.prepare(address, { action })` | `POST /v1/accounts/:address/calls` |
| `accounts.calls.submit(address, { authEntry, validUntilLedger, signature })` | `POST /v1/accounts/:address/calls/submit` |
| `deposits.cctp.prepare(params)` | `POST /v1/deposits/cctp` |
| `deposits.cctp.complete(params)` | `POST /v1/deposits/cctp/complete` |
| `paymentLinks.create({ label, amount, currency, destination, returnUrl })` | `POST /v1/payment_links` (secret key): a hosted checkout at `url` |
| `paymentLinks.list({ limit, startingAfter })` | `GET /v1/payment_links` (secret key) |
| `paymentLinks.retrieve(id)` | `GET /v1/payment_links/:id` |
| `paymentLinks.update(id, { active, label, description })` | `POST /v1/payment_links/:id` (secret key) |
| `paymentLinks.pay(id, { source, from })` | `POST /v1/payment_links/:id/payments`: unsigned XDR paying the price |
| `anchors.list({ network })` | `GET /v1/anchors`: anchors that pay out to bank accounts, with live limits |
| `cashouts.challenge({ anchor, account })` | `POST /v1/cashouts/challenge`: the anchor's sign-in challenge for the wallet to sign |
| `cashouts.create({ anchor, account, asset, amount, signedChallenge })` | `POST /v1/cashouts`: the anchor's page for identity and bank details |
| `cashouts.retrieve(id)` | `GET /v1/cashouts/:id` |
| `cashouts.list({ limit, startingAfter })` | `GET /v1/cashouts` (secret key) |
| `cashouts.transaction(id, { from })` | `POST /v1/cashouts/:id/transaction`: unsigned XDR paying the anchor |
| `faucet.request({ account })` | `POST /v1/faucet` |
| `grants.create({ account, agentKey, label, limits })` | `POST /v1/grants`: a link the owner opens to approve an agent key |
| `grants.retrieve(id)` | `GET /v1/grants/:id`: pending, approved, changed, revoked or expired |
| `hedges.markets()` | `GET /v1/hedges/markets`: rate-lock currencies, spot and forward rates, pool and limits (testnet) |
| `hedges.quote({ currency, side, amount, tenor, capPercent })` | `POST /v1/hedges/quote`: the rate the contract would lock, the margin and scenarios |
| `hedges.create({ ...terms, account, maxSlippagePercent })` | `POST /v1/hedges`: unsigned XDR opening the rate lock |
| `hedges.list({ account })` | `GET /v1/hedges`: an account's rate locks, marked at today's rate |
| `hedges.retrieve(id)` | `GET /v1/hedges/:id` |
| `hedges.settle(id, { account })` | `POST /v1/hedges/:id/settle`: unsigned XDR settling a matured lock at the fixing |
| `hedges.claim({ account })` | `POST /v1/hedges/claim`: unsigned XDR sending a payout the contract held for the account |
| `swaps.markets()` | `GET /v1/swaps/markets`: each pool's oracle rate, spread, reserves, remaining trading limits and breaker state (testnet) |
| `swaps.quote({ sell, buy, amount, venue })` | `POST /v1/swaps/quote`: the best fill now: the FX Pools at the oracle's rate after the spread (one currency for another through the FX Router), or the Stellar order book when it gives more, never below the pools' price. `compared` shows both |
| `swaps.create({ sell, buy, amount, account, to, maxSlippagePercent })` | `POST /v1/swaps`: unsigned XDR with the minimum written in; `to` pays a supplier in its own currency; `TRUSTLINE_REQUIRED` carries a trustline to sign first |
| `status.get()` | `GET /v1/status`: Pappus and the Stellar services it depends on |
| `simulations.get()` | `GET /v1/simulations` |
| `simulations.setMarket({ corridor, scenario })` | `POST /v1/simulations/market` |
| `simulations.runRemittance({ corridor, amount })` | `POST /v1/simulations/remittance` |
| `request(method, path, body, options)` | any endpoint |

## Cash out to a bank

The wallet signs twice: the anchor's sign-in challenge (it can't move money), then the payment. The anchor collects identity and bank details on its own page.

```js
const { challenge, networkPassphrase } = await pappus.cashouts.challenge({ anchor: 'testanchor', account });
const signedChallenge = await wallet.signTransaction(challenge, { networkPassphrase });
const cashout = await pappus.cashouts.create({ anchor: 'testanchor', account, asset: 'USDC', amount: '5', signedChallenge });
window.open(cashout.url); // identity and bank details, on the anchor's page

// Later, when cashouts.retrieve(id) (or the cashout.awaiting_payment webhook) says awaiting_payment:
const { xdr } = await pappus.cashouts.transaction(cashout.id);
await pappus.transactions.submit({ xdr: await wallet.signTransaction(xdr, { networkPassphrase }) });
```

## Webhooks

```js
import { verifyWebhook } from '@pappus/sdk';

// Pass the raw body: a parsed and re-serialised object won't match the signature.
const event = await verifyWebhook(rawBody, headers['pappus-signature'], process.env.PAPPUS_WEBHOOK_SECRET);
```

It works in Node 18+, Deno, Bun, Workers and browsers. It throws `PappusError` with code `INVALID_WEBHOOK_SIGNATURE` when the header is missing or malformed, no signature matches, or the timestamp is more than 300 seconds off (`{ toleranceSec: null }` skips that check). `WEBHOOK_EVENT_TYPES` lists the event types.

## License

Apache-2.0
