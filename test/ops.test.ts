// Operations: data-key rotation for sealed secrets, and daily database snapshots.

import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { closeDatabase, get, latestSnapshot, openDatabase, run, snapshotDatabase, useDatabase } from '../src/db.ts';
import { resealAll, seal, unseal, unsealDetailed } from '../src/webhooks.ts';

const dirs: string[] = [];
after(() => {
  closeDatabase();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  delete process.env.PAPPUS_DATA_KEY;
  delete process.env.PAPPUS_DATA_KEY_PREVIOUS;
});

function withEnv(vars: Record<string, string | undefined>, task: () => void) {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  for (const [k, v] of Object.entries(vars)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  try {
    task();
  } finally {
    for (const [k, v] of Object.entries(saved)) v === undefined ? delete process.env[k] : (process.env[k] = v);
  }
}

test('a secret sealed before PAPPUS_DATA_KEY was set still opens after it is set', () => {
  const key = randomBytes(32).toString('hex');
  let sealed = '';
  withEnv({ PAPPUS_DATA_KEY: undefined }, () => {
    sealed = seal('whsec_old');
  });
  withEnv({ PAPPUS_DATA_KEY: key }, () => {
    assert.deepEqual(unsealDetailed(sealed), { plain: 'whsec_old', current: false });
    const fresh = seal('whsec_new');
    assert.deepEqual(unsealDetailed(fresh), { plain: 'whsec_new', current: true });
  });
});

test('PAPPUS_DATA_KEY_PREVIOUS opens secrets from before a rotation; an unknown key opens nothing', () => {
  const oldKey = randomBytes(32).toString('hex');
  const newKey = randomBytes(32).toString('hex');
  let sealed = '';
  withEnv({ PAPPUS_DATA_KEY: oldKey }, () => {
    sealed = seal('whsec_rotating');
  });
  withEnv({ PAPPUS_DATA_KEY: newKey, PAPPUS_DATA_KEY_PREVIOUS: oldKey }, () => {
    assert.equal(unseal(sealed), 'whsec_rotating');
  });
  withEnv({ PAPPUS_DATA_KEY: newKey, PAPPUS_DATA_KEY_PREVIOUS: undefined }, () => {
    assert.throws(() => unseal(sealed), /no data key opens/);
  });
  assert.throws(() => unseal('v9.x.y'), /unknown sealed format/);
});

test('resealAll moves webhook secrets onto the current key and reports unreadable ones', () => {
  useDatabase(openDatabase(':memory:'));
  run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_1', 'Acme', 0)");
  const insert = (id: string, secret: string, previous: string | null) =>
    run(
      "INSERT INTO webhook_endpoints (id, workspace_id, mode, url, events, secret, previous_secret, created_at) VALUES (?, 'ws_1', 'test', 'https://example.com/h', '[\"*\"]', ?, ?, 0)",
      id,
      secret,
      previous,
    );
  const key = randomBytes(32).toString('hex');
  withEnv({ PAPPUS_DATA_KEY: undefined }, () => {
    insert('we_a', seal('whsec_a'), seal('whsec_a_prev'));
  });
  withEnv({ PAPPUS_DATA_KEY: key }, () => {
    insert('we_b', seal('whsec_b'), null);
    insert('we_c', 'v1.AAAAAAAAAAAAAAAA.AAAAAAAAAAAAAAAAAAAAAAAAAAAA', null);
    assert.deepEqual(resealAll(), { resealed: 2, unreadable: 1 });
    const a = get<{ secret: string; previous_secret: string }>("SELECT secret, previous_secret FROM webhook_endpoints WHERE id = 'we_a'")!;
    assert.deepEqual(unsealDetailed(a.secret), { plain: 'whsec_a', current: true });
    assert.deepEqual(unsealDetailed(a.previous_secret), { plain: 'whsec_a_prev', current: true });
    // A second pass has nothing left to move.
    assert.deepEqual(resealAll(), { resealed: 0, unreadable: 1 });
  });
  // With the relayer-derived key alone, the moved secrets no longer open: the old key can be retired.
  withEnv({ PAPPUS_DATA_KEY: undefined }, () => {
    const a = get<{ secret: string }>("SELECT secret FROM webhook_endpoints WHERE id = 'we_a'")!;
    assert.throws(() => unseal(a.secret));
  });
});

test('snapshotDatabase keeps one consistent copy a day and the newest seven', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pappus-snap-'));
  dirs.push(dir);
  const path = join(dir, 'pappus.db');
  useDatabase(openDatabase(path), path);
  run("INSERT INTO workspaces (id, name, created_at) VALUES ('ws_snap', 'Snapshot Co', 0)");

  const day = 24 * 3600 * 1000;
  const start = Date.UTC(2026, 11, 1, 3);
  const first = snapshotDatabase(start);
  assert.equal(first, join(dir, 'backups', 'pappus-2026-12-01.db'));
  assert.equal(snapshotDatabase(start + 3600_000), null, 'one copy a day');

  const copy = new DatabaseSync(first!);
  assert.equal((copy.prepare("SELECT name FROM workspaces WHERE id = 'ws_snap'").get() as { name: string }).name, 'Snapshot Co');
  copy.close();

  for (let i = 1; i <= 9; i++) snapshotDatabase(start + i * day);
  const files = readdirSync(join(dir, 'backups')).sort();
  assert.equal(files.length, 7);
  assert.equal(files[0], 'pappus-2026-12-04.db');
  assert.equal(files.at(-1), 'pappus-2026-12-10.db');
  assert.ok(!existsSync(join(dir, 'backups', 'pappus-2026-12-01.db')));
  assert.equal(latestSnapshot()?.count, 7);
});

test('an in-memory database is never snapshotted', () => {
  useDatabase(openDatabase(':memory:'));
  assert.equal(snapshotDatabase(), null);
  assert.equal(latestSnapshot(), null);
});
