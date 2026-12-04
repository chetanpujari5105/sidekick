import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/**
 * Defect 234 (2026-11-11, SM-S938B): small and medium sends on a fast link ended with nothing useful.
 * A finished send said *finished too quickly to measure a speed* whenever no mid-flight reading had been
 * taken — whatever the file's size or how long it took — and nothing at all when one had. (The sizes
 * below are worked examples, not hardware readings.)
 *
 * The rule now, from the phone's own `fs.transfer.done`: under a second says the "too quickly" line;
 * a second or more says **averaged X MB/s**; a push that resumed from a kept partial says nothing,
 * because its `bytes` count the whole file and its `elapsedMs` only this attempt.
 */
const require_ = createRequire(import.meta.url);
type Pace = { bytesPerSecond: number | null; etaSeconds: number | null; everMeasured: boolean };
type Finished = { bytes: number; elapsedMs: number | null; startOffset: number };
const pace = require_('./transferPace.ts') as {
  PACE_NONE: Pace;
  PACE_TOO_QUICK: string;
  paceFinishedText: (p: Pace, finished?: Finished) => string | null;
};
const MB = 1024 * 1024;
const measured: Pace = { bytesPerSecond: 80 * MB, etaSeconds: 1, everMeasured: true };

test('234 - a send that took a second or more ends with its average speed', () => {
  assert.equal(pace.paceFinishedText(measured, { bytes: 150 * MB, elapsedMs: 2_000, startOffset: 0 }), 'averaged 75 MB/s');
  assert.equal(pace.paceFinishedText(pace.PACE_NONE, { bytes: 40 * MB, elapsedMs: 1_000, startOffset: 0 }), 'averaged 40 MB/s');
});

test('234 - a send that took under a second says it was too quick, even if one reading was taken', () => {
  assert.equal(pace.paceFinishedText(measured, { bytes: 40 * MB, elapsedMs: 600, startOffset: 0 }), pace.PACE_TOO_QUICK);
});

test('234 - a send resumed from a kept partial gives no average — its bytes are not this attempt’s', () => {
  const text = pace.paceFinishedText(measured, { bytes: 400 * MB, elapsedMs: 3_000, startOffset: 160 * MB });
  assert.equal(text, null);
});

test('234 - control: with no elapsed time from the phone, the old rule holds', () => {
  assert.equal(pace.paceFinishedText(pace.PACE_NONE, { bytes: 10, elapsedMs: null, startOffset: 0 }), pace.PACE_TOO_QUICK);
  assert.equal(pace.paceFinishedText(measured, { bytes: 10, elapsedMs: null, startOffset: 0 }), null);
  assert.equal(pace.paceFinishedText(pace.PACE_NONE), pace.PACE_TOO_QUICK);
});
