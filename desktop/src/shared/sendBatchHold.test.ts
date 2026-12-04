import { test } from 'node:test';
import assert from 'node:assert/strict';
const {
  sendBatchCreate,
  sendBatchOnStarted,
  sendBatchOnAgreed,
  sendBatchOnProgress,
  sendBatchOnWriteFinished,
  sendBatchOnDone,
  sendBatchStop,
  sendBatchAfterHold,
  sendBatchHolding,
  sendBatchSettled,
  sendBatchNext,
  sendBatchSummary,
  SEND_HOLD_EXPIRED,
  SEND_NOT_STARTED_AFTER_DROP,
} = require('./sendBatch.ts');

/**
 * The send queue's speed, time left and reconnect hold.
 *
 * Every batch here is moved by the reducers the Files pane calls, in the order it calls them, so a
 * state is never built by hand: what the pane can reach is what is tested. Not reached here: the
 * pane's timer and its reading of the connection (`filesWiring.test.ts`), and the main process
 * deciding that a failure was the connection's (`interrupted`), which needs a socket.
 */

const MB = 1024 * 1024;
const T0 = 50_000;
const three = () =>
  sendBatchCreate(
    [
      { source: '/tmp/big.mp4', name: 'big.mp4', size: 200 * MB },
      { source: '/tmp/b.pdf', name: 'b.pdf', size: 3000 },
      { source: '/tmp/c.jpg', name: 'c.jpg', size: 4000 },
    ],
    'Galaxy',
    'Received files',
  );
/** The first file started, agreed, and part-way there at the phone's reported speed. */
const underway = (bytesPerSecond: unknown = 10 * MB) => {
  let batch = sendBatchOnStarted(three(), '/tmp/big.mp4');
  batch = sendBatchOnAgreed(batch, '/tmp/big.mp4', 't-1', 'big.mp4');
  return sendBatchOnProgress(batch, 't-1', 50 * MB, bytesPerSecond);
};
const dropped = (batch = underway(), atMs = T0) =>
  sendBatchOnWriteFinished(batch, '/tmp/big.mp4', { ok: false, reason: 'the connection closed', interrupted: true, atMs });

// ---- speed and time left --------------------------------------------------------------------

test('an item carries the phone’s speed and the time left from its progress events', () => {
  const item = underway().items[0];
  assert.equal(item.pace.bytesPerSecond, 10 * MB);
  assert.equal(item.pace.etaSeconds, 15);
});

test('the batch line is the speed now and the time left for everything still owed', () => {
  // 150 MB of the big file plus 7,000 bytes queued, at 10 MB/s.
  assert.equal(sendBatchSummary(underway()).pace, '10 MB/s · about 16 s left');
});

test('no reading, no figure: a batch with nothing measured says nothing about speed', () => {
  assert.equal(sendBatchSummary(three()).pace, null);
  assert.equal(sendBatchSummary(underway(null)).pace, null);
  assert.equal(sendBatchSummary(underway(0)).pace, null);
  for (const text of [sendBatchSummary(underway(0)).detail, sendBatchSummary(underway(0)).headline]) {
    assert.doesNotMatch(text, /\/s/);
  }
});

test('a small file that arrives on its final event alone never measured a speed', () => {
  let batch = sendBatchOnStarted(three(), '/tmp/b.pdf');
  batch = sendBatchOnAgreed(batch, '/tmp/b.pdf', 't-2', 'b.pdf');
  batch = sendBatchOnProgress(batch, 't-2', 3000, 2 * MB); // the final event, rate and all
  batch = sendBatchOnDone(batch, { transferId: 't-2', ok: true, bytes: 3000, verified: true });
  assert.equal(batch.items[1].phase, 'arrived');
  assert.equal(batch.items[1].pace.everMeasured, false);
  assert.equal(batch.items[1].pace.bytesPerSecond, null);
});

test('a settled batch has no speed line', () => {
  let batch = sendBatchStop(underway());
  batch = sendBatchOnWriteFinished(batch, '/tmp/big.mp4', { ok: false, reason: 'stopped' });
  assert.equal(sendBatchSettled(batch), true);
  assert.equal(sendBatchSummary(batch).pace, null);
});

// ---- the reconnect hold ---------------------------------------------------------------------

test('a write the connection ended is held, not failed', () => {
  const batch = dropped();
  assert.equal(batch.items[0].phase, 'waiting');
  assert.equal(batch.items[0].heldAtMs, T0);
  assert.equal(sendBatchHolding(batch), true);
  assert.equal(sendBatchSettled(batch), false);
  assert.equal(sendBatchSummary(batch).failed, 0);
  assert.match(sendBatchSummary(batch).pace, /Connection dropped/);
});

test('control: the same failure without the connection’s mark fails at once, as it always did', () => {
  const batch = sendBatchOnWriteFinished(underway(), '/tmp/big.mp4', { ok: false, reason: 'No space on the phone.', code: 'NO_SPACE', atMs: T0 });
  assert.equal(batch.items[0].phase, 'failed');
  assert.equal(batch.items[0].code, 'NO_SPACE');
  assert.equal(sendBatchHolding(batch), false);
});

test('nothing else starts while a file is held', () => {
  assert.equal(sendBatchNext(dropped()), null);
  // Control: without the hold the next file is offered.
  assert.equal(sendBatchNext(underway()).name, 'b.pdf');
});

