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
  sendBatchCancelItem,
  sendBatchSettled,
  sendBatchNext,
  sendBatchSummary,
  sendBatchPauseItem,
  sendBatchCanPause,
  sendBatchResumeItem,
  sendPausedText,
  sendResumeNote,
} = require('./sendBatch.ts');

/**
 * B10, Module B2: **pause and resume one send**, Mac-side only.
 *
 * Read from code, not on hardware: a push the Mac cancels keeps its partial and a `PAUSED` record on
 * the phone whatever the cancel's reason (`BulkTransfers.kt`, the stream's exception path), and the
 * next push of the same name into the same folder resumes from it (`registerFsPush` →
 * `FsPartials.resumeFrom`). So *pause* is the existing `fs.transfer.cancel` with the item kept in the
 * batch as `paused`, and *resume* puts it back in the queue — no wire change. The phone looks the
 * partial up by **folder and name only**, which is why a paused file holds its name (last test group).
 */

const MB = 1024 * 1024;
type Item = { source: string; name: string; phase: string; transferId: string | null; delivered: number; pauseRequested: boolean };
const item = (b: { items: Item[] }, name: string) => b.items.find((i) => i.name === name)!;
const bytes = (n: number) => `${Math.round(n / MB)} MB`;
const where = { destination: 'Pictures', partialsHidden: false };

function batch(names = ['a.mov', 'b.mov', 'c.mov']) {
  return sendBatchCreate(names.map((n) => ({ source: `/m/${n}`, name: n, size: 100 * MB })), 'Galaxy', 'Pictures');
}
/** a.mov started, agreed as t-a, 40 MB on the phone. */
function live() {
  let b = batch();
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a', 'a.mov');
  return sendBatchOnProgress(b, 't-a', 40 * MB);
}

// ---- what can be paused --------------------------------------------------------------------------

test('B2: a waiting file pauses at once — nothing of it has left this Mac, so nothing is asked of the phone', () => {
  const b = sendBatchPauseItem(batch(), '/m/b.mov');
  assert.equal(item(b, 'b.mov').phase, 'paused');
  assert.equal(item(b, 'b.mov').transferId, null);
  assert.equal(sendBatchNext(b)?.source, '/m/a.mov', 'control: a still starts');
  const a = sendBatchOnStarted(b, '/m/a.mov');
  assert.equal(sendBatchNext(a)?.source, '/m/c.mov', 'the paused file is skipped; c starts in its place');
});

test('B2: a file the phone is receiving is only asked to pause — it stays sending until the write ends', () => {
  const b = sendBatchPauseItem(live(), '/m/a.mov');
  assert.equal(item(b, 'a.mov').phase, 'sending');
  assert.equal(item(b, 'a.mov').pauseRequested, true);
});

test('B2: no pause while a file is being checked, confirmed, held for a reconnect, settled, or in a stopped batch', () => {
  const checking = sendBatchOnStarted(batch(), '/m/a.mov');
  assert.equal(sendBatchCanPause(checking, '/m/a.mov'), false, 'checking: no transferId to stop');
  assert.equal(sendBatchPauseItem(checking, '/m/a.mov'), checking);
  const confirming = sendBatchOnWriteFinished(live(), '/m/a.mov', { ok: true });
  assert.equal(sendBatchCanPause(confirming, '/m/a.mov'), false, 'confirming: every byte is written');
  const held = sendBatchOnWriteFinished(live(), '/m/a.mov', { ok: false, interrupted: true, atMs: 1000 });
  assert.equal(item(held, 'a.mov').phase, 'waiting', 'control: it is held');
  assert.equal(sendBatchCanPause(held, '/m/a.mov'), false, 'held: nothing is writing it');
  const arrived = sendBatchOnDone(confirming, { transferId: 't-a', ok: true });
  assert.equal(sendBatchCanPause(arrived, '/m/a.mov'), false);
  const stopped = sendBatchStop(live());
  assert.equal(sendBatchCanPause(stopped, '/m/b.mov'), false);
  const cancelling = sendBatchCancelItem(live(), '/m/a.mov');
  assert.equal(sendBatchCanPause(cancelling, '/m/a.mov'), false, 'a cancel already asked for wins');
  assert.equal(sendBatchCanPause(live(), '/m/a.mov'), true, 'control: a live file can pause');
  assert.equal(sendBatchCanPause(live(), '/m/b.mov'), true, 'control: a waiting file can pause');
});

// ---- how a pause lands ---------------------------------------------------------------------------

