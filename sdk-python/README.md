# Pappus SDK for Python

The official Python client for [Pappus](https://pappus.dev): stablecoin payments on Stellar behind an on-chain oracle price guard. It needs Python 3.9 or later, uses only the standard library, and ships type hints.

## Install

The package isn't on PyPI yet. Install it from this folder of the repository:

```sh
pip install ./sdk-python
```

To sign transactions with a secret key, as the examples below do, also install [py-stellar-base](https://github.com/StellarCN/py-stellar-base) (`pip install stellar-sdk`, or `pip install "./sdk-python[stellar]"`). The SDK itself never imports it.

## Quickstart

Send 10 USDC as EURC, signed with a Stellar secret key:

```python
import os

from pappus import Pappus
from stellar_sdk import Keypair, TransactionEnvelope

pappus = Pappus(network="testnet")
keypair = Keypair.from_secret(os.environ["STELLAR_SECRET"])


def sign(xdr: str, network_passphrase: str) -> str:
    envelope = TransactionEnvelope.from_xdr(xdr, network_passphrase)
    envelope.sign(keypair)
    return envelope.to_xdr()


result = pappus.pay(
    from_="USDC",
    to="EURC",
    amount="10.00",
    source=keypair.public_key,
    destination="GB...",  # who receives the EURC
    signer=sign,
)
print(result["hash"], result["explorer"])
```

`pay()` gets a quote, builds the payment from the quote's id (which locks the guard floor), calls your signer, submits, and waits until the transaction is in a ledger. The Stellar network itself refuses to deliver less than the floor. The signer runs in your process, so the secret key never leaves it; Pappus only sees the signed transaction.

`from` is a Python keyword, so the SDK takes `from_` and sends it as `from`.

The same steps, one at a time:

```python
quote = pappus.quotes.create(from_="USDC", to="EURC", amount="250")
if quote["verdict"] != "ok":
    raise RuntimeError(f"{quote['reason']} (largest safe amount: {(quote['maxSafe'] or {}).get('amount')})")

payment = pappus.payments.create(quote_id=quote["id"], source=source, destination=destination)
signed = sign(payment["xdr"], payment["networkPassphrase"])
submitted = pappus.transactions.submit(xdr=signed, network=payment["network"])
transaction = pappus.transactions.wait(submitted["hash"], network=payment["network"])
```

A quote id is good for 60 seconds.

Results are dicts with the API's camelCase keys, exactly as the API returns them. Amounts in them are decimal strings.

## API keys and networks

Pass a key as the first argument. It is sent as `Authorization: Bearer <key>`.

```python
pappus = Pappus(os.environ["PAPPUS_API_KEY"])
```

`sk_test_...` and `sk_live_...` are secret keys; keep them on your server. `pk_test_...` and `pk_live_...` are publishable keys.

The client's default network follows the key: mainnet for `sk_live_` and `pk_live_` keys, testnet for test keys and when there is no key. If you pass a `network` that contradicts the key, for example a live key with `network="testnet"`, the constructor raises `INVALID_ARGUMENT`. Calls that take a network also accept `network=` to override the default for that call.

## Handling errors

Every failure is a `PappusError` with a stable `code`, the HTTP `status`, a `message`, the `request_id` to quote to support, a `docs` link and sometimes `details`. `str(error)` is `"CODE: message"`.

A refused quote is not an error from `quotes.create`: it comes back with `verdict` set to `no_safe_route`, `no_route` or `no_reference`. `pay()` turns a refusal into an error with that code in capitals, and nothing is signed:

```python
from pappus import PappusError

try:
    pappus.pay(from_="USDC", to="ARS", amount="5000", source=source, destination=destination, signer=sign)
except PappusError as error:
    if error.code == "NO_SAFE_ROUTE":
        print(f"Only {(error.details['maxSafe'] or {}).get('amount')} USDC converts safely right now")
    else:
        raise
```

API codes are listed at [pappus.dev/docs#ref-errors](https://pappus.dev/docs#ref-errors). The SDK adds these, with `status` 0 unless noted:

| Code | Means |
| --- | --- |
| `NETWORK_ERROR` | The request did not reach Pappus. |
| `REQUEST_TIMEOUT` | No response within `timeout`. |
| `UNEXPECTED_RESPONSE` | A response that isn't Pappus JSON, such as a proxy error page. `status` is the HTTP status. |
| `WAIT_TIMEOUT` | `transactions.wait()` did not find the transaction in time. |
| `SIGNER_ERROR` | The signer raised or returned no signed transaction. |
| `INVALID_ARGUMENT` | A call was missing something the SDK needs, or an option was invalid. |
| `INVALID_AMOUNT` | An amount was not a valid decimal string. Checked before the request is sent. |
| `INVALID_NETWORK` | `network` was not `"testnet"` or `"mainnet"`. |
| `INVALID_WEBHOOK_SIGNATURE` | A webhook failed verification (raised as `WebhookSignatureError`). |

## Retries and idempotency

The SDK retries network errors, timeouts, 5xx responses, `RATE_LIMITED` (429) and `IDEMPOTENCY_IN_PROGRESS` (409), up to `max_retries` times (default 2), with exponential backoff and jitter. It honours `Retry-After`. If the server asks it to wait more than 30 seconds, it doesn't wait: it raises the error, and `details["retryAfterSec"]` says when to try again.

Every POST carries an `Idempotency-Key`, the same one on every retry, so a retry never does the work twice. By default the key is a random UUID. Pass your own to make a call safe to repeat after a crash or restart:

```python
payment = pappus.payments.create(
    quote_id=quote["id"],
    source=source,
    destination=destination,
    idempotency_key=f"order-{order.id}",
)
payment.last_response.replayed  # True if Pappus returned the first answer for this key
```

The same key with the same body within 24 hours replays the first response. The same key with a different body fails with `IDEMPOTENCY_KEY_REUSED`.

`pay()` takes one `idempotency_key` and derives a key per step from it: `<key>.quote`, `<key>.payment` and `<key>.submit`. Repeating `pay()` with the same key replays the same quote, transaction and submission instead of paying twice.

Every result has a `last_response` attribute that is not part of the data: `ResponseInfo(status, request_id, idempotency_key, replayed)`.

Each method that makes a single request also takes per-call options: `idempotency_key` (POST only), `timeout`, `max_retries` and `headers`.

## Webhooks

Pappus POSTs events as JSON to your endpoint with a `Pappus-Signature` header:

```
Pappus-Signature: t=<unix seconds>,v1=<hex>
```

`v1` is the hex HMAC-SHA256 of `"<t>.<raw body>"`, keyed with your endpoint's signing secret (the whole `whsec_...` string). While a secret is being rotated, the header carries one `v1` per secret, and a match with any of them passes.

`webhooks.verify()` checks the signature and returns the parsed event. It needs the raw request body, exactly as received, so read it before any JSON parsing. A Flask endpoint:

```python
import os

from flask import Flask, abort, request
from pappus import WebhookSignatureError, webhooks

app = Flask(__name__)
WEBHOOK_SECRET = os.environ["PAPPUS_WEBHOOK_SECRET"]  # whsec_...


@app.post("/webhooks/pappus")
def pappus_webhook():
    try:
        event = webhooks.verify(
            request.get_data(),  # the raw body
            request.headers.get("Pappus-Signature", ""),
            WEBHOOK_SECRET,
        )
    except WebhookSignatureError:
        abort(400)

    if event["type"] == "payment.succeeded":
        handle_payment(event["data"])
    return "", 204
```

In FastAPI, read the body with `await request.body()` and pass it the same way.

`verify()` raises `WebhookSignatureError`, a `PappusError` with code `INVALID_WEBHOOK_SIGNATURE`, when the header is missing or malformed, no signature matches, or the timestamp is more than `tolerance` seconds (default 300) from now. The time check refuses replays of old events; pass `tolerance=None` to skip it. Signatures are compared in constant time. You don't need a client or an API key to verify; `Pappus(...).webhooks.verify` is the same function.

An event looks like this:

```json
{
  "id": "evt_...",
  "type": "payment.succeeded",
  "created": "2026-12-27T10:00:00.000Z",
  "mode": "test",
  "apiVersion": "2026-12-01",
  "data": {}
}
```

`mode` is `"test"` or `"live"`. The types are `payment.succeeded`, `payment.failed`, `payment.expired`, `account.created`, `account.owner_rotated`, `agent.added`, `agent.removed`, `agent.revoked_all`, `agent.refused`, `account.swaps_set`, `swap.succeeded`, `transfer.succeeded`, `grant.approved`, `grant.expired`, `deposit.completed`, and `ping`, a test event. `webhooks.EVENT_TYPES` holds the same list. Ignore types you don't handle, since more may be added, and use the event `id` to skip an event you have already processed.

To test your endpoint, `webhooks.sign(body, secret)` returns the header value Pappus would send for `body`.

## Amounts

Amounts are decimal strings, such as `"100.50"`. The SDK also accepts a `decimal.Decimal` and sends it in fixed-point notation. It refuses floats, which can't hold most decimal amounts exactly, and ints, which could be read as whole units or as subunits. To do arithmetic, convert to integer subunits and back:

```python
from pappus import from_units, to_units

margin = to_units(quote["best"]["amountOut"]) - to_units(quote["minOut"])  # 7 decimals by default
from_units(margin)  # e.g. "0.4000000": how far the best route clears the floor
```

`to_units` applies the API's rules: no signs, exponents or separators, at most `decimals` places, and more than zero unless `allow_zero=True`. Methods with an `amount` argument check it the same way before sending the request, with 7 decimals, or 6 for CCTP deposits.

## Options

```python
Pappus(
    api_key=None,                  # sent as Authorization: Bearer
    network=None,                  # "testnet" or "mainnet"; None follows the key, else testnet
    base_url="https://pappus.dev",
    timeout=20.0,                  # seconds, per attempt, for connecting and for each read
    max_retries=2,
    headers=None,                  # extra headers on every request
)
```

Requests send `User-Agent: pappus-python/<version>`.

## All methods

| Method | Endpoint |
| --- | --- |
| `quotes.create(from_=, to=, amount=, tolerance_bps=, fee_bps=)` | `POST /v1/quotes` |
| `payments.create(quote_id=, source=, destination=, memo=, fee_account=)` | `POST /v1/payments`; or pass `from_`, `to` and `amount` instead of `quote_id` |
| `transactions.submit(xdr=)` | `POST /v1/transactions` |
| `transactions.retrieve(hash)` | `GET /v1/transactions/:hash` |
| `transactions.wait(hash, timeout=60, interval=2)` | polls `GET /v1/transactions/:hash` |
| `pay(...)` | quote, payment, sign, submit, wait |
| `pairs.list()` | `GET /v1/pairs` |
| `corridors.list(network="mainnet", tolerance_bps=)` | `GET /v1/corridors` (mainnet only today) |
| `pulse.get()` | `GET /v1/pulse` |
| `proof.get()` | `GET /v1/proof` |
| `accounts.create(owner_public_key=)` | `POST /v1/accounts` |
| `accounts.retrieve(address)` | `GET /v1/accounts/:address` |
| `accounts.agents.retrieve(address, key)` | `GET /v1/accounts/:address/agents/:key` |
| `accounts.calls.prepare(address, action=)` | `POST /v1/accounts/:address/calls` |
| `accounts.calls.submit(address, auth_entry=, valid_until_ledger=, signature=)` | `POST /v1/accounts/:address/calls/submit` |
| `deposits.cctp.prepare(source_chain=, amount=, recipient=, max_fee=)` | `POST /v1/deposits/cctp` |
| `deposits.cctp.complete(source_chain=, tx_hash=, submitter=)` | `POST /v1/deposits/cctp/complete` |
| `payment_links.create(label=, amount=, currency=, destination=, return_url=)` | `POST /v1/payment_links` (secret key): a hosted checkout at `url` |
| `payment_links.list(limit=, starting_after=)` | `GET /v1/payment_links` (secret key) |
| `payment_links.retrieve(id)` | `GET /v1/payment_links/:id` |
| `payment_links.update(id, active=, label=, description=)` | `POST /v1/payment_links/:id` (secret key) |
| `payment_links.pay(id, source=, from_=)` | `POST /v1/payment_links/:id/payments` |
| `anchors.list(network=)` | `GET /v1/anchors`: anchors that pay out to bank accounts, with live limits |
| `cashouts.challenge(anchor=, account=)` | `POST /v1/cashouts/challenge`: the anchor's sign-in challenge for the wallet to sign |
| `cashouts.create(anchor=, account=, asset=, signed_challenge=, amount=)` | `POST /v1/cashouts`: the anchor's page for identity and bank details |
| `cashouts.retrieve(id)` | `GET /v1/cashouts/:id` |
| `cashouts.list(limit=, starting_after=)` | `GET /v1/cashouts` (secret key) |
| `cashouts.transaction(id, from_=)` | `POST /v1/cashouts/:id/transaction`: unsigned XDR paying the anchor |
| `faucet.request(account=)` | `POST /v1/faucet` |
| `grants.create(account=, agent_key=, label=, limits=, ...)` | `POST /v1/grants`: a link the owner opens to approve an agent key |
| `grants.retrieve(id)` | `GET /v1/grants/:id`: pending, approved, changed, revoked or expired |
| `hedges.markets()` | `GET /v1/hedges/markets`: rate-lock currencies, spot and forward rates, pool and limits (testnet) |
| `hedges.quote(currency=, side=, amount=, tenor=, cap_percent=)` | `POST /v1/hedges/quote`: the rate the contract would lock, the margin and scenarios |
| `hedges.create(account=, ..., max_slippage_percent=)` | `POST /v1/hedges`: unsigned XDR opening the rate lock |
| `hedges.list(account=)` | `GET /v1/hedges`: an account's rate locks, marked at today's rate |
| `hedges.retrieve(id)` | `GET /v1/hedges/:id` |
| `hedges.settle(id, account=)` | `POST /v1/hedges/:id/settle`: unsigned XDR settling a matured lock at the fixing |
| `hedges.claim(account=)` | `POST /v1/hedges/claim`: unsigned XDR sending a payout the contract held for the account |
| `swaps.markets()` | `GET /v1/swaps/markets`: each pool's oracle rate, spread, reserves, remaining trading limits and breaker state (testnet) |
| `swaps.quote(sell=, buy=, amount=, venue=)` | `POST /v1/swaps/quote`: the best fill now: the FX Pools at the oracle's rate after the spread (one currency for another through the FX Router), or the Stellar order book when it gives more, never below the pools' price. `compared` shows both |
| `swaps.create(account=, sell=, buy=, amount=, to=, max_slippage_percent=)` | `POST /v1/swaps`: unsigned XDR with the minimum written in; `to` pays a supplier in its own currency; `TRUSTLINE_REQUIRED` carries a trustline to sign first |
| `status.get()` | `GET /v1/status`: Pappus and the Stellar services it depends on |
| `simulations.get()` | `GET /v1/simulations` |
| `simulations.set_market(corridor=, scenario=)` | `POST /v1/simulations/market` |
| `simulations.run_remittance(corridor=, amount=)` | `POST /v1/simulations/remittance` |
| `webhooks.verify(payload, signature_header, secret)` | checks a webhook; no request |
| `request(method, path, body, query=)` | any endpoint |

Keyword arguments are snake_case and map to the API's camelCase fields. Nested objects, such as an account `action`, grant `limits` or a call `signature`, are dicts with the API's camelCase keys, sent as they are.

## Coming from the JavaScript SDK

The Python SDK follows the JavaScript one, with these differences:

- Times are in seconds (`timeout=20.0`), not milliseconds.
- A signer is a function `(xdr, network_passphrase) -> signed_xdr`, and `pay()` needs `source`, since a plain function can't report its address. There is no `keypairSigner`; the quickstart shows the equivalent with `stellar_sdk`.
- Calls are synchronous and there is no `signal`.
- Amounts are checked before sending, so a bad amount raises `INVALID_AMOUNT` with `status` 0 instead of a 400 from the API.
- Attributes are snake_case: `error.request_id`, `result.last_response.request_id`.

## License

Apache-2.0
