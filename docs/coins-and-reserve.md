# Pappus coins, the reserve, and more chains

**Status, 2026-12-28.** Phase 1 runs on Stellar testnet. An FX Reserve issues **pMXN**, a Mexican peso backed by USDC. The coin's issuer is locked, the FX Router routes through the reserve like a pool, and `GET /v1/reserves` reads the proof of reserve from the chain. Everything past phase 1 below is a plan, and is marked as one.

| Phase 1 on testnet | |
|---|---|
| FX Reserve (pMXN) | [`CARQ7UCN…67AY`](https://stellar.expert/explorer/testnet/contract/CARQ7UCNIDVVAV74RIL47W5PX6KSC2WXYQNLNTQ7YPXRKENNFCST67AY) |
| pMXN issuer, locked (master weight 0, no other signer) | [`GBRA6RCZ…JEUL`](https://stellar.expert/explorer/testnet/account/GBRA6RCZJ5ULZOEFCHNJATV2RBURENOLEGLXLLPFCMRHXLETNR6KJEUL) |
| The issuer hands the coin to the reserve, then locks itself | [`set_admin` 419f2f59…3048](https://stellar.expert/explorer/testnet/tx/419f2f59e136da5bb44d6b6949fe8a77a22f658d15da37930f3bb13fa09b3048), [lock 10bb49a4…6ccd](https://stellar.expert/explorer/testnet/tx/10bb49a4a436f988f6f85e3c6b15131cf3153d055a42e7da1e8cd5a6978d6ccd) |
| The operator's 100 USDC buffer, then a mint and a redemption | [buffer d97a7a51…fa22](https://stellar.expert/explorer/testnet/tx/d97a7a515cc95fab930db8381b77c2e488946b497175d74c54fe6ba7a9fbfa22), [mint b4d8dfc8…3109](https://stellar.expert/explorer/testnet/tx/b4d8dfc8905b02dcfce5fc6b9b501ae5e0b2d5f9e5b82d1c802dc3b6748b3109), [redeem 37e99341…9c34](https://stellar.expert/explorer/testnet/tx/37e993415df8ea3032f060ff8b04dc1ffd03941b7455a48e803505d7cc2f9c34) |
| Contract and tests | `contracts/fx-reserve` (13 tests), plus a router test that pays a supplier newly minted pesos and burns them on the way back |
| Live proof | [`/v1/reserves?network=testnet`](https://pappus.dev/v1/reserves?network=testnet) |

## Why Pappus issues coins

Pappus prices currency conversion against an oracle and refuses anything worse. That works only where there is something to convert into. Non-dollar stablecoins are under 1% of stablecoin supply, and on Stellar the local-currency coins total a few hundred thousand dollars. A pool can only sell the inventory someone deposited, so thin coins make thin pools.

The anchors that issue pesos against bank deposits (Anclap, Link) remain the way to and from a bank account. What they can't do is make the on-chain side deep. A reserve can: it mints the local side on demand against dollars, so a pool or a route never runs out of pesos while the backing holds. It sells at the same oracle rate the pools use, so an anchor's coin and a Pappus coin swap at one price.

## What a Pappus coin is

- **One unit of the currency at the oracle's rate.** 1 pMXN is redeemable at any time for its value in USDC at Reflector's MXN rate, less the spread. It is a claim on dollars, priced in pesos. It is not a claim on pesos in a Mexican bank; that stays the anchors' job.
- **One minter, and it is a contract.** The issuer makes the FX Reserve the coin's Stellar Asset Contract admin, then sets its own key's weight to zero. After that, no key, Pappus's included, can create the coin. The reserve mints only for dollars paid in, at the oracle's rate. Anyone can check both on the ledger, and `/v1/reserves` does it on every read.
- **Named for what it is.** The code keeps the ISO currency, prefixed with `p` (pMXN, pBRL). The app shows it beside the anchor's coin, never in place of it.

## How the reserve works (built, `contracts/fx-reserve`)

- **Mint.** USDC in, pMXN out at `amount × rate`, less the spread. The mint must leave the dollars held at or above `min_ratio_bps` of the coin outstanding (120% on testnet), valued at the oracle's rate. So the reserve needs an equity buffer before it issues anything, and minting stops when the buffer is spent.
- **Redeem.** pMXN in and burned, USDC out at `amount / rate`, less the spread. Redemptions never wait on the floor. While the backing covers the coin they pay in full. Below that, each one pays the backing's share, so the ratio holds for whoever comes next and nobody gains by leaving first.
- **The operator's money is only the excess.** `withdraw` takes USDC only down to the floor, and only with a fresh, steady oracle rate. The operator can't mint, move holders' coins or change the oracle or coin, which are fixed at deployment.
- **The pool's safety, unchanged.**
  - Swaps stop when the oracle's rate is stale or jumps between records.
  - Net dollars are capped per 5 minutes and per UTC day.
  - At weekends, when FX markets are shut, the spread widens instead of the reserve closing.
- **The pool's interface.** `pair`, `quote`, `swap`, `reserves` and `config` match the FX Pool, with errors 1 to 13 meaning the same. So the FX Router, the API's quotes, the app's Convert and Pay, and agent keys (through the account's route) all use a reserve without a change. `reserves().local` reports what it could still mint.

## One FX book: the reserve and the rate locks

This is the part Mento's design doesn't have, because Mento doesn't offer forwards.

- The reserve owes pesos and holds dollars, so it **loses when the peso strengthens**.
- A Mexican importer that will pay a US supplier next month locks a dollar rate (`buy_usd`). If the peso strengthens, the importer's margin goes to the rate-lock pool, so that side **gains when the peso strengthens**.
- An exporter that will be paid in dollars locks the other way (`sell_usd`), and that side loses with the reserve.

So the two books offset. `GET /v1/reserves` already reports, per currency, the reserve's short, the open locks on each side, the net, and how much of the short the locks cover. Each lock counts at its full amount until its cap binds.

The plan:
- **Phase 2.** Price rate locks by what they do to the net. A `buy_usd` lock that reduces the short gets a tighter spread; one that adds to it pays more or waits. Cap the net per currency.
- **Phase 3.** Hold the reserve and the lock pool's collateral as one book, and hedge only the residual net with a licensed counterparty.

A reserve that sells forwards to the businesses whose risk mirrors its own needs less overcollateralization for the same safety. The ratio is what the coins cost to run.

## Where the dollars sit (plan)

- **Testnet:** USDC only.
- **Mainnet:** USDC for redemptions. Above a liquid floor, part goes into tokenized US Treasury money-market funds already issued on Stellar. Their yield funds the overcollateralization and is the reserve's revenue.
- **Disclosure:** the composition is published by contract address, read on-chain the way `/v1/reserves` reads the backing today, with a monthly attestation for anything held off-chain.

## Risks, and what bounds each

| Risk | Bound |
|---|---|
| The currency strengthens sharply | The 120% floor stops new issuance first; the lock book offsets (phase 2); redemptions go pro rata below 100% rather than first-come |
| A wrong or pushed oracle price | Reflector's FX feed is a fiat rate, not a thin on-chain market; stale and jump breakers stop swaps; per-window and per-day dollar limits bound what one bad price can cost; phase 2 adds a second oracle (Stellar now has RedStone, Pyth and Chainlink beside Reflector) and halts when they disagree |
| A bank run | Redemptions are always open and pay the same share to everyone; limits slow a run without trapping anyone for long |
| Operator error or theft | The operator can only withdraw above the floor; it can't mint; the coin, oracle and dollar token are fixed at deployment |
| Contract bugs | Unaudited today. An external audit comes before mainnet, against the TypeScript mirror and tests as a second spec |

## Regulation, and who issues on mainnet

A coin redeemable for a local currency's value is regulated as e-money or a stablecoin in most of the countries Pappus serves. Pappus will not issue on mainnet on its own.

- In each country, a licensed partner (an anchor, an e-money institution or a bank) is the issuer of record. It holds the coin's compliance role, which the contract will expose for freezes and clawbacks a regulator requires, but never minting.
- Pappus provides the reserve contract, the pricing, the guard and the routes.

This mirrors the pool plan: licensed anchors operate pools, and Pappus writes the rules they run under.

## No token

There's no governance token, and none is planned for now. The contract's parameters are bounded in code (spread at most 5%, floor between 100% and 500%, breaker and limit ranges). The admin role moves only by propose-and-accept. Before mainnet, it becomes a multisig with a timelock on `set_config`.

## More chains (plan)

Stellar stays the home chain. The anchors that pay out to banks are here, along with Reflector's FX feeds, fees under a cent, and SDF's focus on payments. There is one reserve and one supply ledger, so liquidity isn't split across chains.

1. **Dollars in (live).** USDC arrives from any CCTP chain into a wallet or a Pappus Account (`src/cctp.ts`).
2. **Pappus coins out.** Coins leave Stellar by burn-and-mint over a messaging rail that is live on Stellar (SDF lists Axelar, CCTP and LayerZero as live in 2026).
   - The reserve on Stellar keeps the global supply.
   - A remote chain's token mints only on a message proving a burn on Stellar, with a per-chain cap, so a bridge failure costs at most that cap.
   - Mento chose Wormhole for the same job; Pappus picks among the rails Stellar runs.
3. **The guard and pools elsewhere.** The FX Guard, pools and router are ported to Base first, then Solana, priced by the FX feeds Chainlink, Pyth and RedStone publish there, with the same floor logic and the same API.

## Milestones

| | What | Status |
|---|---|---|
| 1 | FX Reserve for one coin on testnet: locked issuer, floor, pro-rata redemption, router and API, proof of reserve, exposure view | **Live on testnet** |
| 2 | Second oracle with a disagreement breaker; locks priced by their effect on the net; pBRL; an exposure dashboard in the app | Q1 2027 |
| 3 | Audit; multisig and timelock; mainnet with a licensed issuing partner in Mexico or Brazil, small caps; reserve partly in tokenized Treasury funds | Q2 2027 |
| 4 | Burn-and-mint to Base, then Solana; the guard and pools on Base | H2 2027 |

## How it compares with Mento

From [Mento's documentation](https://docs.mento.org) as of December 2026:

| | Mento | Pappus |
|---|---|---|
| Coins | USDm and EURm backed by a reserve of dollar and euro stablecoins; GBPm and others minted through CDPs that borrow against USDm | pMXN backed by USDC through a contract with a locked issuer; anchors' fiat-backed coins alongside |
| Pricing | Pools at a Chainlink rate less a fee; trading limits over 5 minutes and a day; circuit breakers; FX pools closed at weekends | Pools and reserve at Reflector's rate less a spread; the same kinds of limits and breakers; open at weekends with a wider spread; the guard's floor enforced by the network |
| Products | Spot swaps | Spot, pay a supplier in their currency, exact-amount invoices, rate locks, agent keys with limits, payments API, SDKs and MCP |
| Risk | A reserve, and borrowers' collateral for the CDP coins | A reserve with a floor, netted against the rate-lock book |
| Chains | Celo, Monad and Polygon; Wormhole for cross-chain | Stellar; USDC in from any CCTP chain; burn-and-mint planned |
| Token | MENTO / veMENTO governs fees, limits, breakers, oracles and reserve policy | None; parameters bounded in code |