test('B2: the write ending after a pause lands as paused — never a reconnect hold, which would send it again', () => {
  const b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false, interrupted: true, atMs: 1000, reason: 'socket closed' });
  assert.equal(item(b, 'a.mov').phase, 'paused');
  assert.equal(item(b, 'a.mov').pauseRequested, false);
  assert.equal(item(b, 'a.mov').transferId, 't-a', 'kept, so the paused row can name what the phone holds');
  assert.equal(sendBatchSettled(b), false, 'a paused file is not settled');
});

test('B2: the phone’s verdict arriving first lands as paused too, with the phone’s own count; the write ending after it changes nothing', () => {
  let b = sendBatchOnDone(sendBatchPauseItem(live(), '/m/a.mov'), { transferId: 't-a', ok: false, bytes: 41 * MB, code: 'CANCELLED' });
  assert.equal(item(b, 'a.mov').phase, 'paused');
  assert.equal(item(b, 'a.mov').delivered, 41 * MB);
  b = sendBatchOnWriteFinished(b, '/m/a.mov', { ok: false, reason: 'socket closed' });
  assert.equal(item(b, 'a.mov').phase, 'paused');
});

test('B2: a verdict for a file already paused updates its count and never fails it', () => {
  let b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false });
  b = sendBatchOnDone(b, { transferId: 't-a', ok: false, bytes: 42 * MB, message: 'stopped' });
  assert.equal(item(b, 'a.mov').phase, 'paused');
  assert.equal(item(b, 'a.mov').delivered, 42 * MB);
});

test('B2: a pause that lost the race is arrived, and says so', () => {
  let b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: true });
  b = sendBatchOnDone(b, { transferId: 't-a', ok: true, verified: true });
  assert.equal(item(b, 'a.mov').phase, 'arrived');
  assert.equal((item(b, 'a.mov') as unknown as { pauseLate: boolean }).pauseLate, true);
});

test('B2: cancel beats pause — both asked, the file ends cancelled', () => {
  let b = sendBatchCancelItem(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov');
  b = sendBatchOnWriteFinished(b, '/m/a.mov', { ok: false });
  assert.equal(item(b, 'a.mov').phase, 'cancelled');
});

test('B2: Stop while a pause is in flight ends the file stopped, not paused', () => {
  let b = sendBatchStop(sendBatchPauseItem(live(), '/m/a.mov'));
  b = sendBatchOnWriteFinished(b, '/m/a.mov', { ok: false });
  assert.equal(item(b, 'a.mov').phase, 'cancelled');
});

// ---- resume, cancel and stop on a paused file ----------------------------------------------------

test('B2: resume puts a paused file back in the queue in its own place, as a new attempt', () => {
  let b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false });
  b = sendBatchResumeItem(b, '/m/a.mov');
  const a = item(b, 'a.mov');
  assert.equal(a.phase, 'queued');
  assert.equal(a.transferId, null, 'the old id is done with; the phone agrees a new one');
  assert.equal(a.delivered, 0, 'the count restarts from what the phone agrees, never the old figure');
  assert.equal(sendBatchNext(b)?.source, '/m/a.mov', 'first in the batch, so first to start');
  assert.equal(sendBatchResumeItem(batch(), '/m/a.mov').items[0].phase, 'queued', 'control: resuming a file that is not paused changes nothing');
});

test('B2: cancelling a paused file ends it at once — nothing is writing it', () => {
  const paused = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false });
  const b = sendBatchCancelItem(paused, '/m/a.mov');
  assert.equal(item(b, 'a.mov').phase, 'cancelled');
  assert.equal(item(b, 'a.mov').transferId, 't-a', 'kept: the cancelled text names what stays on the phone');
  const unstarted = sendBatchCancelItem(sendBatchPauseItem(batch(), '/m/b.mov'), '/m/b.mov');
  assert.equal(item(unstarted, 'b.mov').phase, 'cancelled');
});

test('B2: Stop settles paused files, so the batch can be Done', () => {
  let b = sendBatchPauseItem(batch(['a.mov', 'b.mov']), '/m/b.mov');
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a', 'a.mov');
  b = sendBatchOnDone(sendBatchOnWriteFinished(b, '/m/a.mov', { ok: true }), { transferId: 't-a', ok: true });
  assert.equal(sendBatchSettled(b), false, 'control: the paused file keeps the batch open');
  b = sendBatchStop(b);
  assert.equal(item(b, 'b.mov').phase, 'cancelled');
  assert.equal(sendBatchSettled(b), true);
});

