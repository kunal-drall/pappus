// A small set of live mainnet quotes across sizes and corridors, refreshed at
// most once a minute. The landing page draws them against the guard floor.

import { readFileSync } from 'node:fs';
import { fromStroops } from './amount.ts';
import { getQuote } from './quote.ts';
import { DEFAULT_TOLERANCE_BPS } from './config.ts';

const PROBES: Array<[string, string, string]> = [
  ['USDC', 'EURC', '100'],
  ['USDC', 'EURC', '10000'],
  ['EURC', 'USDC', '2500'],
  ['USDC', 'ARS', '100'],
  ['USDC', 'ARS', '1000'],
  ['USDC', 'NGNC', '5'],
  ['USDC', 'NGNC', '50'],
  ['USDC', 'PEN', '50'],
];

let cache: { at: number; value: unknown } | null = null;
let inflight: Promise<unknown> | null = null;

async function measure() {
  const probes = await Promise.all(
    PROBES.map(async ([from, to, amount]) => {
      try {
        const q = await getQuote({ network: 'mainnet', from, to, amount });
        const top = q.routes[0] ?? null;
        return {
          from,
          to,
          amount,
          offered: top ? fromStroops(top.amountOut) : null,
          floor: q.minOut === null ? null : fromStroops(q.minOut),
          deviationBps: top?.deviationBps ?? null,
          toleranceBps: q.toleranceBps,
          verdict: q.verdict,
          sources: q.reference.reference?.feedsUsed ?? 0,
        };
      } catch (error) {
        return { from, to, amount, offered: null, floor: null, deviationBps: null, toleranceBps: null, verdict: 'error', error: (error as Error).message };
      }
    }),
  );
  // Each probe uses its pair's default tolerance; the top-level value is the default for pairs without their own.
  return { network: 'mainnet', toleranceBps: DEFAULT_TOLERANCE_BPS, probes, measuredAt: new Date().toISOString() };
}

export async function getPulse() {
  if (cache && Date.now() - cache.at < 60_000) return cache.value;
  inflight ??= measure().finally(() => (inflight = null));
  const value = await inflight;
  cache = { at: Date.now(), value };
  return value;
}

const readJson = (name: string) => {
  try {
    return JSON.parse(readFileSync(new URL(`../deployments/${name}`, import.meta.url), 'utf8')) as unknown;
  } catch {
    return null;
  }
};

/** What's deployed and what the demo did on-chain, for anyone to verify. */
export function getProof() {
  return {
    deployment: readJson('testnet.json'),
    demo: readJson('testnet-demo.json'),
    swaps: readJson('testnet-swaps.json'),
    agentSwaps: readJson('testnet-agent-swaps.json'),
    treasury: readJson('testnet-treasury.json'),
    explorer: 'https://stellar.expert/explorer/testnet',
  };
}
