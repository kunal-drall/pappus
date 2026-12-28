// Keeps the Pappus Accounts the relayer created, or carried calls for, from being
// archived. Accounts from v3 on renew themselves on every authorization; this
// covers idle ones and accounts made from earlier code.
//
// The only thing it submits is ExtendFootprintTTL on account instances and the
// account code they run: it calls no contract and moves no funds.

import { Contract, Keypair, Operation, SorobanDataBuilder, TransactionBuilder, xdr, type Transaction } from '@stellar/stellar-sdk';
import { all, run } from './db.ts';
import { network, type NetworkConfig } from './config.ts';
import { withLock } from './limits.ts';
import { rpcServer, signAndSubmit } from './soroban.ts';

const DAY_LEDGERS = 17_280; // ~5 s ledgers
/** Accounts with less than this left are renewed... */
export const RENEW_BELOW = 30 * DAY_LEDGERS;
/** ...to this. The same thresholds as the contract's own renewal. */
export const RENEW_TO = 90 * DAY_LEDGERS;
/** How often one account's TTL is read. */
const CHECK_EVERY_MS = 12 * 3600_000;
/** Accounts read per sweep, and renewed per transaction. */
const SWEEP = 100;
const PER_TX = 20;

/** Remember an account so the keeper looks after it. Never fails the caller. */
export function rememberAccount(netName: string, address: string, now = Date.now()): void {
  try {
    run(
      `INSERT INTO accounts (network, address, first_seen, last_used, checked_at) VALUES (?, ?, ?, ?, 0)
       ON CONFLICT(network, address) DO UPDATE SET last_used = excluded.last_used`,
      netName,
      address,
      now,
      now,
    );
  } catch (error) {
    console.error(JSON.stringify({ level: 'warn', msg: 'could not remember account', account: address, error: String((error as Error)?.message ?? error) }));
  }
}

interface Due {
  address: string;
  instance: xdr.LedgerKey;
  code: xdr.LedgerKey | null;
  daysLeft: number;
}

type ReadEntries = (keys: xdr.LedgerKey[]) => Promise<{ latestLedger: number; entries: Array<{ key: xdr.LedgerKey; val: xdr.LedgerEntryData; liveUntilLedgerSeq?: number }> }>;

/** Which of `addresses` have under RENEW_BELOW ledgers left. Missing (archived) instances are skipped. */
export async function dueForRenewal(
  net: NetworkConfig,
  addresses: string[],
  read: ReadEntries = (keys) => rpcServer(net).getLedgerEntries(...keys),
): Promise<{ due: Due[]; checked: string[] }> {
  if (!addresses.length) return { due: [], checked: [] };
  const keys = addresses.map((a) => new Contract(a).getFootprint());
  const found = await read(keys);
  const latest = found.latestLedger;
  const byKey = new Map(found.entries.map((e) => [e.key.toXDR('base64'), e]));
  const due: Due[] = [];
  addresses.forEach((address, i) => {
    const entry = byKey.get(keys[i].toXDR('base64'));
    if (!entry || entry.liveUntilLedgerSeq === undefined) return;
    const left = entry.liveUntilLedgerSeq - latest;
    if (left >= RENEW_BELOW) return;
    const val = entry.val.type === 'contractData' ? entry.val.contractData.val : null;
    const executable = val?.type === 'scvContractInstance' ? val.instance.executable : null;
    const code =
      executable?.type === 'contractExecutableWasm'
        ? xdr.LedgerKey.contractCode(new xdr.LedgerKeyContractCode({ hash: Buffer.from(executable.wasmHash.toXDR()) }))
        : null;
    due.push({ address, instance: keys[i], code, daysLeft: Math.round((left / DAY_LEDGERS) * 10) / 10 });
  });
  return { due, checked: addresses };
}

/** One ExtendFootprintTTL over these accounts' instances and the code they run. */
async function extend(net: NetworkConfig, payer: Keypair, batch: Due[]): Promise<string> {
  const keys = new Map<string, xdr.LedgerKey>();
  for (const d of batch) {
    keys.set(d.instance.toXDR('base64'), d.instance);
    if (d.code) keys.set(d.code.toXDR('base64'), d.code);
  }
  const server = rpcServer(net);
  const tx = new TransactionBuilder(await server.getAccount(payer.publicKey()), { fee: '1000000', networkPassphrase: net.passphrase })
    .addOperation(Operation.extendFootprintTtl({ extendTo: RENEW_TO }))
    .setSorobanData(new SorobanDataBuilder().setReadOnly([...keys.values()]).build())
    .setTimeout(60)
    .build();
  const result = await signAndSubmit(net, (await server.prepareTransaction(tx)) as Transaction, payer);
  return result.hash;
}

/**
 * Reads the TTL of the accounts least recently checked, and renews those with under
 * 30 days left to 90 days. Testnet only, where the relayer pays.
 */
export async function renewAccounts(now = Date.now()): Promise<{ checked: number; renewed: string[] }> {
  const secret = process.env.PAPPUS_RELAYER_SECRET?.trim();
  if (!secret) return { checked: 0, renewed: [] };
  const net = network('testnet');
  const rows = all<{ address: string }>(
    'SELECT address FROM accounts WHERE network = ? AND checked_at < ? ORDER BY checked_at LIMIT ?',
    net.name,
    now - CHECK_EVERY_MS,
    SWEEP,
  );
  if (!rows.length) return { checked: 0, renewed: [] };
  const { due, checked } = await dueForRenewal(net, rows.map((r) => r.address));
  const payer = Keypair.fromSecret(secret);
  const renewed: string[] = [];
  for (let i = 0; i < due.length; i += PER_TX) {
    const batch = due.slice(i, i + PER_TX);
    try {
      // Requests that sign with the relayer take the same lock, so sequence numbers don't clash.
      const hash = await withLock('relayer', () => extend(net, payer, batch));
      renewed.push(...batch.map((d) => d.address));
      console.log(JSON.stringify({ level: 'info', msg: 'renewed accounts', accounts: batch.map((d) => d.address), tx: hash }));
    } catch (error) {
      // Left unchecked, so the next sweep tries again.
      const failed = new Set(batch.map((d) => d.address));
      checked.splice(0, checked.length, ...checked.filter((a) => !failed.has(a)));
      console.error(JSON.stringify({ level: 'warn', msg: 'could not renew accounts', accounts: batch.length, error: String((error as Error)?.message ?? error) }));
    }
  }
  for (const address of checked) run('UPDATE accounts SET checked_at = ? WHERE network = ? AND address = ?', now, net.name, address);
  return { checked: checked.length, renewed };
}