// ---- the name a paused file holds ----------------------------------------------------------------

test('B2: a started, paused file holds its name — a same-name file anywhere in the batch waits, because the phone finds partials by name', () => {
  let b = sendBatchCreate(
    [
      { source: '/m/x/IMG.mov', name: 'IMG.mov', size: 100 * MB },
      { source: '/m/y/img.MOV', name: 'img.MOV', size: 50 * MB },
    ],
    'Galaxy',
    'Pictures',
  );
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/x/IMG.mov'), '/m/x/IMG.mov', 't-x', 'IMG.mov');
  b = sendBatchOnWriteFinished(sendBatchPauseItem(b, '/m/x/IMG.mov'), '/m/x/IMG.mov', { ok: false });
  assert.equal(item(b, 'IMG.mov').phase, 'paused', 'control: it is paused');
  assert.equal(sendBatchNext(b), null, 'img.MOV would land on the paused file’s partial');
  b = sendBatchCancelItem(b, '/m/x/IMG.mov');
  assert.equal(sendBatchNext(b)?.source, '/m/y/img.MOV', 'control: once the paused file is cancelled, it starts');
});

test('B2: a file paused before it started holds no partial, so only same-name files after it wait', () => {
  const b = sendBatchPauseItem(batch(['a.mov', 'z.mov']), '/m/a.mov');
  assert.equal(sendBatchNext(b)?.source, '/m/z.mov', 'control: another name is not held');
  const same = sendBatchPauseItem(
    sendBatchCreate(
      [
        { source: '/m/1/A.mov', name: 'A.mov', size: MB },
        { source: '/m/2/a.mov', name: 'a.mov', size: MB },
      ],
      'Galaxy',
      'Pictures',
    ),
    '/m/1/A.mov',
  );
  assert.equal(sendBatchNext(same), null, 'the later same-name file keeps its place behind the paused one');
});

// ---- the words -----------------------------------------------------------------------------------

test('B2: what a paused file says names what the phone kept, with no promise it lasts', () => {
  const paused = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false });
  const text = sendPausedText(item(paused, 'a.mov'), where, bytes);
  assert.match(text, /^Paused\./);
  assert.match(text, /40 MB of 100 MB reached the phone/);
  assert.match(text, /“a\.mov\.part” in Pictures/);
  assert.match(text, /if the phone still has it/);
  assert.doesNotMatch(text, /will resume|always/);
  const hidden = sendPausedText(item(paused, 'a.mov'), { destination: 'Downloads', partialsHidden: true }, bytes);
  assert.match(hidden, /hidden, unfinished copy of “a\.mov”/);
  const unstarted = sendPausedText(item(sendBatchPauseItem(batch(), '/m/b.mov'), 'b.mov'), where, bytes);
  assert.match(unstarted, /^Paused before it started\. Nothing has been sent to the phone/);
});

test('B2: after resume, the row says whether the phone resumed or started again — from the offset it agreed', () => {
  let b = sendBatchOnWriteFinished(sendBatchPauseItem(live(), '/m/a.mov'), '/m/a.mov', { ok: false });
  b = sendBatchResumeItem(b, '/m/a.mov');
  const resumed = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a2', 'a.mov', 40 * MB);
  assert.equal(sendResumeNote(item(resumed, 'a.mov'), bytes), 'Resumed from 40 MB');
  const over = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a2', 'a.mov', 0);
  assert.match(sendResumeNote(item(over, 'a.mov'), bytes)!, /^Started again from the beginning/);
  assert.equal(sendResumeNote(item(live(), 'a.mov'), bytes), null, 'control: a file never paused carries no note');
});

test('B2: the batch headline says paused when only paused files are left', () => {
  let b = sendBatchPauseItem(batch(['a.mov', 'b.mov']), '/m/b.mov');
  b = sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.mov'), '/m/a.mov', 't-a', 'a.mov');
  b = sendBatchOnDone(sendBatchOnWriteFinished(b, '/m/a.mov', { ok: true }), { transferId: 't-a', ok: true });
  const s = sendBatchSummary(b);
  assert.match(s.headline, /^Paused/);
  assert.match(s.detail, /1 paused/);
  const moving = sendBatchSummary(sendBatchPauseItem(live(), '/m/c.mov'));
  assert.match(moving.headline, /^Sending/, 'control: with a file still moving, it is sending');
  assert.match(moving.detail, /1 paused/);
});
