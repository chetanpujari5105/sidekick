import { test } from 'node:test';
import assert from 'node:assert/strict';
const {
  sendBatchCreate,
  sendBatchOnStarted,
  sendBatchOnAgreed,
  sendBatchOnWriteFinished,
  sendBatchOnDone,
  sendBatchNext,
  sendBatchStop,
  sendBatchCancelItem,
  sendBatchMoveQueued,
  sendBatchCanMove,
} = require('./sendBatch.ts');

/**
 * B10, Module B1: the person moves a **waiting** send (phase `queued`) up or down. Order is the batch's
 * array order, which is what [sendBatchNext] starts from, so moving is the only thing that changes.
 *
 * A file that has started — being checked, written, confirmed, held for a reconnect, or settled — keeps
 * its place, and a waiting file moves past **waiting files only**: it never jumps ahead of one that is
 * already moving, because that one is not waiting for its turn any more.
 */

const MB = 1024 * 1024;
type Item = { source: string; name: string; phase: string };

function batchOf(names: string[]) {
  return sendBatchCreate(names.map((name) => ({ source: `/m/${name}`, name, size: MB })), 'Galaxy', 'Pictures');
}
const order = (b: { items: Item[] }) => b.items.map((i) => i.name);
const src = (name: string) => `/m/${name}`;

/** Start [name] the way the pane does: started, agreed, written. */
function startAndWrite(b: unknown, name: string) {
  let x = sendBatchOnStarted(b, src(name));
  x = sendBatchOnAgreed(x, src(name), `t-${name}`, name, 0);
  return sendBatchOnWriteFinished(x, src(name), { ok: true });
}

test('B1: moving a waiting file up puts it ahead of the waiting file above it, and it starts first', () => {
  const b = batchOf(['a.jpg', 'b.jpg', 'c.jpg']);
  const moved = sendBatchMoveQueued(b, src('c.jpg'), -1);
  assert.deepEqual(order(moved), ['a.jpg', 'c.jpg', 'b.jpg']);
  const twice = sendBatchMoveQueued(moved, src('c.jpg'), -1);
  assert.deepEqual(order(twice), ['c.jpg', 'a.jpg', 'b.jpg']);
  assert.equal(sendBatchNext(twice)?.name, 'c.jpg', 'the batch starts what is now first');
});

test('B1: moving a waiting file down puts it behind the next waiting file', () => {
  const b = batchOf(['a.jpg', 'b.jpg', 'c.jpg']);
  assert.deepEqual(order(sendBatchMoveQueued(b, src('a.jpg'), 1)), ['b.jpg', 'a.jpg', 'c.jpg']);
});

