import { test } from 'node:test';
import assert from 'node:assert/strict';
const { transferQueueRows } = require('./transferQueue.ts');
const { sendBatchCreate, sendBatchOnStarted, sendBatchOnAgreed, sendBatchCanMove, sendBatchMoveQueued, sendBatchCancelItem } = require('./sendBatch.ts');

/**
 * B10, Module B1: the Transfers list offers Move up / Move down on a **waiting** send only, and the
 * list asks the reducer's own `sendBatchCanMove` rather than restating the rule — so a button is drawn
 * exactly where a press would move something. Batches are moved by the real reducers.
 */

const status = (item: { phase: string; name: string }) => ({ text: `${item.name}: ${item.phase}`, tone: 'live' });

function three() {
  let b = sendBatchCreate(
    [
      { source: '/m/a.bin', name: 'a.bin', size: 100 },
      { source: '/m/b.bin', name: 'b.bin', size: 100 },
      { source: '/m/c.bin', name: 'c.bin', size: 100 },
      { source: '/m/d.bin', name: 'd.bin', size: 100 },
    ],
    'Galaxy',
    'Pictures',
  );
  return sendBatchOnAgreed(sendBatchOnStarted(b, '/m/a.bin'), '/m/a.bin', 't-a', 'a.bin');
}

function rowsOf(b: { items: unknown[] }) {
  return transferQueueRows({
    sends: b.items,
    sendStatus: status,
    copies: [],
    paused: [],
    ended: [],
    canMove: (source: string, delta: -1 | 1) => sendBatchCanMove(b, source, delta),
  }).rows;
}

type Row = { name: string; state: string; move: null | { up: boolean; down: boolean; upLabel: string; downLabel: string } };

test('B1: only waiting sends carry a move; the one sending does not', () => {
  const rows: Row[] = rowsOf(three());
  assert.deepEqual(
    rows.map((r) => [r.name, r.state, r.move && [r.move.up, r.move.down]]),
    [
      ['a.bin', 'moving', null],
      ['b.bin', 'waiting', [false, true]],
      ['c.bin', 'waiting', [true, true]],
      ['d.bin', 'waiting', [true, false]],
    ],
  );
});

test('B1: the first waiting file cannot move up past the one already sending', () => {
  const b = three();
  const row = (rowsOf(b) as Row[]).find((r) => r.name === 'b.bin')!;
  assert.equal(row.move!.up, false);
  assert.equal(sendBatchMoveQueued(b, '/m/b.bin', -1), b, 'and the reducer agrees: nothing moves');
});

test('B1: the labels name the file and say what moving does', () => {
  const row = (rowsOf(three()) as Row[]).find((r) => r.name === 'c.bin')!;
  assert.match(row.move!.upLabel, /^Move c\.bin up/);
  assert.match(row.move!.upLabel, /sent sooner/);
  assert.match(row.move!.downLabel, /^Move c\.bin down/);
  assert.match(row.move!.downLabel, /sent later/);
});

test('B1: after a move the list shows the new order, and the buttons follow it', () => {
  const b = sendBatchMoveQueued(three(), '/m/d.bin', -1);
  const rows: Row[] = rowsOf(b);
  assert.deepEqual(rows.map((r) => r.name), ['a.bin', 'b.bin', 'd.bin', 'c.bin']);
  assert.deepEqual(rows.find((r) => r.name === 'c.bin')!.move, { ...rows.find((r) => r.name === 'c.bin')!.move!, up: true, down: false });
});

test('B1: a cancelled waiting file carries no move', () => {
  const b = sendBatchCancelItem(three(), '/m/c.bin');
  const rows: Row[] = rowsOf(b);
  const c = rows.find((r) => r.name === 'c.bin')!;
  assert.equal(c.move, null);
  assert.deepEqual(rows.find((r) => r.name === 'b.bin')!.move!.down, true, 'b can still move down, past the cancelled c, to d');
});

test('B1: with no canMove (a caller that has no batch) no row carries a move', () => {
  const b = three();
  const rows: Row[] = transferQueueRows({ sends: b.items, sendStatus: status, copies: [], paused: [], ended: [] }).rows;
  assert.ok(rows.every((r) => r.move === null));
});
