import { test } from 'node:test';
import assert from 'node:assert/strict';
const {
  sendBatchCreate,
  sendBatchOnStarted,
  sendBatchOnAgreed,
  sendBatchOnProgress,
  sendBatchOnWriteFinished,
  sendBatchOnDone,
  sendBatchAfterHold,
  sendBatchSettled,
  sendBatchNext,
  sendBatchCancelItem,
  sendCancelledText,
  SEND_CANCELLED_UNSTARTED,
} = require('./sendBatch.ts');

/**
 * Roadmap row 6: cancel **one** item of a send batch.
 *
 * Every batch is moved by the reducers the Files pane calls, in the order it can call them. What a
 * per-item cancel gets wrong, if anything, is an edge: the phone's verdict and the Mac's write can
 * arrive in either order, a written file can still commit after the cancel was asked for, and a
 * cancelled file must not be held for a reconnect and sent again. The ack to `fs.transfer.cancel`
 * is not an outcome (the phone acks after only flagging the stream), so nothing here reads it.
 */

const MB = 1024 * 1024;
const T0 = 80_000;
const bytes = (n: number) => `${n} B`;

function batchOf(names: string[], partialsHidden = false) {
  return sendBatchCreate(
    names.map((name) => ({ source: `/m/${name}`, name, size: 10 * MB })),
    'Galaxy',
    'Pictures',
    partialsHidden,
  );
}

function agreed(batch: unknown, name: string, sentAs = name) {
  return sendBatchOnAgreed(sendBatchOnStarted(batch, `/m/${name}`), `/m/${name}`, `t-${name}`, sentAs);
}

const phaseOf = (batch: { items: Array<{ name: string; phase: string }> }, name: string) =>
  batch.items.find((i) => i.name === name)!.phase;

test('row 6: a queued file cancelled is cancelled at once, says nothing was sent, and is never started', () => {
  let b = batchOf(['a.bin', 'b.bin']);
  b = sendBatchCancelItem(b, '/m/b.bin');
  const item = b.items[1];
  assert.equal(item.phase, 'cancelled');
  assert.equal(item.reason, SEND_CANCELLED_UNSTARTED);
  assert.match(SEND_CANCELLED_UNSTARTED, /Nothing was sent to the phone/);
  assert.equal(sendBatchNext(b)!.name, 'a.bin', 'the next file is the other one');
  b = sendBatchOnStarted(b, '/m/a.bin');
  assert.equal(sendBatchNext(b), null, 'and the cancelled one is never handed out');
});

test('row 6: cancelling one file touches no other file, and the batch is not stopped', () => {
  let b = batchOf(['a.bin', 'b.bin', 'c.bin']);
  b = agreed(b, 'a.bin');
  const before = b.items.map((i: { phase: string }) => i.phase);
  b = sendBatchCancelItem(b, '/m/c.bin');
  assert.equal(b.stopped, false, 'Stop is a different button');
  assert.deepEqual(b.items.map((i: { phase: string }) => i.phase), [before[0], before[1], 'cancelled']);
  assert.equal(sendBatchNext(b)!.name, 'b.bin', 'the batch carries on with what is left');
});

test('row 6: a file in flight is not called cancelled until the phone or the write says so', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchCancelItem(b, '/m/a.bin');
  assert.equal(b.items[0].phase, 'sending', 'asking is not stopping');
  assert.equal(b.items[0].cancelRequested, true);
  assert.equal(sendBatchSettled(b), false);
});

test('row 6: phone verdict first — a cancelled push ends cancelled, naming the partial the phone kept', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchOnProgress(b, 't-a.bin', 3 * MB);
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnDone(b, { transferId: 't-a.bin', ok: false, code: 'TRANSFER_FAILED', bytes: 4 * MB, message: 'a.bin stopped after 4194304 bytes and can be resumed.' });
  assert.equal(b.items[0].phase, 'cancelled', 'never "failed": the person asked for this');
  assert.equal(b.items[0].delivered, 4 * MB, 'the phone’s count, not an earlier tick');
  // The write ending afterwards does not move it anywhere.
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, interrupted: true, atMs: T0, reason: 'socket closed' });
  assert.equal(b.items[0].phase, 'cancelled');
  assert.equal(
    sendCancelledText(b.items[0], b, bytes),
    `Cancelled. ${4 * MB} B of ${10 * MB} B reached the phone and is kept there as “a.bin.part” in Pictures; sending the same file again resumes it.`,
  );
});

