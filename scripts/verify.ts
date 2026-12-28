// Checks what the README claims against Stellar itself, with no key and no account.
//
//   npm run verify            testnet contracts, every recorded transaction, live state, and one mainnet quote
//   npm run verify -- --quick skips the transactions
//
// It reads deployments/*.json, then asks Stellar's public RPC and Horizon: is each contract
// deployed, running the wasm the record names; did each transaction succeed (and the one meant
// to fail, fail); does the reserve still hold more than its floor with its issuer locked; do the
// pools and router quote. Exits 1 if anything doesn't match.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { rpc } from '@stellar/stellar-sdk';
import { network } from '../src/config.ts';
import { getReserves } from '../src/reserve.ts';
import { quoteSwap, swapMarkets } from '../src/swap.ts';
import { hedgeMarkets } from '../src/hedge.ts';
import { getQuote } from '../src/quote.ts';
import { fromStroops } from '../src/amount.ts';

const net = network('testnet');
const server = new rpc.Server(net.rpcUrl);
const EXPLORER = 'https://stellar.expert/explorer/testnet';
const quick = process.argv.includes('--quick');

const read = (file: string): any => {
  try {
    return JSON.parse(readFileSync(new URL(`../deployments/${file}`, import.meta.url), 'utf8'));
  } catch {
    return null;
  }
};
const deployment = read('testnet.json');
const demo = read('testnet-demo.json');
const swaps = read('testnet-swaps.json');
const agents = read('testnet-agent-swaps.json');
if (!deployment) {
  console.error('deployments/testnet.json is missing: there is nothing to verify.');
  process.exit(1);
}

let failed = 0;
const ok = (what: string, detail = '') => console.log(`  ✓ ${what}${detail ? `  ${detail}` : ''}`);
const bad = (what: string, detail = '') => {
  failed++;
  console.log(`  ✗ ${what}${detail ? `  ${detail}` : ''}`);
};
const section = (title: string) => console.log(`\n${title}`);
const short = (s: string) => `${s.slice(0, 8)}…${s.slice(-4)}`;
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 140);

// --- contracts ----------------------------------------------------------------------------------------

section('Contracts on testnet, and the code each one runs');
const wasm = deployment.wasm ?? {};
const contracts: Array<[string, string | undefined, string | undefined]> = [
  ['FX Guard', deployment.guard?.contract, wasm.fx_guard],
  ['FX Hedge', deployment.hedge?.contract, wasm.fx_hedge],
  ...Object.entries<any>(deployment.pools ?? {}).map(([c, p]): [string, string | undefined, string | undefined] => [`FX Pool ${c}`, p.contract, wasm.fx_pool]),
  ['FX Router', deployment.router?.contract, wasm.fx_router],
  ...Object.entries<any>(deployment.reserves ?? {}).map(([c, r]): [string, string | undefined, string | undefined] => [`FX Reserve ${c}`, r.contract, wasm.fx_reserve]),
  ['Pappus Account (agent swaps run)', agents?.account, undefined],
  ['Pappus Account (demo run)', demo?.account?.address, undefined],
];
const accountWasm = new Set([wasm.pq_account, ...(deployment.pq_account_previous ?? []).map((p: any) => p.wasm)].filter(Boolean));
for (const [name, id, expected] of contracts) {
  if (!id) continue;
  try {
    const code = await server.getContractWasmByContractId(id);
    const hash = createHash('sha256').update(code).digest('hex');
    const link = `${EXPLORER}/contract/${id}`;
    if (expected && hash !== expected) bad(`${name} runs wasm ${short(hash)}, not the recorded ${short(expected)}`, link);
    else if (!expected && name.startsWith('Pappus Account') && !accountWasm.has(hash)) bad(`${name} runs wasm ${short(hash)}, which no record names`, link);
    else ok(`${name} ${short(id)} runs wasm ${short(hash)}`, link);
  } catch (e) {
    bad(`${name} ${id} not readable`, errorText(e));
  }
}

// --- transactions -------------------------------------------------------------------------------------

type Expected = { label: string; hash: string; shouldFail?: boolean };

function collect(o: unknown, path: string[], out: Expected[]) {
  if (typeof o === 'string') {
    const key = path[path.length - 1] ?? '';
    // Wasm hashes are code, not transactions.
    if (/^[0-9a-f]{64}$/.test(o) && key !== 'wasm' && !path.includes('wasm') && !/hash$/i.test(key)) {
      out.push({ label: path.join('.'), hash: o, shouldFail: path.includes('guardRefusal') });
    }
  } else if (Array.isArray(o)) o.forEach((v, i) => collect(v, [...path, String(i)], out));
  else if (o && typeof o === 'object') for (const [k, v] of Object.entries(o)) collect(v, [...path, k], out);
}

async function outcome(hash: string): Promise<'success' | 'failed' | 'missing'> {
  try {
    const res = await fetch(`${net.horizonUrl}/transactions/${hash}`, { signal: AbortSignal.timeout(15_000) });
    if (res.ok) return ((await res.json()) as { successful?: boolean }).successful ? 'success' : 'failed';
    if (res.status === 404) return 'missing';
  } catch {
    // Horizon is having a moment: ask the RPC, which keeps about a week of history.
  }
  const tx = await server.getTransaction(hash);
  if (tx.status === rpc.Api.GetTransactionStatus.SUCCESS) return 'success';
  if (tx.status === rpc.Api.GetTransactionStatus.FAILED) return 'failed';
  return 'missing';
}

