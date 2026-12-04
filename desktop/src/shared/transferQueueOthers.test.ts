import { test } from 'node:test';
import assert from 'node:assert/strict';
const { transferQueueRows, TRANSFERS_EMPTY } = require('./transferQueue.ts');

/**
 * B10, Module B3: Photos' Save to Mac and phone→Mac shares appear in the Transfers list as **read-only**
 * rows. Neither has a Cancel the list could call — a Photos save has none at all, and a share's lives in
 * the receive window, the one surface allowed to decide about an offer — so these rows carry no button.
 * Their words come from their own panes; the list adds only which pane each belongs to.
 */

const status = (item: { phase: string; name: string }) => ({ text: `${item.name}: ${item.phase}`, tone: 'live' });
const base = { sends: [], sendStatus: status, copies: [], paused: [], ended: [] };
type Row = { key: string; name: string; state: string; direction: string; origin: string; cancel: string | null; pause: unknown; move: unknown; text: string; bar: unknown };

const photo = { key: 'm-77', origin: 'photos', name: 'IMG_0042.HEIC', waiting: false, text: 'Saving: 1 MB of 4 MB (25%)', tone: 'live', bar: { value: 1, max: 4 } };
const share = { key: 'o-1', origin: 'share', name: 'boarding-pass.pdf', waiting: true, text: 'Wants to send you a file', tone: 'neutral', bar: null };

test('B3: a Photos save and a share are rows of their own, to this Mac, each saying which pane it belongs to', () => {
  const q = transferQueueRows({ ...base, others: [photo, share] });
  assert.equal(q.empty, null);
  const rows: Row[] = q.rows;
  assert.deepEqual(rows.map((r) => [r.name, r.direction, r.origin, r.state]), [
    ['IMG_0042.HEIC', 'to-mac', 'photos', 'moving'],
    ['boarding-pass.pdf', 'to-mac', 'share', 'waiting'],
  ]);
  assert.equal(rows[0]!.text, 'Saving: 1 MB of 4 MB (25%)', 'the words are the pane’s own');
  assert.deepEqual(rows[0]!.bar, { value: 1, max: 4 });
  assert.notEqual(rows[0]!.key, rows[1]!.key);
});

test('B3: these rows are read-only — no Cancel, no Pause, no Move', () => {
  const rows: Row[] = transferQueueRows({ ...base, others: [photo, share] }).rows;
  for (const r of rows) {
    assert.equal(r.cancel, null, `${r.name}: no Cancel exists for it here`);
    assert.equal(r.pause, null);
    assert.equal(r.move, null);
  }
});

test('B3: the Files pane’s own rows say they are from Files, and keys never collide across panes', () => {
  const q = transferQueueRows({
    ...base,
    copies: [{ key: 'm-77', name: 'clip.mp4', transferId: 't', cancelRequested: false, text: 'x', bar: null }],
    others: [photo],
  });
  const rows: Row[] = q.rows;
  assert.equal(rows.find((r) => r.name === 'clip.mp4')!.origin, 'files');
  assert.equal(new Set(rows.map((r) => r.key)).size, 2, 'same pane-local key, two rows');
});

test('B3: with nothing else moving, the list is empty — and absent others change nothing', () => {
  assert.equal(transferQueueRows({ ...base, others: [] }).empty, TRANSFERS_EMPTY);
  assert.equal(transferQueueRows(base).empty, TRANSFERS_EMPTY);
});
