import { test } from 'node:test';
import assert from 'node:assert/strict';
const { transferQueueRows } = require('./transferQueue.ts');
const {
  sendBatchCreate,
  sendBatchOnStarted,
  sendBatchOnAgreed,
  sendBatchOnProgress,
  sendBatchOnWriteFinished,
  sendBatchOnDone,
  sendBatchPauseItem,
  sendBatchCanPause,
} = require('./sendBatch.ts');

/**
 * B10, B2: the Transfers list's Pause / Resume on a send. The list asks the reducer's own
 * `sendBatchCanPause`; a paused send is a `paused` row with Resume and Cancel. Batches are moved by
 * the real reducers.
 */

const MB = 1024 * 1024;
const status = (item: { phase: string; name: string }) => ({ text: `${item.name}: ${item.phase}`, tone: 'live' });
type Row = { name: string; state: string; text: string; cancel: string | null; cancelLabel: string; pause: null | { action: string; label: string } };

function live() {
  let b = sendBatchCreate(
    ['a.mov', 'b.mov', 'c.mov'].map((n) => ({ source: `/m/${n}`, name: n, size: 100 * MB })),
    'Galaxy',
    'Pictures',
  );
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a', 'a.mov');
  return sendBatchOnProgress(b, 't-a', 40 * MB);
}
function rowsOf(b: { items: unknown[] }): Row[] {
  return transferQueueRows({
    sends: b.items,
    sendStatus: status,
    copies: [],
    paused: [],
    ended: [],
    canPause: (source: string) => sendBatchCanPause(b, source),
  }).rows;
}
const row = (rows: Row[], name: string) => rows.find((r) => r.name === name)!;

test('B2: a send the phone is receiving and a waiting send both offer Pause, each label saying what pausing keeps', () => {
  const rows = rowsOf(live());
  assert.equal(row(rows, 'a.mov').pause!.action, 'pause');
  assert.match(row(rows, 'a.mov').pause!.label, /^Pause sending a\.mov; what has reached the phone is kept there/);
  assert.equal(row(rows, 'b.mov').pause!.action, 'pause');
  assert.match(row(rows, 'b.mov').pause!.label, /^Pause b\.mov; it will not start until you resume it/);
});

test('B2: a paused send is a paused row with Resume and Cancel, and a send asked to pause offers neither pause nor resume', () => {
  const asked = sendBatchPauseItem(live(), '/m/a.mov');
  assert.equal(row(rowsOf(asked), 'a.mov').pause, null, 'asked, not answered: no second press');
  assert.equal(row(rowsOf(asked), 'a.mov').state, 'moving');
  const paused = sendBatchOnWriteFinished(asked, '/m/a.mov', { ok: false });
  const a = row(rowsOf(paused), 'a.mov');
  assert.equal(a.state, 'paused');
  assert.equal(a.pause!.action, 'resume');
  assert.match(a.pause!.label, /^Resume sending a\.mov; it continues from what the phone kept, if it still has it/);
  assert.equal(a.cancel, 'send');
  assert.match(a.cancelLabel, /stays there as an unfinished copy/);
  const unstarted = row(rowsOf(sendBatchPauseItem(live(), '/m/b.mov')), 'b.mov');
  assert.equal(unstarted.state, 'paused');
  assert.match(unstarted.pause!.label, /^Resume b\.mov; it goes back in the queue/);
  assert.match(unstarted.cancelLabel, /nothing reaches the phone/);
});

test('B2: a pause that lost the race stays on the list as ended — the person who pressed it is owed the answer', () => {
  let b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: true });
  b = sendBatchOnDone(b, { transferId: 't-a', ok: true });
  const a = row(rowsOf(b), 'a.mov');
  assert.equal(a.state, 'ended');
  assert.equal(a.pause, null);
  const quiet = sendBatchOnDone(sendBatchOnWriteFinished(live(), '/m/a.mov', { ok: true }), { transferId: 't-a', ok: true });
  assert.equal(rowsOf(quiet).find((r) => r.name === 'a.mov'), undefined, 'control: a file nobody touched leaves the list when it arrives');
});

test('B2: with no canPause, no row offers Pause — but a paused send still offers Resume', () => {
  const paused = sendBatchPauseItem(live(), '/m/b.mov');
  const rows: Row[] = transferQueueRows({ sends: paused.items, sendStatus: status, copies: [], paused: [], ended: [] }).rows;
  assert.equal(row(rows, 'a.mov').pause, null);
  assert.equal(row(rows, 'b.mov').pause!.action, 'resume');
});

test('B2: the list orders a paused send with the paused rows, after the waiting ones', () => {
  const rows = rowsOf(sendBatchPauseItem(live(), '/m/b.mov'));
  assert.deepEqual(rows.map((r) => [r.name, r.state]), [['a.mov', 'moving'], ['c.mov', 'waiting'], ['b.mov', 'paused']]);
});

// ---- copies: Pause on a block pull only ----------------------------------------------------------

const copy = (over: Record<string, unknown>) => ({
  key: 'saf:DCIM\u0000f1',
  name: 'clip.mp4',
  transferId: 't-p',
  cancelRequested: false,
  text: 'The phone has sent 1 MB of 4 MB (25%).',
  bar: { value: 1, max: 4 },
  ...over,
});
const copyRows = (c: Record<string, unknown>): Row[] =>
  transferQueueRows({ sends: [], sendStatus: status, copies: [c], paused: [], ended: [] }).rows;

test('B2: a block copy in flight offers Pause; the old path, an unagreed copy, a cancelled one and one already pausing do not', () => {
  const block = copyRows(copy({ pausable: true }))[0]!;
  assert.equal(block.pause!.action, 'pause');
  assert.match(block.pause!.label, /^Pause copying clip\.mp4; what has arrived is kept/);
  assert.equal(copyRows(copy({ pausable: false }))[0]!.pause, null, 'old path: it cannot resume, so it is not offered');
  assert.equal(copyRows(copy({ pausable: true, transferId: null }))[0]!.pause, null, 'nothing to name yet');
  assert.equal(copyRows(copy({ pausable: true, cancelRequested: true }))[0]!.pause, null);
  const pausing = copyRows(copy({ pausable: true, pauseRequested: true }))[0]!;
  assert.equal(pausing.pause, null, 'asked, not answered');
  assert.equal(pausing.text, 'Pausing…');
  assert.equal(pausing.cancel, 'copy', 'it can still be cancelled');
});