test('B1: a waiting file never jumps ahead of a file that has started — it moves past waiting files only', () => {
  let b = batchOf(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
  b = startAndWrite(b, 'a.jpg'); // a: confirming
  b = sendBatchOnStarted(b, src('b.jpg')); // b: sending (being checked)
  assert.equal(sendBatchMoveQueued(b, src('c.jpg'), -1), b, 'c is the first waiting file: no move, the same batch');
  assert.equal(sendBatchCanMove(b, src('c.jpg'), -1), false);
  const moved = sendBatchMoveQueued(b, src('d.jpg'), -1);
  assert.deepEqual(order(moved), ['a.jpg', 'b.jpg', 'd.jpg', 'c.jpg'], 'started files keep their places');
});

test('B1: a waiting file skips over a started one between two waiting ones, which stays where it is', () => {
  let b = batchOf(['a.jpg', 'b.jpg', 'c.jpg']);
  b = sendBatchOnStarted(b, src('b.jpg')); // b started out of order is not possible via next, but the shape is legal
  const moved = sendBatchMoveQueued(b, src('c.jpg'), -1);
  assert.deepEqual(order(moved), ['c.jpg', 'b.jpg', 'a.jpg'], 'c and a swap; b keeps index 1');
  assert.equal(moved.items[1].phase, 'sending');
});

test('B1: a file that has started, settled, been cancelled or is held cannot be moved', () => {
  let b = batchOf(['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg']);
  b = startAndWrite(b, 'a.jpg');
  b = sendBatchOnDone(b, { transferId: 't-a.jpg', ok: true, verified: true }); // a: arrived
  b = sendBatchOnStarted(b, src('b.jpg')); // b: sending
  b = sendBatchCancelItem(b, src('d.jpg')); // d: cancelled
  for (const name of ['a.jpg', 'b.jpg', 'd.jpg']) {
    for (const delta of [-1, 1]) {
      assert.equal(sendBatchMoveQueued(b, src(name), delta), b, `${name} ${delta}`);
      assert.equal(sendBatchCanMove(b, src(name), delta), false, `${name} ${delta}`);
    }
  }
});

test('B1: at either end of the waiting files, and for an unknown file, the same batch comes back', () => {
  const b = batchOf(['a.jpg', 'b.jpg']);
  assert.equal(sendBatchMoveQueued(b, src('a.jpg'), -1), b);
  assert.equal(sendBatchMoveQueued(b, src('b.jpg'), 1), b);
  assert.equal(sendBatchMoveQueued(b, '/m/nope.jpg', 1), b);
  assert.equal(sendBatchCanMove(b, src('a.jpg'), 1), true, 'control: a can move down');
  assert.equal(sendBatchCanMove(b, src('b.jpg'), -1), true, 'control: b can move up');
});

test('B1: a stopped batch is not reordered — nothing in it will start', () => {
  const b = sendBatchStop(batchOf(['a.jpg', 'b.jpg']));
  assert.equal(sendBatchMoveQueued(b, src('b.jpg'), -1), b);
  assert.equal(sendBatchCanMove(b, src('b.jpg'), -1), false);
});

test('B1: the same-name rule holds after an unrelated move — the earlier of the pair still starts first, the other waits', () => {
  // Two files that could land under one name on the phone: the earlier must have its verdict first.
  const b = sendBatchCreate(
    [
      { source: '/m/one/IMG.jpg', name: 'IMG.jpg', size: MB },
      { source: '/m/two/img.JPG', name: 'img.JPG', size: MB },
      { source: '/m/c.jpg', name: 'c.jpg', size: MB },
    ],
    'Galaxy',
    'Pictures',
  );
  const moved = sendBatchMoveQueued(b, '/m/c.jpg', -1);
  assert.deepEqual(moved.items.map((i: Item) => i.name), ['IMG.jpg', 'c.jpg', 'img.JPG'], 'control: the move happened');
  assert.equal(sendBatchNext(moved)?.source, '/m/one/IMG.jpg');
  const started = sendBatchOnStarted(moved, '/m/one/IMG.jpg');
  assert.equal(sendBatchNext(started)?.source, '/m/c.jpg', 'c starts beside it');
  const both = sendBatchOnStarted(started, '/m/c.jpg');
  assert.equal(sendBatchNext(both), null, 'img.JPG waits for IMG.jpg, as it did before the move');
});

test('B1: moving changes nothing but the order — every item is the same object, only its index moves', () => {
  const b = batchOf(['a.jpg', 'b.jpg', 'c.jpg']);
  const moved = sendBatchMoveQueued(b, src('b.jpg'), 1);
  assert.notEqual(moved, b);
  assert.equal(moved.items[2], b.items[1]);
  assert.equal(moved.items[1], b.items[2]);
  assert.equal(moved.items[0], b.items[0]);
  assert.equal(b.items[1].name, 'b.jpg', 'the old batch is not mutated');
});

test('B1: two waiting files that could land on one name never swap — the move would decide which gets the plain name', () => {
  const { sendNameKey } = require('./sendBatch.ts');
  let b = sendBatchCreate(
    [
      { source: '/m/x/IMG_1.jpg', name: 'IMG_1.jpg', size: 10 },
      { source: '/m/y/img_1.JPG', name: 'img_1.JPG', size: 10 },
      { source: '/m/z/c.jpg', name: 'c.jpg', size: 10 },
    ],
    'Galaxy',
    'Pictures',
  );
  assert.equal(sendNameKey('IMG_1.jpg'), sendNameKey('img_1.JPG'), 'control: the two share a name key');
  assert.equal(sendBatchCanMove(b, '/m/y/img_1.JPG', -1), false);
  assert.equal(sendBatchMoveQueued(b, '/m/y/img_1.JPG', -1), b);
  assert.equal(sendBatchCanMove(b, '/m/x/IMG_1.jpg', 1), false);
  assert.equal(sendBatchCanMove(b, '/m/z/c.jpg', -1), true, 'control: a file with another name still moves up past img_1');
  b = sendBatchMoveQueued(b, '/m/z/c.jpg', -1);
  assert.deepEqual(b.items.map((i: { name: string }) => i.name), ['IMG_1.jpg', 'c.jpg', 'img_1.JPG']);
});
