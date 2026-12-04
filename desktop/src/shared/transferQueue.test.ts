import { test } from 'node:test';
import assert from 'node:assert/strict';
const { transferQueueRows, TRANSFERS_EMPTY } = require('./transferQueue.ts');
const { sendBatchCreate, sendBatchOnStarted, sendBatchOnAgreed, sendBatchOnProgress, sendBatchOnWriteFinished, sendBatchCancelItem, sendBatchOnDone } = require('./sendBatch.ts');

/**
 * Roadmap row 6: **one list** of what is moving and waiting — sends to the phone and copies to this
 * Mac — with a Cancel on each row that can be cancelled. This is the projection; the Files pane
 * supplies the facts (`filesView.test.ts` drives the pane and its bridge for real).
 *
 * The batches here are moved by the real reducers rather than built by hand, so a row is only ever
 * drawn from a state the pane can reach.
 */

const status = (item: { phase: string; name: string }) => ({ text: `status of ${item.name}: ${item.phase}`, tone: 'live' });
const empty = { sends: [], sendStatus: status, copies: [], paused: [], ended: [] };

function batch() {
  let b = sendBatchCreate(
    [
      { source: '/m/a.bin', name: 'a.bin', size: 100 },
      { source: '/m/b.bin', name: 'b.bin', size: 100 },
      { source: '/m/c.bin', name: 'c.bin', size: 100 },
    ],
    'Galaxy',
    'Pictures',
  );
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.bin'), '/m/a.bin', 't-a', 'a.bin');
  b = sendBatchOnProgress(b, 't-a', 40);
  return b;
}

test('row 6: nothing moving and nothing waiting is the empty list, said in words', () => {
  const q = transferQueueRows(empty);
  assert.deepEqual(q.rows, []);
  assert.equal(q.empty, TRANSFERS_EMPTY);
  assert.match(TRANSFERS_EMPTY, /Nothing is being sent or copied/);
});

test('row 6: sends and copies are one list — moving first, then waiting — each with its own Cancel', () => {
  const q = transferQueueRows({
    ...empty,
    sends: batch().items,
    copies: [{ key: 'saf:DCIM\u0000f1', name: 'clip.mp4', transferId: 't-p', cancelRequested: false, text: 'The phone has sent 1 MB of 4 MB (25%).', bar: { value: 1, max: 4 } }],
    paused: [{ key: 'saf:DCIM\u0000f2', name: 'big.mov', text: 'Paused: 2 GB of 9 GB is on this Mac, checked block by block.' }],
  });
  assert.equal(q.empty, null);
  assert.deepEqual(
    q.rows.map((r: { name: string; direction: string; state: string; cancel: string | null }) => [r.name, r.direction, r.state, r.cancel]),
    [
      ['a.bin', 'to-phone', 'moving', 'send'],
      ['clip.mp4', 'to-mac', 'moving', 'copy'],
      ['b.bin', 'to-phone', 'waiting', 'send'],
      ['c.bin', 'to-phone', 'waiting', 'send'],
      ['big.mov', 'to-mac', 'paused', 'paused'],
    ],
  );
  assert.deepEqual(q.rows[0].bar, { value: 40, max: 100 }, 'the phone’s count, from the batch');
  assert.equal(q.rows[0].text, 'status of a.bin: sending', 'a send’s words are the pane’s own status line');
  assert.match(q.rows[0].cancelLabel, /^Cancel sending a\.bin/);
  assert.match(q.rows[1].cancelLabel, /^Cancel copying clip\.mp4/);
});

test('row 6: a copy is not offered Cancel until the phone has agreed it — there is nothing to name yet', () => {
  const q = transferQueueRows({
    ...empty,
    copies: [{ key: 'k', name: 'clip.mp4', transferId: null, cancelRequested: false, text: 'Starting…', bar: null }],
  });
  assert.equal(q.rows[0].cancel, null);
});

test('row 6: a row whose cancel is in flight shows that and offers no second Cancel', () => {
  let b = batch();
  b = sendBatchCancelItem(b, '/m/a.bin');
  const q = transferQueueRows({
    ...empty,
    sends: b.items,
    copies: [{ key: 'k', name: 'clip.mp4', transferId: 't-p', cancelRequested: true, text: 'x', bar: null }],
  });
  const a = q.rows.find((r: { name: string }) => r.name === 'a.bin');
  const c = q.rows.find((r: { name: string }) => r.name === 'clip.mp4');
  assert.deepEqual([a.state, a.cancel], ['cancelling', null]);
  assert.deepEqual([c.state, c.cancel], ['cancelling', null]);
});

test('row 6: what a cancel ended stays on the list with its outcome — finished files the person did not touch leave it', () => {
  let b = batch();
  b = sendBatchCancelItem(b, '/m/b.bin');
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: true });
  b = sendBatchOnDone(b, { transferId: 't-a', ok: true, bytes: 100, verified: true });
  const q = transferQueueRows({
    ...empty,
    sends: b.items,
    ended: [{ key: 'k', name: 'clip.mp4', text: 'Cancelled. Nothing was saved.', tone: 'neutral' }],
  });
  assert.deepEqual(
    q.rows.map((r: { name: string; state: string; cancel: string | null }) => [r.name, r.state, r.cancel]),
    [
      ['c.bin', 'waiting', 'send'],
      ['b.bin', 'ended', null],
      ['clip.mp4', 'ended', null],
    ],
    'a.bin arrived untouched and left; b.bin was cancelled and says so',
  );
  assert.equal(q.endedCount, 2);
});

test('row 6: a send ended by a cancel that came too late is still an ended row, so its outcome is said', () => {
  let b = batch();
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnDone(b, { transferId: 't-a', ok: true, bytes: 100, verified: true });
  const q = transferQueueRows({ ...empty, sends: b.items });
  const a = q.rows.find((r: { name: string }) => r.name === 'a.bin');
  assert.deepEqual([a.state, a.cancel], ['ended', null]);
});

test('row 6: a send held for a reconnect is its own state and can be cancelled', () => {
  let b = batch();
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, interrupted: true, atMs: 1, reason: 'socket closed' });
  const q = transferQueueRows({ ...empty, sends: b.items });
  const a = q.rows.find((r: { name: string }) => r.name === 'a.bin');
  assert.deepEqual([a.state, a.cancel], ['held', 'send']);
});

test('row 6: rows carry a stable key, distinct across the two directions', () => {
  const q = transferQueueRows({
    ...empty,
    sends: batch().items,
    copies: [{ key: '/m/a.bin', name: 'a.bin', transferId: 't-p', cancelRequested: false, text: 'x', bar: null }],
  });
  const keys = q.rows.map((r: { key: string }) => r.key);
  assert.equal(new Set(keys).size, keys.length, keys.join());
});