test('inside the hold with the phone still away, the file keeps waiting — to 4,999 ms', () => {
  for (const at of [T0, T0 + 1, T0 + 4_999]) {
    const batch = sendBatchAfterHold(dropped(), false, at);
    assert.equal(batch.items[0].phase, 'waiting', String(at));
  }
});

test('the phone back inside the hold: the file is queued again, once, to continue from the phone’s partial', () => {
  const batch = sendBatchAfterHold(dropped(), true, T0 + 4_999);
  const item = batch.items[0];
  assert.equal(item.phase, 'queued');
  assert.equal(item.retried, true);
  assert.equal(item.transferId, null);
  assert.equal(item.heldAtMs, null);
  assert.equal(sendBatchHolding(batch), false);
  assert.equal(sendBatchNext(batch).name, 'big.mp4');
});

test('at 5,000 ms the hold is over: the held file is interrupted, whatever the connection says now', () => {
  for (const connected of [false, true]) {
    const batch = sendBatchAfterHold(dropped(), connected, T0 + 5_000);
    assert.equal(batch.items[0].phase, 'failed', String(connected));
    assert.equal(batch.items[0].reason, SEND_HOLD_EXPIRED);
    assert.equal(batch.items[0].code, 'INTERRUPTED');
    assert.equal(sendBatchHolding(batch), false);
  }
});

test('with the phone still away when a hold runs out, the files queued behind it fail with it', () => {
  const batch = sendBatchAfterHold(dropped(), false, T0 + 5_000);
  assert.equal(batch.items[1].phase, 'failed');
  assert.equal(batch.items[1].reason, SEND_NOT_STARTED_AFTER_DROP);
  assert.equal(batch.items[2].phase, 'failed');
  assert.equal(sendBatchSettled(batch), true);
});

test('with the phone back when a hold runs out, the files queued behind it carry on', () => {
  const batch = sendBatchAfterHold(dropped(), true, T0 + 5_000);
  assert.equal(batch.items[1].phase, 'queued');
  assert.equal(batch.items[2].phase, 'queued');
  assert.equal(sendBatchNext(batch).name, 'b.pdf');
});

test('two files held at different moments each keep their own five seconds', () => {
  // Both in flight, dropped two seconds apart.
  let batch = sendBatchOnStarted(underway(), '/tmp/b.pdf');
  batch = sendBatchOnAgreed(batch, '/tmp/b.pdf', 't-2', 'b.pdf');
  batch = dropped(batch, T0);
  batch = sendBatchOnWriteFinished(batch, '/tmp/b.pdf', { ok: false, reason: 'the connection closed', interrupted: true, atMs: T0 + 2_000 });
  assert.deepEqual(batch.items.map((i: { phase: string }) => i.phase), ['waiting', 'waiting', 'queued']);
  // The first hold runs out with the phone away; the second is three seconds in.
  const away = sendBatchAfterHold(batch, false, T0 + 5_000);
  assert.deepEqual(away.items.map((i: { phase: string }) => i.phase), ['failed', 'waiting', 'failed']);
  // The phone is back at that same moment instead: the first is still over, the second restarts.
  const back = sendBatchAfterHold(batch, true, T0 + 5_000);
  assert.deepEqual(back.items.map((i: { phase: string }) => i.phase), ['failed', 'queued', 'queued']);
  assert.equal(back.items[1].retried, true);
  assert.equal(back.items[1].transferId, null);
});

test('a file is held once: dropped again after its retry, it fails', () => {
  let batch = sendBatchAfterHold(dropped(), true, T0 + 1_000);
  batch = sendBatchOnStarted(batch, '/tmp/big.mp4');
  batch = sendBatchOnAgreed(batch, '/tmp/big.mp4', 't-9', 'big.mp4');
  batch = sendBatchOnWriteFinished(batch, '/tmp/big.mp4', { ok: false, reason: 'the connection closed', interrupted: true, atMs: T0 + 2_000 });
  assert.equal(batch.items[0].phase, 'failed');
  assert.equal(batch.items[0].reason, 'the connection closed');
});

test('a retried file that then arrives is an ordinary arrival', () => {
  let batch = sendBatchAfterHold(dropped(), true, T0 + 1_000);
  batch = sendBatchOnStarted(batch, '/tmp/big.mp4');
  batch = sendBatchOnAgreed(batch, '/tmp/big.mp4', 't-9', 'big.mp4');
  batch = sendBatchOnWriteFinished(batch, '/tmp/big.mp4', { ok: true });
  batch = sendBatchOnDone(batch, { transferId: 't-9', ok: true, bytes: 200 * MB, verified: true });
  assert.equal(batch.items[0].phase, 'arrived');
  assert.equal(batch.items[0].reason, null);
});

test('Stop during the hold stops the held file too, and no later tick revives it', () => {
  const stopped = sendBatchStop(dropped());
  assert.equal(stopped.items[0].phase, 'cancelled');
  assert.equal(sendBatchHolding(stopped), false);
  assert.equal(sendBatchAfterHold(stopped, true, T0 + 1_000), stopped);
});

test('a batch already stopped does not hold a dropped write', () => {
  const batch = dropped(sendBatchStop(underway()));
  assert.equal(batch.items[0].phase, 'cancelled');
});

test('without a clock reading there is no hold: the failure stands', () => {
  const batch = sendBatchOnWriteFinished(underway(), '/tmp/big.mp4', { ok: false, reason: 'the connection closed', interrupted: true });
  assert.equal(batch.items[0].phase, 'failed');
});

test('a tick with nothing held changes nothing', () => {
  const batch = underway();
  assert.equal(sendBatchAfterHold(batch, true, T0), batch);
});
