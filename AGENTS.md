# Working in this repo

## Commands

- `npm test`: node:test over `test/**/*.test.ts`. The tests need no network.
- `npm run typecheck`: tsc with `--noEmit`. TypeScript runs directly on Node 22.18+, so use only erasable syntax: no enums, no namespaces, no parameter properties. Use `.ts` extensions in imports.
- `npm start`: API and site on `PORT` (default 8787).
- `cd contracts && cargo test`: contract tests. `stellar contract build` makes the wasm (stellar-cli 30+).
- `npm run deploy` and `npm run demo`: these write to testnet and to `deployments/`.
- `npm run ttl`: shows how long the testnet deployment's ledger entries have left; `-- --extend` renews those under 60 days.

## Conventions

- Money is a decimal string at the API edge and a `bigint` of stroops (7 decimals) inside. Never use JS numbers for amounts.
- Errors are `PappusError(code, message, status)`. Codes are stable API surface; add a code instead of reusing one with a different meaning, and list new ones in `web/docs.html#ref-errors`.
- `src/guard.ts` mirrors `contracts/fx-guard`. Change both together and keep `test/guard.test.ts` in step with the Rust vectors.
- Stellar SDK 17 uses the immutable XDR API: properties with a `type` discriminator, not method calls. `tx.hash()` returns a `Uint8Array`.
- The web pages are plain HTML, CSS and ES modules with no build step. Browser crypto comes from `/vendor/@noble/*`, which the server maps to `node_modules`.

## Safety

- `.env` holds the testnet relayer secret. Never print it, log it or commit it.
- The relayer must only ever submit calls that pass `checkAllowed` in `src/account.ts`. Don't widen that allowlist without a test.
- The relayer is also the rate-lock pool's operator and the Treasury coin's FX Feed operator. It makes two unattended contract calls:
  - the keeper's `settle(id)` on the configured hedge contract (`settleMatured` in `src/hedge.ts`), which pays only each hedge's owner;
  - `push(price, timestamp)` on the configured FX Feed (`mirrorTreasuryPrice` in `src/feed.ts`), every 10 minutes when RedStone's USDY/USD record on Stellar mainnet is newer than the feed's. It copies RedStone's own price and timestamp; the contract takes only a newer record, within `max_step_bps` of the last, and moves no funds.
- Its one other unattended transaction is `ExtendFootprintTTL` on the Pappus Accounts it created or carried calls for, and the code they run (`renewAccounts` in `src/renew.ts`). That calls no contract and moves no funds.
- Owner secret keys must never be sent to the server.

## Environment notes

- On exFAT drives npm can't create symlinks, so `.npmrc` sets `bin-links=false`. Run tools with `node node_modules/<pkg>/bin/...`.
- On some macOS setups native Rust test builds need `SDKROOT` pointed at the Command Line Tools SDK. Set it in your shell, not in the repo.
