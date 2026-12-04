import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { MAX_PREHASH_AGE_MS, MAX_PREHASH_RECORDS, PrehashPullStore, type PrehashPullRecord } from './prehashPullResume';
import { pullPartPathFor } from '../shared/transferFiles';

const NOW = 1_764_170_000_000;
const rec = (id: string, createdAtMs: number, folder: string): PrehashPullRecord => ({
  v: 1, phone: 'AA:BB:fake-phone', rootId: 'saf:primary', id, size: 1024, sha256: 'a'.repeat(64),
  destination: join(folder, `${id}.bin`), bytes: 400, createdAtMs, updatedAtMs: createdAtMs,
});

// PKT-012 test 6: the store's two rules, each with its control.
test('PKT-012 6: a record older than 7 days is swept — the record only, its partial stays; a younger one stays', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sidekick-prehash-'));
  try {
    const store = new PrehashPullStore(join(root, 'records'));
    const old = rec('old', NOW - MAX_PREHASH_AGE_MS - 1, root);
    const young = rec('young', NOW - MAX_PREHASH_AGE_MS + 60_000, root);
    assert.equal(await store.save(old, old.createdAtMs), true);
    assert.equal(await store.save(young, young.createdAtMs), true);
    writeFileSync(pullPartPathFor(old.destination), Buffer.alloc(400));
    assert.equal(await store.sweep(NOW), 1);
    assert.equal(await store.find(old.phone, old.rootId, 'old'), null, 'the expired record is gone');
    assert.notEqual(await store.find(young.phone, young.rootId, 'young'), null, 'control: a record inside 7 days stays');
    assert.ok(existsSync(pullPartPathFor(old.destination)), 'the expired record’s partial is left in place');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('PKT-012 6: at 16 records a new interruption is not recorded and nothing is evicted; a file’s own record still updates', async () => {
  const root = mkdtempSync(join(tmpdir(), 'sidekick-prehash-'));
  try {
    const store = new PrehashPullStore(join(root, 'records'));
    for (let i = 0; i < MAX_PREHASH_RECORDS; i += 1) assert.equal(await store.save(rec(`f${i}`, NOW, root), NOW), true);
    assert.equal(await store.save(rec('seventeenth', NOW, root), NOW), false);
    assert.equal(await store.find('AA:BB:fake-phone', 'saf:primary', 'seventeenth'), null);
    assert.equal((await store.all()).length, MAX_PREHASH_RECORDS, 'nothing evicted');
    assert.equal(await store.save({ ...rec('f3', NOW, root), bytes: 800 }, NOW), true, 'control: replacing an existing record fits');
    assert.equal((await store.find('AA:BB:fake-phone', 'saf:primary', 'f3'))?.bytes, 800);
  } finally { rmSync(root, { recursive: true, force: true }); }
});