test('row 6: write first — a cancelled push whose socket closes is cancelled, never held for a reconnect and sent again', () => {
  let b = batchOf(['a.bin', 'b.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, interrupted: true, atMs: T0, reason: 'socket closed' });
  assert.equal(b.items[0].phase, 'cancelled', 'not `waiting`');
  assert.equal(b.items[0].heldAtMs, null);
  b = sendBatchAfterHold(b, true, T0 + 1000);
  assert.equal(b.items[0].phase, 'cancelled', 'a reconnect does not put it back in the queue');
  assert.equal(sendBatchNext(b)!.name, 'b.bin', 'and the batch is not frozen behind a hold');
});

test('row 6: a file whose bytes were all written can still commit — then it says it had already finished', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: true });
  b = sendBatchCancelItem(b, '/m/a.bin');
  assert.equal(b.items[0].phase, 'confirming');
  b = sendBatchOnDone(b, { transferId: 't-a.bin', ok: true, bytes: 10 * MB, verified: true });
  assert.equal(b.items[0].phase, 'arrived', 'the phone’s verdict is the fact');
  assert.equal(b.items[0].cancelLate, true);
});

test('row 6: a late `done{ok:true}` after the item was already worded cancelled still makes it arrived', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, reason: 'socket closed' });
  assert.equal(b.items[0].phase, 'cancelled');
  b = sendBatchOnDone(b, { transferId: 't-a.bin', ok: true, bytes: 10 * MB, verified: true });
  assert.equal(b.items[0].phase, 'arrived', 'it is on the phone; saying "cancelled" would hide a whole file');
  assert.equal(b.items[0].cancelLate, true);
});

test('row 6: a file still being checked on this Mac, cancelled, says nothing was sent', () => {
  let b = batchOf(['a.bin']);
  b = sendBatchOnStarted(b, '/m/a.bin');
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, reason: 'Stopped before it started — nothing was sent.' });
  assert.equal(b.items[0].phase, 'cancelled');
  assert.equal(sendCancelledText(b.items[0], b, bytes), SEND_CANCELLED_UNSTARTED);
});

test('row 6: a file held for a reconnect, cancelled, ends at once and names what the phone kept', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchOnProgress(b, 't-a.bin', 2 * MB);
  b = sendBatchOnWriteFinished(b, '/m/a.bin', { ok: false, interrupted: true, atMs: T0, reason: 'socket closed' });
  assert.equal(b.items[0].phase, 'waiting', 'control: it was held');
  b = sendBatchCancelItem(b, '/m/a.bin');
  assert.equal(b.items[0].phase, 'cancelled');
  assert.equal(b.items[0].heldAtMs, null);
  assert.match(sendCancelledText(b.items[0], b, bytes), /reached the phone and is kept there as “a\.bin\.part”/);
  b = sendBatchAfterHold(b, true, T0 + 1000);
  assert.equal(b.items[0].phase, 'cancelled', 'the reconnect does not revive it');
});

test('row 6: in Download/ConnectSuite the partial is the platform’s hidden pending copy, named as such — and the agreed name is used', () => {
  let b = batchOf(['a.bin'], true);
  b = agreed(b, 'a.bin', 'a (2).bin');
  b = sendBatchCancelItem(b, '/m/a.bin');
  b = sendBatchOnDone(b, { transferId: 't-a.bin', ok: false, bytes: 0, code: 'TRANSFER_FAILED' });
  assert.equal(
    sendCancelledText(b.items[0], b, bytes),
    'Cancelled. Anything that reached the phone is kept there as a hidden, unfinished copy of “a (2).bin” in Pictures; sending the same file again resumes it.',
  );
});

test('row 6: a finished file cannot be cancelled — the batch is returned unchanged', () => {
  let b = batchOf(['a.bin']);
  b = agreed(b, 'a.bin');
  b = sendBatchOnDone(b, { transferId: 't-a.bin', ok: true, bytes: 10 * MB, verified: true });
  assert.equal(sendBatchCancelItem(b, '/m/a.bin'), b);
});
