# Pappus

[![CI](https://github.com/kunal-drall/pappus/actions/workflows/ci.yml/badge.svg)](https://github.com/kunal-drall/pappus/actions/workflows/ci.yml) [![Verify on Stellar](https://github.com/kunal-drall/pappus/actions/workflows/verify.yml/badge.svg)](https://github.com/kunal-drall/pappus/actions/workflows/verify.yml)

Foreign exchange for stablecoin money, on Stellar. A business holds dollars, converts to pesos and reais at the oracle's rate, pays a supplier exactly what they invoiced in the supplier's own currency, and locks next month's rate today. Every price comes from one oracle rate, and the contracts hold each move to it.

**Pay from a Treasury fund.** The Stellar Development Foundation's post welcoming Ondo's USDY suggests that "rather than holding non-interest-bearing pre-funded accounts, businesses can hold value in USDY and convert it when needed" ([SDF](https://stellar.org/blog/foundation-news/welcoming-ondo-s-usdy-to-the-stellar-network)). Pappus does the converting. A business holds the Treasury coin, asks to pay 10 BRL and signs once, and the supplier receives reais. On testnet the coin is tUSDY, a test stand-in priced at USDY's real price from RedStone's feed on Stellar mainnet.

One network, three ways in:

- **The app** ([app.pappus.dev](https://app.pappus.dev)) for finance teams: Home (balances valued at the oracle's rate, live rates, recent activity), Convert, Pay, Rate locks and Activity. The user's wallet keeps the keys and signs every move.
- **The API** ([pappus.dev/docs](https://pappus.dev/docs)) for platforms, wallets and AI agents: REST, JavaScript and Python SDKs, an MCP server, OpenAPI, a `<pappus-pay>` widget and a developer console.
- **The protocol** (`contracts/`): FX Pools, the FX Reserve, the FX Router, the FX Guard, FX Hedge, the FX Feed and the Pappus Account, Soroban contracts anyone can call.

**Try it:** [app.pappus.dev](https://app.pappus.dev) on Stellar testnet (connect a testnet wallet, tap **Get test money**), or run it yourself with `npm install && npm start` ([How to run](#how-to-run)). [What's real and what's simulated](#whats-real-and-whats-simulated) is spelled out below.

The site is designed for **pappus.dev**, and the Node server serves it with the API: a landing page, the app, a developer console, docs, and status, security and privacy pages.

## For judges: check it in five minutes

1. **Check the record against Stellar, with no key:** `npm install && npm run verify`. It also runs daily in CI; the badge above shows the latest result.
   - It confirms that each contract above runs the wasm `deployments/testnet.json` names.
   - It checks all 86 recorded transactions. Every one succeeded except the two meant to fail: a payment under the guard's floor, refused by the network, and a Treasury payment asking more reais than the rates allow, refused by the FX Router.
   - It reads the reserve's backing and its locked issuer, and checks the Treasury coin's feed against RedStone's record on mainnet. It quotes through the pools, the router and the reserve, and asks the mainnet guard for a live quote.
2. **Pay a supplier in their currency.**
   - Open [app.pappus.dev](https://app.pappus.dev) and connect a Stellar testnet wallet (Varial/Freighter, or paste an address).
   - Tap **Get test money**. The first time, sign the trustlines it asks for.
   - In **Pay**, send someone exactly 10 BRL from USDC and sign once. No second account? **Use Pappus's test recipient** fills in a testnet account that holds every test coin. The link opens the transaction on stellar.expert.
3. **Pay from a Treasury fund.**
   - **Get test money** also gives 10 tUSDY, the test Treasury coin. A wallet that got test money before 31 December signs one more trustline.
   - In **Pay**, tap **Pay from it** under what you pay, ask for 10 BRL, and sign once. The receipt shows the tUSDY sold, the price from RedStone's USDY/USD feed, the dollars that passed between the pools, and the reais delivered.
   - [`/v1/treasury?network=testnet`](https://pappus.dev/v1/treasury?network=testnet) shows RedStone's latest record on mainnet and the record the FX Feed publishes.
4. **Mint and burn reserve-issued pesos.**
   - In **Convert**, sell 5 USDC for pMXN, then sell it back.
   - [`/v1/reserves?network=testnet`](https://pappus.dev/v1/reserves?network=testnet) shows the supply and backing move.
5. **Lock a rate.** **Rate locks** fixes next month's BRL or MXN rate against a capped margin. The default, $50 with a 10% margin, puts up 5 USDC, so it fits in the 10 that **Get test money** gives.
6. **See the guard refuse on mainnet.** Run:

   ```sh
   curl -s https://pappus.dev/v1/quotes -H 'content-type: application/json' \
     -d '{"network":"mainnet","from":"USDC","to":"ARS","amount":"50000"}'
   ```

   The response has `verdict: "no_safe_route"`, the floor, and `maxSafe`, the most the real order book can take right now (a few hundred dollars). With `"amount":"100"` the verdict is `ok`, and `POST /v1/payments` builds a payment that carries the floor as `destMin`.

Every commit in this repository was made from 27 December 2026 on, after submissions opened on 14 December; `git log` shows each date.

## What's different

Oracle-priced FX pools are where Mento started, and Pappus has them too. What Pappus adds is one oracle rate under every FX action, so a business sees one number everywhere and nothing fills below it:

- **Payments that refuse a bad price.** The guard's floor is the path payment's `destMin`, so the network itself rejects a conversion below it. Live on mainnet.
- **Best execution, floored.** A swap fills on the Stellar order book when the book pays more than the FX Pools, or when the pools can't fill (paused, short of inventory, at a trading limit). It never fills below the pools' price, because that price is the path payment's minimum. The pools backstop thin books, and a thin or manipulated book can't undercut them.
- **Pay in their currency.** The FX Router delivers to any account: one signature turns a payer's reais or dollars into a supplier's pesos. Neither side holds the dollars in between.
- **Pay from a Treasury fund.** A business keeps its float in a tokenized Treasury fund instead of idle dollars, and pays in reais from it with one signature. The router sells the fund's coin for dollars at RedStone's price, then the dollars for reais. RedStone publishes USDY at least every 12 hours, too seldom for a pool that wants a price under 10 minutes old. So an adapter (`contracts/fx-feed`) republishes each record on the pool's 5-minute grid until it is 13 hours old, and limits how far one record can move from the last.
- **Rate locks.** Cash-settled FX forwards (`contracts/fx-hedge`) fix today's rate for a payment up to 90 days out, settled at the oracle's fixing, with the margin as the most either side can lose. As far as Mento's own pages describe it, it offers spot swaps, not hedging.
- **Accounts for AI agents.** Post-quantum (ML-DSA-44) smart accounts whose agent keys spend within on-chain limits, and an MCP server whose tools quote and build all of the above.
- **Coins a contract issues, netted against the rate locks.** Mento issues its own stablecoins: USDm and EURm against a reserve, most other currencies as CDP-backed synthetics. Pappus's FX Reserve issues pMXN against USDC on testnet. The coin's issuer key is locked, so the contract is the only minter, and it never mints below a 120% backing floor. Redemptions pay pro rata below full backing, so no holder gains by leaving first. The reserve owes pesos, while a business's rate lock to pay dollars leaves the lock pool long pesos; `GET /v1/reserves` shows how far the two books offset. The plan for coins, the reserve and other chains is in [docs/coins-and-reserve.md](docs/coins-and-reserve.md).
- **No token.** Mento is governed by the MENTO token. Pappus has none, and none is planned for now: parameters are bounded in code. On mainnet, pools hold the coins licensed anchors already issue and redeem (Anclap's ARS, Link's NGNC), and cash-out reaches a bank through the same anchor.

## The market

Figures as of December 2026, with sources:

- **The need.** $14.4tn moved across borders between small and mid-sized businesses in 2025, the largest revenue pool in cross-border payments ([FXC Intelligence](https://fxcintel.com/research/reports/how-big-is-the-b2b-cross-border-payments-market)). Sending $200 still costs 6.36% on average, and 8.46% into Sub-Saharan Africa ([World Bank RPW, Q3 2025](https://remittanceprices.worldbank.org/)).
- **Stablecoins are already the rail.** Latin America received $594bn of crypto value from mid-2025 to mid-2026, and stablecoins carried 32% of its cross-border value ([Chainalysis](https://www.chainalysis.com/blog/latin-america-crypto-adoption-2026/)). Real-economy stablecoin payments ran at about $390bn a year at the end of 2025, $226bn of it B2B ([McKinsey and Artemis](https://www.mckinsey.com/industries/financial-services/our-insights/stablecoins-in-payments-what-the-raw-transaction-numbers-miss)).
- **The gap is the exchange rate.** Non-dollar stablecoins are 0.87% of the $281bn supply ([DefiLlama](https://defillama.com/stablecoins)), and local-currency coins on Stellar total under $250k. So the conversion still happens off-chain, at a markup the business can't see. Pappus prices it on-chain, against an oracle, with a floor the network enforces.
- **Stellar is where the anchors are.** Anclap (ARS, PEN) and Link (NGNC) issue and redeem local currency on Stellar, MoneyGram pays out on it, and Reflector's mainnet FX oracle covers 24 currencies, including the Peruvian sol, which neither Chainlink nor Pyth carries on any chain.
- **The honest limits.** Liquidity in local-currency coins is thin everywhere, so at first Pappus is a pricing, guard and routing layer over anchors that pay out off-chain. Cash-settled rate locks count as derivatives in the US, the EU and Mexico, so they go to mainnet only through a licensed partner; Brazil treats stablecoin transfers as FX operations. The large, licensed players (Bitso Business, Circle's StableFX, Bridge) are the competition, and the reason Pappus starts as open infrastructure they could also route through.

## What it does

**Guarded conversions.** Pappus prices a conversion at what the coins trade at, from Reflector oracles on Stellar (for Stellar-traded coins, the median of the last hour on the Stellar exchange). It holds that price to a band around the official exchange rate, and refuses if the sources are stale, disagree, or the market is jumping. It then writes the floor (reference less your tolerance) into the payment as `destMin`. If the market can't pay the floor, the network rejects the payment and nothing is exchanged.

**Corridors.** The supported coins are USDC, EURC, Argentine peso (ARS, from Anclap), Peruvian sol (PEN, from Anclap) and Nigerian naira (NGNC, from Link). For each local currency, Pappus measures live how much USDC converts at or above the floor on the Stellar exchange. It also shows which licensed anchor pays out to banks, and at what fee.

**Post-quantum accounts with capped agent keys.** A Pappus Account is a Soroban smart account.
- **Owner key:** ML-DSA-44 (FIPS 204), verified on-chain with Protocol 30's `ml_dsa_44_verify`. The key is created and kept in the user's browser.
- **Agent keys:** Ed25519 keys that can only `transfer` named tokens out of the account itself, up to a limit per period and an optional cap per payment, to an optional list of up to 8 payees, until they expire. An agent can remove itself; `revoke_all` (or rotating the owner) switches every agent off at once.
- **Agents that convert (v4):** once the owner names the FX Router and its pools (`set_swaps`), an agent can also swap the account's coins through them. What it sells counts against its limit for that coin, once (the router's pull of the coin is matched to the swap, not counted again), and what it buys goes to the account or to one of its payees. So an agent can pay a supplier exactly 10 BRL out of a USDC balance, and nothing more than its owner allowed. It can't name a pool the owner didn't, so it can't route funds through a contract of its own.
- **Approval links:** an agent asks for its own key with `POST /v1/grants` and sends the owner the link. The owner reviews it at `/approve`, can tighten the limits, and signs in the browser; the agent polls `GET /v1/grants/:id`.
- **Fees:** the relayer pays network fees but has no authority over funds.

**An FX Reserve and its coin (testnet).** `contracts/fx-reserve` issues pMXN, a Mexican peso redeemable for its value in USDC at Reflector's rate.
- **Mint and redeem.** Sell it USDC and it mints pMXN at the oracle's rate less the spread; sell pMXN back and it burns it and pays USDC.
- **Floor.** A mint must leave the reserve holding at least 120% of what the coin outstanding is worth. The operator can withdraw only the excess.
- **Safety.** It has the FX Pool's breakers, limits and interface, so the FX Router routes through it like any pool: reais to a supplier who receives newly minted pesos is one transaction.
- **Proof.** `GET /v1/reserves` reads the backing, whether the issuer is locked and the currency exposure from the chain.

**CCTP V2 deposits.** Pappus builds the approve and `depositForBurnWithHook` calls on Ethereum, Base or Arc. It then completes the mint on Stellar, including straight into a Pappus Account.

**Integrator fees.** Any quote or payment can carry `feeBps`, paid to the integrator in the same transaction.

**Built to integrate.**
- **Quote ids:** an `ok` quote returns an `id` that locks its floor for 60 seconds; pass it as `quoteId` to build the payment. The id is HMAC-signed and needs no storage.
- **Safe retries:** every POST honours an `Idempotency-Key` (24 hours), every response carries an `x-request-id`, and errors have stable codes, a request id and a docs link.
- **Readable outcomes:** refusals tell you why (`maxSafe` says how much would clear the floor). `GET /v1/transactions/:hash` reads the payment back: sent, floor, delivered, or why it was refused. A shareable receipt page lives at `/t/:hash`.
- **Clients:**
  - A dependency-free JavaScript and TypeScript SDK (`sdk/`, served at `/sdk/v1/index.js`), whose `pay()` quotes, builds, signs, submits and waits.
  - A `<pappus-pay>` web component (`/widget/v1.js`, guide at `/widget`): checkout in one tag, with Varial, MetaMask (mainnet), a SEP-7 fallback or your own signer.
  - A dependency-free Python SDK (`sdk-python/`, package `pappus`, Python 3.9+) with the same resources, `pay()` and webhook verification.
  - A remote MCP server at `/mcp` for AI assistants.

**A console for developers.** Sign in at `/dashboard` with a passkey: no password, no email.
- **API keys:** secret (`sk_test_`, `sk_live_`) and publishable (`pk_`) keys, stored as hashes, with roll and revoke. A test key means testnet and a live key mainnet.
- **Logs:** every request a key makes, with its body and response, for 14 days, plus a 14-day usage chart.
- **Payments:** each payment a key builds is followed until it settles, fails or expires, even when the payer's wallet submits it directly. Also at `GET /v1/payments`.
- **Webhooks:** signed (HMAC-SHA256, Stripe-style `t=…,v1=…`), retried 8 times over a day and a half, with secret rotation, test events, delivery history and SSRF protection. Events are also at `GET /v1/events`.
- **Recovery:** a one-time recovery code, extra passkeys, and workspace deletion.
  - An OpenAPI 3.1 spec at `/openapi.json`, checked against the live routes by the test suite.
  - `llms.txt` for coding assistants.

**Simulator.** The Argentina, Peru and Nigeria corridors, rebuilt on testnet so anyone can try them without real money.
- **Real:** the reference rate (Reflector FX on mainnet), the guard's floor, and the Stellar testnet transactions.
- **Simulated, and labelled so everywhere:** test ARS, PEN and NGNC issued by Pappus, worth nothing; the order book, placed by a Pappus market maker; the bank payout, priced from the real anchor's published fees.
- **Markets:** switch each corridor between healthy, thin and manipulated, then send up to 500 test USDC and watch the payment settle or be refused on-chain. The dashboard's Simulator tab and `/v1/simulations` do this.

**Swaps at the oracle's rate, or better** at [app.pappus.dev](https://app.pappus.dev/#convert). On a thin corridor a large order walks the order book and pays for it. An FX Pool swaps at the reference rate instead, whatever the size, and the order book fills only when it beats that.
- **The contract:** `contracts/fx-pool` holds USDC and one local coin and swaps them at Reflector's FX rate less a fixed spread (0.3%; 1% from Friday 21:00 to Sunday 21:00 UTC, when FX markets shut, instead of closing). The trader signs the least they'll accept.
- **Circuit breakers:** no swap on an oracle rate older than 10 minutes, or one that moved more than 3% from the oracle's previous record. Both clear on the next record in line.
- **Trading limits:** net USDC in or out is capped per 5-minute window and per UTC day, so a bad price can't drain the pool.
- **Operator limits:** the operator sets terms within fixed bounds and manages inventory; the oracle and the two coins are fixed at deployment.
- **Where:** `/app#swap` signs with Varial and adds the trustline first if needed. The same flow is at `/v1/swaps`, in both SDKs and as MCP tools.
- **Currencies:** one pool per currency, each with its own reserves and limits: the Argentine peso, Brazilian real and Mexican peso on testnet. Rate locks cover the same three plus the euro.
- **Between currencies:** `contracts/fx-router` swaps reais for pesos, or any two of the three, in one transaction. It sells the first coin to its pool for USDC, then the USDC to the second pool. Each pool prices its own leg and applies its own breakers and limits. The trader's minimum covers the whole route. The trader signs for the route and the coin they sell, and the router authorizes its own transfers to the pools, so the USDC in the middle never touches the trader's account. The router has no owner, no settings and no storage.
- **Paying someone else:** the router delivers what a route buys to any account (`to` on `POST /v1/swaps`), through one pool or two. A business pays a supplier in pesos from its reais or dollars with one signature; the supplier needs only a trustline.
- **Best execution:** every quote also asks the Stellar order book for the same amount. The book fills when it gives more than the pools, or when they can't fill, as a path payment whose `destMin` is never below the pools' price. With no fresh, steady oracle rate nothing fills. `venue` says which fills and `compared` shows both figures; `venue: "fx_pool"` or `"stellar_dex"` allows only one.
- **Testnet only:** the testnet pools trade test coins from the Pappus test issuer. A mainnet pool needs an anchor partner to supply each local coin.

**Paying from a Treasury fund (testnet).** A business holds a tokenized Treasury fund instead of an idle prefunded account, and converts only when it pays.
- **The coin:** tUSDY, a test coin from the Pappus test issuer that stands in for Ondo's USDY, which has no testnet issuer. **Get test money** gives 10.
- **The price:** RedStone's USDY/USD feed on Stellar mainnet (`CBMGLKUQ…WYRF`), which publishes on a 0.5% move or every 12 hours. Every 10 minutes the keeper copies a newer record into the testnet FX Feed, with RedStone's own price and timestamp.
- **The adapter:** `contracts/fx-feed` serves SEP-40 to the FX Pool. It republishes the latest record at each 5-minute mark, so the pool's freshness rule and its breaker (which compares with the record one step earlier) work on a twice-daily feed. It stops publishing once the record is 13 hours old, so the pool stops trading rather than use a stale price. A pushed record must be newer than the last and within 2% of it. In Oracle mode the same contract reads a SEP-40 source such as RedStone's directly, with no keeper; that mode is built and tested, not deployed.
- **The pool:** an FX Pool holds USDC and tUSDY at the feed's price less 0.1%, with a 1% breaker, the currency pools' 5-minute and daily limits, and about 70 USDC.
- **Paying:** in **Pay**, tap **Pay from it**. The FX Router sells the tUSDY to its pool for dollars, then the dollars to the real's pool. The supplier receives exactly what was asked, or nothing moves. The receipt shows what was sold, at what price, and what arrived.
- **Where:** `/app#pay`, `GET /v1/treasury`, and `POST /v1/swaps` with `sell: "tUSDY"` and `to` set to the payee.

**Rate locks for small businesses** at [app.pappus.dev](https://app.pappus.dev/#lock). A business that will pay or be paid in dollars later fixes today's exchange rate for ARS, BRL, MXN or EUR, from 10 minutes to 90 days.
- **The contract:** `contracts/fx-hedge` is a cash-settled forward. The locked rate is the Reflector FX rate carried to the date plus a spread. The business pays a margin (5 to 50% of the amount) and the pool reserves the same, so the payout is capped at the margin both ways.
- **Settlement:** at maturity the contract reads the oracle's price for that exact five-minute mark, or the first record within an hour after it, and pays the difference in USDC. Pappus settles matured locks within minutes; anyone else can too. If the owner can't receive USDC then, the contract holds the payout for them to claim. If no fixing exists, both margins go back.
- **Operator limits:** the operator can withdraw only free liquidity, never reserved liquidity or margins. The oracle and token are fixed at deployment, and there is no upgrade function.
- **Where:** the app signs with Varial (or any wallet, by pasting a signed XDR). The same flow is at `/v1/hedges`.
- **Testnet only:** a forward is a regulated derivative, so real money waits for a licensed partner.

| | Status |
|---|---|
| Guarded quotes and payment building, corridor monitor | Live on mainnet |
| FX Guard contract (reference computed on-chain) | Testnet |
| Pappus Accounts and agent keys | Testnet |
| CCTP V2 deposits | Testnet |
| Simulator (test corridors, switchable markets) | Testnet |
| Swaps at the oracle's rate (FX Pool contract, `/app#swap`) | Testnet |
| Best execution against the order book, floored at the pools' price | Testnet |
| Paying another account in its currency (FX Router) | Testnet |
| Paying from a Treasury fund (FX Feed, tUSDY pool, RedStone's mainnet USDY price) | Testnet |
| Rate locks (FX Hedge contract, `/app#lock`) | Testnet |
| JavaScript SDK, web component, MCP server, OpenAPI spec, receipts | Live |

## How to run

The live demo is [app.pappus.dev](https://app.pappus.dev) (testnet) and [pappus.dev](https://pappus.dev). To run it yourself, you need Node 22.18 or newer; TypeScript runs directly, with no build step.

```sh
npm install
npm start         # the one command: http://localhost:8787 (site), /app (the app), /docs, /v1 (API)
npm test          # 257 tests, no network: guard maths, pool and reserve maths, quotes, the feed keeper, the relayer's allowlist, HTTP
npm run typecheck
npm run verify    # no key: each contract's wasm, all 86 recorded transactions, live reserve, feed and pool state, a mainnet quote
```

With no `.env`, the site, the app's rates, quotes, swap quotes, corridors and payment building all work against the contracts already deployed on testnet and against mainnet. Anything the relayer pays for also needs a testnet relayer key: test money, Pappus Accounts, CCTP relaying and the simulator. `npm run deploy` creates one in `.env` (next section).

Environment variables. All are optional for local use, and none are secrets in the repo:

| Variable | What it does |
| --- | --- |
| `PORT` | Port to listen on. Default 8787. |
| `PAPPUS_RELAYER_SECRET` | Testnet account that pays fees for accounts, the faucet and the simulator, and operates the testnet pools, reserve, rate-lock pool and the Treasury coin's feed. Also the default root for derived secrets. Kept in `.env`, which git ignores. |
| `PAPPUS_DATA_DIR`, `PAPPUS_DB_PATH` | Where the SQLite database lives. Default `data/pappus.db`; on Railway, a volume at `/data`. |
| `PAPPUS_DATA_KEY` | Key that seals webhook secrets at rest. Defaults to one derived from the relayer secret. |
| `PAPPUS_PUBLIC_URL` | Origin used in receipt and approval links. Default `https://pappus.dev`. |
| `PAPPUS_ORIGINS` | Comma-separated origins allowed to sign in to the console. Localhost is always allowed. |
| `PAPPUS_CANONICAL_HOST` | Redirects page requests on other hosts here, so passkeys stay on one domain. |
| `PAPPUS_APP_HOST` | Host that serves the app at `/`, for example `app.pappus.dev`. Unset, the app is at `/app`. |
| `PAPPUS_TESTNET_HEDGE` | FX Hedge contract id, if not the one in `deployments/testnet.json`. |
| `PAPPUS_TRUST_PROXY=1` | Trusts `X-Forwarded-For` for rate limits behind a proxy. |
| `PAPPUS_ACCESS_LOG=0` | Turns off the JSON access log. |

### Contracts and your own testnet deployment

```sh
cd contracts
cargo test                    # 137 tests: 15 fx-feed, 22 fx-guard, 22 fx-hedge, 14 fx-pool, 13 fx-reserve, 10 fx-router, 41 pq-account
stellar contract build        # needs stellar-cli 30 or newer (Protocol 30)
cd ..
npm run deploy                # creates and funds a testnet relayer in .env, uploads both contracts,
                              # creates the guard and its pairs, writes deployments/testnet.json
npm run demo -- --fund-relayer   # once: gives the relayer test USDC (the faucet mints its own ARS, BRL, MXN)
npm run demo                  # mainnet quote, an on-chain refusal, and the full account lifecycle
```

`npm run demo` writes what it did to `deployments/testnet-demo.json`. The landing page's "Check it on Stellar" section reads that file.

```sh
npm run sim:setup             # funds the simulator accounts, issues test ARS/PEN/NGNC, gives the sender
                              # 250 test USDC from the relayer, opens healthy markets; safe to re-run
```

```sh
npm run deploy:hedge          # deploys the FX Hedge contract with the relayer as operator, opens the
                              # ARS/BRL/MXN/EUR markets and funds the pool with 250 test USDC;
                              # --retire withdraws the previous contract's free pool first
npm run deploy:pool           # deploys an FX Pool for a simulated currency (--currency ARS) and stocks
                              # it with 60 test USDC and 100,000 of the test coin
npm run deploy:router         # deploys the FX Router (no owner or settings) and quotes every route
                              # between the recorded pools
npm run deploy:reserve        # creates a coin issuer, deploys the FX Reserve as the coin's only minter,
                              # locks the issuer, adds a 100 USDC buffer, then mints and redeems once
npm run deploy:treasury       # creates the test Treasury coin (tUSDY) and its FX Feed, with the relayer
                              # as operator, and pushes RedStone's latest USDY record from mainnet
npm run deploy:pool -- --currency tUSDY   # the coin's FX Pool, at the feed's price less 0.1%
npm run demo:treasury         # a business pays a supplier 10 BRL from tUSDY, then a payment the router
                              # refuses; writes deployments/testnet-treasury.json
npm run ttl                   # how long each contract, wasm and pair has before Soroban archives it;
                              # --extend renews whatever has under 60 days (run it every month or two)
```

The simulator's keys (issuer, market maker, sender, test anchor) are derived from the relayer secret, so there is nothing extra to store. The accounts and setup transactions go into `deployments/testnet.json`.

### Deploy

The server is one Node process with no build step; its database is one SQLite file. On [Railway](https://railway.com):

- Start command `node src/server.ts`, healthcheck `/health`. `.node-version` pins Node 22.
- Variables: `PAPPUS_RELAYER_SECRET` and `PAPPUS_TRUST_PROXY=1`. Set the secret from `.env` without printing it: `node -e "…" | railway variable set PAPPUS_RELAYER_SECRET --stdin`.
- `railway up` uploads the folder. `.railwayignore` keeps `.env` out and `deployments/` in.

Endpoints that spend the relayer's testnet funds are limited per client per hour and submitted one at a time: account creation 10, faucet 5, account calls 120, CCTP completion 30, simulator market changes 40, simulator remittances 60.

## Deployed on testnet

| | |
|---|---|
| FX Guard contract | [`CBQT7VXAG776VU4QVIQVZAJTLTBXMKPOV2BQ7LKELMLOCTHLXXM5YY3L`](https://stellar.expert/explorer/testnet/contract/CBQT7VXAG776VU4QVIQVZAJTLTBXMKPOV2BQ7LKELMLOCTHLXXM5YY3L) |
| FX Hedge contract (rate locks) | [`CAIXA3FUIT5MSNKPTZ6TRLRRFWJ6CH2VEPZPLY6DOIJNAUX64SXGUO6K`](https://stellar.expert/explorer/testnet/contract/CAIXA3FUIT5MSNKPTZ6TRLRRFWJ6CH2VEPZPLY6DOIJNAUX64SXGUO6K) |
| FX Pool contracts (swaps) | USDC/ARS [`CBRD7235…RAXQ`](https://stellar.expert/explorer/testnet/contract/CBRD7235BBUCYNZIQQS6PJGETJPFQYLQLQWWYLX4D35BTZ3OGH57RAXQ), USDC/BRL [`CCY2ENIV…5CLP`](https://stellar.expert/explorer/testnet/contract/CCY2ENIV72K2RZJZGVQRKJ4BBTR7M35EQT3XU2L4FUCLFLCY5DFZ5CLP), USDC/MXN [`CATSFEWM…RFWI`](https://stellar.expert/explorer/testnet/contract/CATSFEWMSTFLMTJ636F7U5HC5DDMRNE77NPUQ57E5DMXXZ5T4TBTRFWI) |
| FX Router contract v2 (routes of one or two pools, paid to any account) | [`CBLFWJCSQT3EI7PGNKEMP7F4ISOSA6WJAO3EUEHMSCN3SPHSI5XNQ35N`](https://stellar.expert/explorer/testnet/contract/CBLFWJCSQT3EI7PGNKEMP7F4ISOSA6WJAO3EUEHMSCN3SPHSI5XNQ35N); v1 (two pools, to the trader) [`CB4OSEFT…UEJ`](https://stellar.expert/explorer/testnet/contract/CB4OSEFTMQA2BWH5SV5APBBJWS6MRAJHTHRHYKBJ5EG5BFRHMJZYCUEJ) still runs |
| FX Reserve contract (issues pMXN) | [`CARQ7UCNIDVVAV74RIL47W5PX6KSC2WXYQNLNTQ7YPXRKENNFCST67AY`](https://stellar.expert/explorer/testnet/contract/CARQ7UCNIDVVAV74RIL47W5PX6KSC2WXYQNLNTQ7YPXRKENNFCST67AY) |
| pMXN issuer, locked: master key weight 0, no other signer | [`GBRA6RCZ…JEUL`](https://stellar.expert/explorer/testnet/account/GBRA6RCZJ5ULZOEFCHNJATV2RBURENOLEGLXLLPFCMRHXLETNR6KJEUL); coin contract [`CD7EUQ6O…3NCA`](https://stellar.expert/explorer/testnet/contract/CD7EUQ6ONIKWRLAENTJAUOXTNZLSPWERJEBTHESYKXEDH4MSHMSF3NCA) |
| The issuer makes the reserve the coin's admin, then locks itself | [`set_admin` `419f2f59…3048`](https://stellar.expert/explorer/testnet/tx/419f2f59e136da5bb44d6b6949fe8a77a22f658d15da37930f3bb13fa09b3048), [lock `10bb49a4…6ccd`](https://stellar.expert/explorer/testnet/tx/10bb49a4a436f988f6f85e3c6b15131cf3153d055a42e7da1e8cd5a6978d6ccd) |
| The reserve's 100 USDC buffer; 10 USDC minted into 198.50 pMXN; 50 pMXN redeemed and burned | [buffer `d97a7a51…fa22`](https://stellar.expert/explorer/testnet/tx/d97a7a515cc95fab930db8381b77c2e488946b497175d74c54fe6ba7a9fbfa22), [mint `b4d8dfc8…3109`](https://stellar.expert/explorer/testnet/tx/b4d8dfc8905b02dcfce5fc6b9b501ae5e0b2d5f9e5b82d1c802dc3b6748b3109), [redeem `37e99341…9c34`](https://stellar.expert/explorer/testnet/tx/37e993415df8ea3032f060ff8b04dc1ffd03941b7455a48e803505d7cc2f9c34) |
| A swap: 10 USDC for 16,251.37 test ARS | [`8bc44a97…fbca1`](https://stellar.expert/explorer/testnet/tx/8bc44a973438bb39b660972b8f07109adfb4aceb48ff96d0a032ec7d8e8fbca1) |
| A BRL round trip: 2 USDC for 11.26 test BRL, then back for 1.99 USDC | [buy `bcac803b…4a52`](https://stellar.expert/explorer/testnet/tx/bcac803b99d1afa5d5242645b13b265f0a2b24403e83adb520e474413f974a52), [sell `a47f62c3…1739`](https://stellar.expert/explorer/testnet/tx/a47f62c32452aca166e6852b84650481dd8ac9eb411eaff6ba243bcd37f61739) |
| Reais to pesos through the router (v1): 20 test BRL for 5,735.92 test ARS (via 3.53 USDC), then back for 19.76 BRL, from an account with no USDC trustline | [there `81a4edcc…8869`](https://stellar.expert/explorer/testnet/tx/81a4edccbdd80ae5c2c539c7ac43451497543e85bf62572176dfcf8da8d08869), [back `3fa31f23…b7b4`](https://stellar.expert/explorer/testnet/tx/3fa31f2333a2b7fb925c2060533467259e6685f62946ec4faa85d4088cf9b7b4) |
| Best execution: 10 USDC filled on the order book for 16,261.93 test ARS because it beat the pool's 16,250.38, which was the payment's `destMin` | [`49b3207b…bde1`](https://stellar.expert/explorer/testnet/tx/49b3207bded0fc6c73541d821847040a808326dcfbae7f94e0288f79780ebde1) |
| Paying a supplier in reais (v2): 2 USDC became 11.26 BRL in the supplier's account; then 5,000 test ARS became 17.23 BRL there through both pools. The payer never held reais | [from dollars `a9f61395…4e3e`](https://stellar.expert/explorer/testnet/tx/a9f613957c817379ea48e6a5c3252e140b7023e097c0380b261c3bf15bcf4e3e), [from pesos `5cd9fce1…f479`](https://stellar.expert/explorer/testnet/tx/5cd9fce18e42b90c5fcd10a0ff0badbde59a3ee6c6cbad97857b46181219f479) |
| A rate lock opened and settled | [open `dc75239d…71be9d`](https://stellar.expert/explorer/testnet/tx/dc75239d3ecd442d7d305464779b9f0a33a36512854ce62024aab1b0fa71be9d) |
| FX Feed contract: the Treasury coin's price, copied from RedStone's USDY/USD on mainnet | [`CDXKMQXYQTSJFFJUOBFDKRSTIQRGEMPVBGJML3BDBXAA4NOHIQMKQD2H`](https://stellar.expert/explorer/testnet/contract/CDXKMQXYQTSJFFJUOBFDKRSTIQRGEMPVBGJML3BDBXAA4NOHIQMKQD2H); its first record, $1.15864728 from RedStone's 00:37:50 UTC publication on 31 December: [`1b3ae101…d482`](https://stellar.expert/explorer/testnet/tx/1b3ae1018ba8fd18290a4fdbeeb59b773f0f4238b95bf2da6d71767b75e5d482) |
| Treasury coin tUSDY (test stand-in for USDY) and its FX Pool | coin contract [`CCSF3SK5…NZ22`](https://stellar.expert/explorer/testnet/contract/CCSF3SK5KLVG4KWTRNTIW3J3PXMFHWJUYCBSPPHF7SJVZHELDD7QNZ22), USDC/tUSDY pool [`CCHY2E6C…BNK3`](https://stellar.expert/explorer/testnet/contract/CCHY2E6C4EJZGRBXDEU6SBGBJTSVVIDXAB2VUYDATVWX7CNOVCCFBNK3) |
| Paying a supplier 10 BRL from a Treasury fund: 1.52 tUSDY sold at $1.1586, 1.76 USDC between the pools, 10.0000005 BRL delivered | [`730cb1a9…72e0`](https://stellar.expert/explorer/testnet/tx/730cb1a9486ffd55bfd55b9c076f0e3eeb2635220b9599df15e75026851b72e0) |
| The same payment asking 10.5 BRL from the same tUSDY, refused by the FX Router (`Error(Contract, #104)`, below the minimum) | [`8ef537c4…465f`](https://stellar.expert/explorer/testnet/tx/8ef537c4ccb82e7228e9102f5091b0e0230c8f095d45159543f8ced52932465f) |
| Pappus Account wasm v3 (sha-256) | `f682749122184649b81b5ed1b8699433cb922ff778216b03f85ed8ffef36f05a` ([upload](https://stellar.expert/explorer/testnet/tx/2936866ea6c819283ee55e65f33aad149c933f2452a9440c179ee39de08b2eeb)) |
| Pappus Account wasm v4: agents that convert (sha-256) | `361b2679d21e317259b99eeddf47f036db5f9bb85448bd1d8ce9e4469e737eea` ([upload](https://stellar.expert/explorer/testnet/tx/1844f9420862403f53238509260f8fec3b51c25b0512b67e0cf3e269c2eb4d85)) |
| An agent key converts 4 USDC to 6,498.42 test ARS through the FX Router, inside its 10 USDC a day | [`d6ebcd3f…bbe9`](https://stellar.expert/explorer/testnet/tx/d6ebcd3f7d038bb7e4c2c007111612174cd1781001d4896b34e76950fc30bbe9) |
| The same agent pays its one listed supplier exactly 10 test BRL from 1.78 USDC; then it is refused for another payee, a 5 USDC move (cap 4), the 11th dollar of the day and a coin it wasn't granted (`deployments/testnet-agent-swaps.json`) | [`bcf97446…3d17`](https://stellar.expert/explorer/testnet/tx/bcf974468d832e3d251a007f74f011d52bb78798a14ba42cf007522b95840d17) |
| Owner key rotated with the new key's proof (v3) | [`de1d2741…ff54`](https://stellar.expert/explorer/testnet/tx/de1d27416ffdb788e5d41f1e237da5eb60930fa5b15a70282ee14a392f43ff54) |
| A payment the network refused below the floor | [`5e56bfc0…82b0`](https://stellar.expert/explorer/testnet/tx/5e56bfc0b826a4f56f54c90f8eaa44b9c53b1484cb96bd2725a0da5e072382b0) (`op_under_dest_min`) |
| Account from the recorded run | [`CA6GWLEQ…5HFXI`](https://stellar.expert/explorer/testnet/contract/CA6GWLEQKBFUTEGI72F6XEUUCQQD2P76ODTVBABTQVFXH46EFGY5HFXI) |
| Owner authorization signed with ML-DSA-44 (adds the agent) | [`c956a0f8…c944`](https://stellar.expert/explorer/testnet/tx/c956a0f861a1d55b1cc3baa835c35c9deba5e83443d77f52c10cf878930dc944) |
| Owner revokes every agent at once | [`12f4eba6…e88d`](https://stellar.expert/explorer/testnet/tx/12f4eba6cb1a46f67e7598903cf980cf6cd52c5487d75f04cafe6a5d86c9e88d) |

| Simulator test-asset issuer (home domain pappus.dev) | [`GB3YACMM…UV72`](https://stellar.expert/explorer/testnet/account/GB3YACMMNOG3BSSJAMHBKRHVNBOJG3NF443RZPSIODWEIKUDOAZJUV72) |

Every transaction is listed in `deployments/testnet.json`, `deployments/testnet-demo.json`, `deployments/testnet-swaps.json`, `deployments/testnet-agent-swaps.json` and `deployments/testnet-treasury.json` (`npm run demo:swaps` and `npm run demo:treasury` make fresh runs).

## How it fits together

```
web/                 landing, dashboard, docs (plain HTML, CSS, ES modules; no build)
src/server.ts        HTTP API, idempotency, request ids, static files
src/quote.ts         quotes: routes from Horizon path finding, scored against the reference
src/tokens.ts        HMAC-signed stateless tokens: firm quote ids
src/mcp.ts           remote MCP server (Streamable HTTP): quotes, payments, payment links, cash-outs
sdk/                 JavaScript/TypeScript SDK, no dependencies; served at /sdk/v1/
web/widget/v1.js     <pappus-pay> web component (Shadow DOM, no dependencies)
web/openapi.json     OpenAPI 3.1 spec; test/openapi.test.ts keeps it in step with the routes
src/oracle.ts        Reflector reads; uses the guard contract when deployed, else the same rules off-chain
src/guard.ts         the guard's maths, mirrored from the contract and tested against its vectors
src/payments.ts      guarded path payments, submission with readable failure hints, payment read-back
src/corridors.ts     safe-size probes and anchor SEP-24 terms per local currency
src/links.ts         payment links: a price, a hosted checkout at /pay/{id}, payments sized so the floor covers the price
src/cashout.ts       cash-out through anchors: stellar.toml checks, SEP-10 challenges, SEP-24 withdrawals, the payment with the anchor's memo
src/account.ts       account creation, prepare/sign/submit calls, relayer allowlist
src/faucet.ts        test money: Circle test USDC from the relayer, Pappus's own test pesos and reais minted on the spot
src/cctp.ts          CCTP V2 calls and mint completion
src/simulation.ts    testnet simulator: test assets, scripted order books, guarded remittances
src/hedge.ts         rate locks: the contract's maths mirrored, quotes, open/settle/claim calls, the settlement keeper
src/reserve.ts       proof of reserve: backing, the issuer's lock read from the ledger, exposure netted against rate locks
src/swap.ts          swaps: the pool's fill mirrored, breaker and limit state, best execution against the order book, routes paid to any account
src/feed.ts          the Treasury coin's price: RedStone's mainnet USDY record, the keeper that copies it to the FX Feed, /v1/treasury
web/app.html         /app (or PAPPUS_APP_HOST): the FX desk, swaps and rate locks, signed with the business's wallet
src/limits.ts        per-client rate limits and the relayer's one-at-a-time lock
src/db.ts            SQLite (node:sqlite) with migrations; PAPPUS_DATA_DIR or PAPPUS_DB_PATH
src/webauthn.ts      passkey registration and assertion checks (CBOR, COSE: Ed25519, ES256, RS256)
src/identity.ts      console sign-up, sign-in, sessions, recovery codes, passkey management
src/apikeys.ts       API keys: create, roll, revoke, authenticate
src/ledger.ts        request log, usage, payment tracking and settlement watchers
src/webhooks.ts      events, signed deliveries with retries, SSRF-safe sending, sealed secrets
src/status.ts        live checks behind /status
src/console.ts       the console's routes (/console/api/*)
sdk-python/          Python SDK, standard library only
contracts/fx-feed    Soroban: a SEP-40 adapter that republishes a slow feed on a 5-minute grid until max_age, with a bounded step per record
contracts/fx-guard   Soroban: market reference bounded by the official rate, hourly medians, jump/spread/age limits, min-out
contracts/fx-hedge   Soroban: cash-settled FX forwards against Reflector, margins capped both ways, a reserved pool
contracts/fx-pool    Soroban: swaps at Reflector's rate plus a spread, circuit breakers, 5-minute and daily net-flow limits
contracts/fx-reserve Soroban: issues a coin against USDC at Reflector's rate, a backing floor, pro-rata redemption, the pool's breakers and interface
contracts/fx-router  Soroban: a route of one or two pools in one call, paid to any account, a floor on the whole route, no owner or storage
contracts/pq-account Soroban custom account: ML-DSA-44 owner, Ed25519 agents with period and per-payment limits, payee lists, revoke_all
src/grants.ts        approval links: signed agent-key requests and their on-chain status
```

**Security model for accounts.** The server never signs a transaction a client built. For each call it rebuilds the transaction from an allowlist: a token `transfer` from the account itself; the account's own `add_agent`, `remove_agent`, `revoke_all`, `rotate_owner` and `set_swaps`; or the FX Router's `swap` of the account's own funds through the FX Pools. It attaches exactly one authorization, the account's. The only nested call it accepts is the router taking exactly the amount the swap sells. Owner secret keys never reach the server. The dashboard can seal the key in the browser with a passphrase (PBKDF2, then AES-GCM).

## What's real and what's simulated

| | |
|---|---|
| **Live on mainnet** | Guarded quotes and payments (the floor written as `destMin`), corridor depth and anchor discovery, read-only wallets. No mainnet pools, reserve, rate locks or CCTP relaying; those run on testnet. |
| **Real contracts on testnet** | FX Guard, FX Pools, FX Reserve, FX Router, FX Hedge, FX Feed and Pappus Accounts, called by the app, the API and the scripts; every transaction above can be opened on stellar.expert. |
| **Test assets** | USDC is Circle's testnet USDC. ARS, BRL and MXN in the pools are test coins issued by Pappus's simulator issuer (`GB3YACMM…UV72`), and pMXN is minted by the FX Reserve, so none of them is redeemable at a bank. The oracle rates are Reflector's real testnet FX feed. tUSDY is a test coin from the same issuer standing in for Ondo's USDY: it earns nothing and redeems for nothing, but its price is RedStone's real USDY/USD record, copied from mainnet. |
| **Simulated** | The simulator's markets, market maker and bank payouts; the test anchor behind testnet cash-outs (Stellar's own). The rate-lock pool's carry and spread are illustrative. |
| **Not built yet** | Account recovery, team workspaces, mainnet cash-outs through Anclap and Link, a second oracle, using the reserve's netting in rate-lock prices, payments from real USDY (the FX Feed reading RedStone on mainnet, a pool partner, eligibility checks). See the roadmap. |

## Limits of this release

- The contracts are not audited. Accounts and the on-chain guard run on testnet only.
- ARS is priced at its hourly Stellar exchange median, held to a band around the official rate. PEN and NGNC have one price source, the official rate, because no oracle prices those tokens yet.
- Routing covers the Stellar exchange (order books and AMM pools through Horizon path finding), not Soroban exchanges.
- Cash-out runs end to end on testnet against Stellar's test anchor. Mainnet anchors (Anclap, Link) are wired in, but no mainnet withdrawal has been completed through Pappus yet.
- Accounts keep the contract version they were made with, and an owner key has one account address. Version 4 (agents that convert) is for accounts made from 28 December 2026; an owner of an older account makes a new one with a new key and moves the funds.
- When Horizon fails, Pappus reads accounts straight from the ledger through Soroban RPC (sequence and the coins it trades), so wallets, swaps and the faucet keep working; the order book drops out of quotes until Horizon is back, and the pools still fill.
- Pappus Accounts from v3 renew their own storage for about 90 days each time they authorize something. The server also renews every account it created or carried calls for once it has under 30 days left. An account made elsewhere and left unused for 90 days must be restored before its next use. `npm run ttl` covers the deployment's own contracts.
- There is no account recovery yet. An owner key lives in one browser unless the user downloads a backup.
- A workspace has one member; inviting teammates isn't built yet.
- The simulator's coins, markets and bank payouts are simulated. Only its transactions, floor and reference rate are real.
- Swaps run on testnet only, against test coins (ARS, BRL, MXN); the pools are small (tens of USDC each) and their limits are set to match. The testnet order book that competes with the ARS pool is the simulator's market maker.
- A guarded payment the order book can't make at the floor goes through the FX Pools on testnet, at the floor or better. On mainnet it is still refused, since there are no pools there yet; payments with a memo or an integrator fee also stay on the order book, because a contract call can't carry them.
- A swap is one venue or the other. Splitting one order between the order book and the pools needs a Soroban venue, because a transaction makes one contract call and no classic operations beside it (see the roadmap).
- The FX Reserve runs on testnet only, with one coin (pMXN) and the relayer as its operator. It reports its exposure netted against rate locks but doesn't yet price locks by it. Its issuer key is derived from the relayer secret, but that key's weight is zero, so it can't sign.
- The Treasury coin is a test stand-in. Real USDY raises two problems the testnet version doesn't:
  - **Price cadence.** RedStone publishes USDY on a 0.5% move or every 12 hours, so the price a pool reads can trail USDY's by up to 0.5%. The FX Feed handles the cadence (a record lasts 13 hours, the breaker compares it with the one before), but not that lag.
  - **Redemption.** On Stellar, USDY redeems by hand through Ondo's support, paired with USDC, with a $5,000 minimum, for eligible investors outside the US. A mainnet Treasury pool therefore needs a partner that holds USDC and redeems USDY in bulk, not a redemption for each payment.
- Rate locks run on testnet only. The pool's carry and spread are illustrative, and Reflector's testnet FX feed has four currencies; mainnet adds PEN, COP, NGN, KES and more.

## Roadmap, and how each part gets built

The short version is on the landing page (`/#next-title`).

**Before mainnet (Q1 2027)**
- **External audit** of the guard, pool, reserve, router, hedge and account contracts. Each contract's maths is mirrored in TypeScript and tested against the contract's own vectors (`test/guard.test.ts`, `test/swap.test.ts`, `test/hedge.test.ts`), so the audit can check one spec against two implementations.
- **Pools stocked by licensed anchors.** The anchor that issues a currency (Anclap for ARS and PEN, Link for NGNC) is its pool's operator: it deposits both sides and keeps the spread. When a side runs low it mints or redeems through its own SEP-24 rails, which Pappus already drives for cash-outs. The pool contract already separates the operator's inventory moves from swaps, and its oracle and coins are fixed at deployment.
- **Mainnet cash-outs** with Anclap and Link: the SEP-10 and SEP-24 flow runs end to end against Stellar's test anchor today. SEP-6 follows for anchors without an interactive page.
- **Rate locks with real money**, through a licensed partner that holds the pool: a forward is a regulated derivative.

- **One FX book.** A second oracle for the reserve with a breaker when the two disagree, and rate locks priced by what they do to the reserve's net exposure: a lock that offsets it costs less. Then pBRL. Plan: [docs/coins-and-reserve.md](docs/coins-and-reserve.md).

**Next (Q2 2027)**
- **Paying from real USDY.** The FX Feed in Oracle mode reading RedStone's SEP-40 contract on mainnet, with no keeper. A Treasury pool stocked by a partner that holds USDC and redeems USDY in bulk. Checks that the business is eligible to hold USDY.
- **Pappus coins on mainnet** with a licensed issuing partner per country as issuer of record, small caps, and part of the reserve in tokenized Treasury funds.
- **Deliverable rate locks.** Today a lock pays the difference from the oracle's rate in USDC. A deliverable lock would, at maturity, swap the business's dollars through the router with `min_out` set at the locked rate, covering any gap from the margin. The hedge contract would authorize the router's pull of its funds with `authorize_as_current_contract`, as the router already does with the pools.
- **Agent limits in any coin.** Agents can sell only the coins the API names for limits today (USDC, EURC, XLM and the corridor coins). Limits in the pool-only test coins (BRL, MXN) need the API to map them to their contracts; the account contract already takes any token.
- **A rebalancing keeper.** It watches each pool's `reserves()`. Past a band, it sells the heavy side through a guarded path payment (never below the oracle's floor) or redeems it through the anchor. That is a second unattended contract call for the relayer, next to `settle`, so it lands with its own allowlist entry and tests.
- **Soroban exchanges as a third venue.** A Stellar transaction makes one contract call and no classic operations beside it, so the router can't split one order between the order book and the pools atomically. Soroban AMMs (Soroswap, Aquarius) are contracts, so the router can call one as a leg, under the same `min_out` and the same oracle floor.
- **More corridors** (Peru, Colombia, Nigeria, Kenya): one pool per currency, deployed with `npm run deploy:pool`, once Reflector publishes the rate on the network. The router takes its pools as arguments, so it joins any two pools without a change.

**Later**
- **Pappus coins on other chains.** Burn on Stellar, mint on Base and then Solana over a messaging rail live on Stellar, with a cap per chain and one supply ledger kept by the reserve. Then the guard and pools on Base with Chainlink, Pyth and RedStone FX feeds.
- **Open liquidity.** Anyone deposits both sides in the pool's current ratio for shares valued at the reserves at the oracle's rate, with the spread accruing to the shares. It waits until the anchor-operated pools have priced the inventory risk.
- **Earn in the currency you hold.** A business or person chooses to put dollars, pesos or reais to work and can withdraw at any time, earning in the same currency. The return comes from stocking Pappus pools (their spread, through open liquidity) or from over-collateralized lending on Stellar (Blend, through DeFindex vaults). Pappus coins themselves never pay their holders: the return comes from swaps and borrowers, not from the issuer, and it goes through a licensed partner where the rules require one.
- **Savings other apps offer under their own name.** An API for wallets, payroll and remittance apps: they launch a savings account with their own name, pick its currencies and venues, show a live rate, and keep a share of the return. A protected option puts a first-loss buffer, funded by those who take the riskier share, ahead of the savers, with the buffer's size published.
- **Account recovery** with a guardian key that can rotate a lost owner key after a delay, passkey-protected owner keys, and team workspaces with roles.
- **Post-quantum signers for regular Stellar accounts**, once the network accepts ML-DSA signatures outside contracts.

**Not planned for now:** a governance token. Contract parameters are bounded in code (spread, floor, limits, breakers), the admin moves by propose-and-accept and becomes a multisig with a timelock before mainnet, and operators and issuers are licensed partners.

## Licences

The fonts are Schibsted Grotesk and Spline Sans Mono, used under the SIL Open Font License. Their licence files are in `web/assets/fonts/`.
