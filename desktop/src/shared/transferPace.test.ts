import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require_ = createRequire(import.meta.url);
type Pace = { bytesPerSecond: number | null; etaSeconds: number | null; everMeasured: boolean };
const pace = require_('./transferPace.ts') as {
  PACE_NONE: Pace;
  PACE_TOO_QUICK: string;
  RECONNECT_HOLD_MS: number;
  paceAfterProgress: (prev: Pace, e: { bytes: number; total: number; bytesPerSecond?: unknown; verifying?: boolean }) => Pace;
  paceSpeedText: (bps: number) => string;
  paceEtaText: (s: number) => string;
  paceText: (p: Pace, finished: boolean) => string | null;
  reconnectHoldActive: (heldAtMs: number, nowMs: number) => boolean;
};
const MB = 1024 * 1024;
const mid = (bytesPerSecond?: unknown, bytes = 50 * MB, total = 200 * MB) =>
  pace.paceAfterProgress(pace.PACE_NONE, { bytes, total, bytesPerSecond });

test('an intermediate event with a rate is a reading: the phone’s speed and the time left at it', () => {
  const p = mid(10 * MB);
  assert.equal(p.bytesPerSecond, 10 * MB);
  assert.equal(p.etaSeconds, 15); // 150 MB left at 10 MB/s
  assert.equal(p.everMeasured, true);
});

test('the time left rounds up and is never zero while bytes remain', () => {
  assert.equal(mid(100 * MB, 199 * MB, 200 * MB).etaSeconds, 1);
  assert.equal(mid(MB, 200 * MB - 1, 200 * MB).etaSeconds, 1);
  assert.equal(mid(10 * MB, 50 * MB, 200 * MB + 1).etaSeconds, 16);
});

test('a rate that is absent, zero, negative or not a finite number is no reading — never a drawn zero', () => {
  for (const bad of [undefined, null, 0, -5, Number.NaN, Number.POSITIVE_INFINITY, '11534336', {}]) {
    const p = mid(bad);
    assert.equal(p.bytesPerSecond, null, String(bad));
    assert.equal(p.etaSeconds, null, String(bad));
    assert.equal(p.everMeasured, false, String(bad));
    assert.equal(pace.paceText(p, false), null, String(bad));
  }
});

test('the final event ends the reading: nothing is left to estimate', () => {
  const before = mid(10 * MB);
  const done = pace.paceAfterProgress(before, { bytes: 200 * MB, total: 200 * MB, bytesPerSecond: 10 * MB });
  assert.equal(done.bytesPerSecond, null);
  assert.equal(done.etaSeconds, null);
  assert.equal(done.everMeasured, true, 'what was measured earlier is remembered');
});

test('a small file — only the final event — never produces a reading', () => {
  const only = pace.paceAfterProgress(pace.PACE_NONE, { bytes: 40_000, total: 40_000, bytesPerSecond: 2 * MB });
  assert.deepEqual(only, pace.PACE_NONE);
  assert.equal(pace.paceText(only, true), pace.PACE_TOO_QUICK);
  assert.equal(pace.paceText(only, false), null);
});

test('the phone re-checking what already arrived is not a speed', () => {
  const p = pace.paceAfterProgress(pace.PACE_NONE, { bytes: 50 * MB, total: 200 * MB, bytesPerSecond: 10 * MB, verifying: true });
  assert.equal(p.bytesPerSecond, null);
  assert.equal(p.everMeasured, false);
});

test('an event with no reading clears the figure and keeps the memory of one', () => {
  const p = pace.paceAfterProgress(mid(10 * MB), { bytes: 60 * MB, total: 200 * MB });
  assert.equal(p.bytesPerSecond, null);
  assert.equal(p.everMeasured, true);
});

test('a total of zero has no fraction and no reading', () => {
  assert.equal(pace.paceAfterProgress(pace.PACE_NONE, { bytes: 0, total: 0, bytesPerSecond: MB }).bytesPerSecond, null);
});

test('speed units: bytes below 1024, then KB, MB and GB, one decimal below ten', () => {
  assert.equal(pace.paceSpeedText(640), '640 B/s');
  assert.equal(pace.paceSpeedText(1023), '1023 B/s');
  assert.equal(pace.paceSpeedText(1024), '1.0 KB/s');
  assert.equal(pace.paceSpeedText(850 * 1024), '850 KB/s');
  assert.equal(pace.paceSpeedText(9.94 * MB), '9.9 MB/s');
  assert.equal(pace.paceSpeedText(10 * MB), '10 MB/s');
  assert.equal(pace.paceSpeedText(11_534_336), '11 MB/s');
  assert.equal(pace.paceSpeedText(2 * 1024 * MB), '2.0 GB/s');
});

test('time left: seconds below a minute, minutes below an hour, then hours and minutes', () => {
  assert.equal(pace.paceEtaText(0.2), 'about 1 s left');
  assert.equal(pace.paceEtaText(1), 'about 1 s left');
  assert.equal(pace.paceEtaText(59), 'about 59 s left');
  assert.equal(pace.paceEtaText(60), 'about 1 min left');
  assert.equal(pace.paceEtaText(90), 'about 2 min left');
  assert.equal(pace.paceEtaText(3569), 'about 59 min left');
  assert.equal(pace.paceEtaText(3570), 'about 1 h left'); // never "60 min"
  assert.equal(pace.paceEtaText(3600), 'about 1 h left');
  assert.equal(pace.paceEtaText(3900), 'about 1 h 5 min left');
});

test('in flight with a reading: speed and time left; finished with one: nothing more to say', () => {
  assert.equal(pace.paceText(mid(10 * MB), false), '10 MB/s · about 15 s left');
  assert.equal(pace.paceText(mid(10 * MB), true), null);
});

test('the reconnect hold is five seconds: still held at 4,999 ms, over at 5,000', () => {
  assert.equal(pace.RECONNECT_HOLD_MS, 5_000);
  assert.equal(pace.reconnectHoldActive(1_000, 1_000), true);
  assert.equal(pace.reconnectHoldActive(1_000, 5_999), true);
  assert.equal(pace.reconnectHoldActive(1_000, 6_000), false);
  assert.equal(pace.reconnectHoldActive(1_000, 60_000), false);
});
