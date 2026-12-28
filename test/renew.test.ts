import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Contract, StrKey, xdr } from '@stellar/stellar-sdk';
import { all, openDatabase, useDatabase } from '../src/db.ts';
import { network } from '../src/config.ts';
import { dueForRenewal, rememberAccount, RENEW_BELOW } from '../src/renew.ts';

const net = network('testnet');
const account = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const WASM = Buffer.alloc(32, 9);

/** A contract instance entry running WASM, as getLedgerEntries returns it. */
function instanceEntry(address: string, liveUntilLedgerSeq: number) {
  const instance = new xdr.ScContractInstance({ executable: xdr.ContractExecutable.contractExecutableWasm(WASM), storage: null });
  const val = xdr.LedgerEntryData.contractData(
    new xdr.ContractDataEntry({
      ext: xdr.ExtensionPoint.v0(),
      contract: xdr.ScAddress.scAddressTypeContract(StrKey.decodeContract(address) as unknown as xdr.ContractId),
      key: xdr.ScVal.scvLedgerKeyContractInstance(),
      durability: xdr.ContractDataDurability.persistent,
      val: xdr.ScVal.scvContractInstance(instance),
    }),
  );
  return { key: new Contract(address).getFootprint(), val, liveUntilLedgerSeq };
}

test('accounts are remembered once, with when they were last used', () => {
  useDatabase(openDatabase(':memory:'));
  rememberAccount('testnet', account(1), 1_000);
  rememberAccount('testnet', account(1), 2_000);
  rememberAccount('testnet', account(2), 3_000);
  const rows = all<{ address: string; first_seen: number; last_used: number; checked_at: number }>('SELECT * FROM accounts ORDER BY first_seen');
  assert.deepEqual(
    rows.map((r) => [r.address, r.first_seen, r.last_used, r.checked_at]),
    [
      [account(1), 1_000, 2_000, 0],
      [account(2), 3_000, 3_000, 0],
    ],
  );
});

test('only accounts with under 30 days left are renewed, with the code they run', async () => {
  const latest = 1_000_000;
  const read = async () => ({
    latestLedger: latest,
    entries: [instanceEntry(account(1), latest + RENEW_BELOW - 1), instanceEntry(account(2), latest + RENEW_BELOW + 17_280)],
  });
  const { due, checked } = await dueForRenewal(net, [account(1), account(2), account(3)], read);
  assert.deepEqual(checked, [account(1), account(2), account(3)]);
  assert.deepEqual(due.map((d) => d.address), [account(1)], 'account 3 is archived or gone, so it is skipped');
  assert.equal(due[0].daysLeft, 30);
  const code = due[0].code;
  assert.ok(code?.type === 'contractCode');
  assert.equal(Buffer.from(code.contractCode.hash.toXDR()).toString('hex'), WASM.toString('hex'));
});

test('the accounts table is seeded from the account events already recorded', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappus-renew-'));
  try {
    const file = join(dir, 'pappus.db');
    const before = openDatabase(file);
    // Back to the schema before the accounts table, with events from that time.
    before.exec('DROP TABLE accounts; PRAGMA user_version = 4;');
    const insert = before.prepare('INSERT INTO events (id, workspace_id, mode, type, data, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    insert.run('evt_1', 'ws', 'test', 'account.created', JSON.stringify({ network: 'testnet', address: account(4), created: true }), 10);
    insert.run('evt_2', 'ws', 'test', 'agent.added', JSON.stringify({ network: 'testnet', account: account(4), hash: 'h' }), 20);
    insert.run('evt_3', 'ws', 'test', 'transfer.succeeded', JSON.stringify({ network: 'testnet', account: account(5), hash: 'h' }), 30);
    insert.run('evt_4', 'ws', 'test', 'payment.succeeded', JSON.stringify({ network: 'testnet', account: account(6) }), 40);
    before.close();

    const after = openDatabase(file);
    const rows = after.prepare('SELECT network, address, first_seen FROM accounts ORDER BY address').all() as Array<{ network: string; address: string; first_seen: number }>;
    assert.deepEqual(
      rows.map((r) => [r.network, r.address, r.first_seen]),
      [
        ['testnet', account(4), 10],
        ['testnet', account(5), 30],
      ].sort((a, b) => String(a[1]).localeCompare(String(b[1]))),
    );
    after.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