if (!quick) {
  const txs: Expected[] = [];
  for (const [file, record] of [['testnet.json', deployment], ['testnet-demo.json', demo], ['testnet-swaps.json', swaps], ['testnet-agent-swaps.json', agents]] as const) {
    if (!record) continue;
    const found: Expected[] = [];
    collect(record, [], found);
    txs.push(...found.map((t) => ({ ...t, label: `${file.replace('.json', '')} ${t.label}` })));
  }
  section(`Every recorded transaction (${txs.length}), as Stellar reports it`);
  const results: Array<[Expected, string]> = [];
  for (let i = 0; i < txs.length; i += 8) {
    const batch = txs.slice(i, i + 8);
    results.push(...(await Promise.all(batch.map(async (t): Promise<[Expected, string]> => [t, await outcome(t.hash).catch(() => 'missing')]))));
  }
  let good = 0;
  for (const [t, got] of results) {
    const want = t.shouldFail ? 'failed' : 'success';
    if (got === want) good++;
    else bad(`${t.label} ${short(t.hash)}: ${got}, expected ${want}`, `${EXPLORER}/tx/${t.hash}`);
  }
  ok(`${good} of ${results.length} found with the outcome the record claims`);
  const refusal = results.find(([t]) => t.shouldFail);
  if (refusal && refusal[1] === 'failed') ok(`the payment under the guard's floor was refused by the network`, `${EXPLORER}/tx/${refusal[0].hash}`);
}

// --- live state ----------------------------------------------------------------------------------------

section('Live state, read now');
try {
  const { reserves } = await getReserves({ network: 'testnet' });
  for (const r of reserves as any[]) {
    const b = r.backing;
    if (b.ratioPercent === null || Number(b.ratioPercent) >= Number(b.floorPercent)) {
      ok(`${r.code} reserve holds ${b.usd} USDC for ${b.supply} ${r.code} outstanding: ${b.ratioPercent ?? 'n/a'}% (floor ${b.floorPercent}%)`);
    } else bad(`${r.code} reserve is under its floor: ${b.ratioPercent}% < ${b.floorPercent}%`);
    if (r.issuer?.locked) ok(`${r.code} issuer ${short(r.issuer.account)} is locked: master weight 0, no other signer`, `${EXPLORER}/account/${r.issuer.account}`);
    else bad(`${r.code} issuer is not locked`, JSON.stringify(r.issuer));
  }
} catch (e) {
  bad('reserves not readable', errorText(e));
}

try {
  const m: any = await swapMarkets({ network: 'testnet' });
  for (const p of m.pools ?? []) {
    const line = `${p.currency ?? p.code} ${p.kind ?? 'pool'}: ${p.status}, ${p.rate ? `oracle ${p.rate}` : 'no rate'}`;
    if (p.status === 'open') ok(line);
    else console.log(`  · ${line} (${p.statusText ?? 'not trading now'})`);
  }
} catch (e) {
  bad('pools not readable', errorText(e));
}

for (const [sell, buy, amount] of [['USDC', 'ARS', '10'], ['BRL', 'ARS', '20'], ['USDC', 'pMXN', '5']]) {
  try {
    const q: any = await quoteSwap({ network: 'testnet', sell, buy, amount, venue: 'fx_pool' });
    ok(`quote ${amount} ${sell} -> ${q.buy.amount} ${buy} through ${q.route?.length ?? 1} leg(s), at the oracle's rate less the spread`);
  } catch (e) {
    bad(`quote ${sell} -> ${buy}`, errorText(e));
  }
}

try {
  const h: any = await hedgeMarkets({ network: 'testnet' });
  const open = (h.markets ?? []).filter((x: any) => x.active).map((x: any) => x.currency);
  ok(`rate locks quoted for ${open.join(', ') || 'no currency'}; the pool has ${h.pool?.available ?? '?'} USDC free`);
} catch (e) {
  bad('rate-lock markets not readable', errorText(e));
}

// --- mainnet ---------------------------------------------------------------------------------------------

section('Mainnet: the guard on a real market');
try {
  const q = await getQuote({ network: 'mainnet', from: 'USDC', to: 'EURC', amount: '1000' } as any);
  const best = q.best ? `best route pays ${fromStroops(q.best.amountOut)} EURC` : 'no route at the floor';
  if (q.verdict === 'ok') ok(`1000 USDC -> EURC: floor ${q.minOut === null ? 'n/a' : fromStroops(q.minOut)} EURC, ${best}`);
  else console.log(`  · 1000 USDC -> EURC refused right now (${q.verdict}: ${q.reason}); refusing is the guard doing its job`);
} catch (e) {
  bad('mainnet quote', errorText(e));
}

console.log(failed ? `\n${failed} check(s) failed.` : '\nEverything above matches the record.');
process.exit(failed ? 1 : 0);
