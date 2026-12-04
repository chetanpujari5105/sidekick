import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/**
 * Defect 233 (2026-11-11, SM-S938B, variant B): the send card froze at **"86 MB/s · about 3 s left"**
 * for ~19 s while no byte moved, read *86 MB/s* for 2.3 s beside an island reading *Reconnecting*,
 * and after the resume jumped to **"about 49 s left"** — the phone's rate is an average since its
 * push began, and after a resume that includes reading back the kept partial before the first byte.
 *
 * The rule now: the Mac measures the speed from the phone's own byte counts over the last few seconds,
 * says nothing until it has a second of them, and says **Waiting…** when no byte has moved for
 * [PACE_STALL_MS] or the link is not up.
 */
const require_ = createRequire(import.meta.url);
type Pace = { bytesPerSecond: number | null; etaSeconds: number | null; everMeasured: boolean };
type Ev = { bytes: number; total: number; bytesPerSecond?: unknown; verifying?: boolean; atMs?: number };
const pace = require_('./transferPace.ts') as {
  PACE_NONE: Pace;
  PACE_WAITING: string;
  PACE_STALL_MS: number;
  paceAfterProgress: (prev: Pace, e: Ev) => Pace;
  paceText: (p: Pace, finished: boolean, nowMs?: number, linkUp?: boolean) => string | null;
};
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const sb = require_('./sendBatch.ts') as any;

const MB = 1024 * 1024;
const TOTAL = 400 * MB;

/** Events every 250 ms at [rateMBs], from [fromBytes] at [fromMs], each claiming the phone's [phoneMBs]. */
function run(prev: Pace, fromMs: number, fromBytes: number, count: number, rateMBs: number, phoneMBs: number): Pace {
  let p = prev;
  for (let k = 1; k <= count; k++) {
    p = pace.paceAfterProgress(p, {
      bytes: fromBytes + Math.round((rateMBs * MB * 250 * k) / 1000),
      total: TOTAL,
      bytesPerSecond: phoneMBs * MB,
      atMs: fromMs + 250 * k,
    });
  }
  return p;
}

test('233 - no byte moving for the stall window says Waiting…, not the last speed', () => {
  const moving = run(pace.PACE_NONE, 0, 0, 12, 86, 86); // 3 s at 86 MB/s, last event at 3,000 ms
  assert.match(pace.paceText(moving, false, 3_100) ?? '', /MB\/s/, 'control: while moving it reads a speed');
  const stalledAt = 3_000 + pace.PACE_STALL_MS;
  assert.equal(pace.paceText(moving, false, stalledAt), pace.PACE_WAITING);
  assert.doesNotMatch(pace.paceText(moving, false, stalledAt) ?? '', /MB\/s|left/);
});

test('233 - a link that is not up says Waiting…, whatever the last reading was', () => {
  const moving = run(pace.PACE_NONE, 0, 0, 12, 86, 86);
  assert.equal(pace.paceText(moving, false, 3_100, false), pace.PACE_WAITING);
});

test('233 - after a resume the time left comes from the bytes moving now, not the phone’s depressed average', () => {
  // Before the drop: 86 MB/s up to 160 MB. Then 19 s of nothing, then the resumed push at 86 MB/s
  // while the phone's own figure — diluted by reading back the partial — says 15 MB/s.
  const before = run(pace.PACE_NONE, 0, 0, 8, 86, 86);
  const resumeAt = 2_000 + 19_000;
  const after = run(before, resumeAt, 160 * MB, 6, 86, 15); // 1.5 s of the resumed push
  const left = TOTAL - (160 * MB + Math.round(86 * MB * 1.5));
  const honest = Math.ceil(left / (86 * MB));
  assert.ok(after.etaSeconds !== null, 'a second of moving bytes is a reading');
  assert.ok(
    Math.abs(after.etaSeconds! - honest) <= 1,
    `time left ${after.etaSeconds} s, where the bytes moving now say about ${honest} s`,
  );
});

test('233 - right after a resume there is no figure until a second of bytes has moved', () => {
  const before = run(pace.PACE_NONE, 0, 0, 8, 86, 86);
  const first = run(before, 21_000, 160 * MB, 1, 86, 15); // one event, 250 ms of new bytes
  assert.equal(first.bytesPerSecond, null);
  assert.equal(pace.paceText(first, false, 21_300), null, 'nothing true to say yet — the bar stands alone');
});

test('233 - control: a steady transfer reads its speed and time left', () => {
  const p = run(pace.PACE_NONE, 0, 0, 8, 50, 50);
  assert.ok(p.bytesPerSecond !== null && Math.abs(p.bytesPerSecond - 50 * MB) < MB, `speed ${p.bytesPerSecond}`);
  assert.match(pace.paceText(p, false, 2_100) ?? '', /^50 MB\/s · about \d+ s left$/);
});

test('233 - the batch line says Waiting… too when its only file has stalled', () => {
  let b = sb.sendBatchCreate([{ source: '/tmp/h.bin', name: 'h.bin', size: TOTAL }], 'Samsung SM-S938B', 'Received files');
  b = sb.sendBatchOnAgreed(b, '/tmp/h.bin', 't-1', 'h.bin');
  for (let k = 1; k <= 12; k++) b = sb.sendBatchOnProgress(b, 't-1', Math.round(86 * MB * 0.25 * k), 86 * MB, 250 * k);
  assert.match(sb.sendBatchSummary(b, 3_100).pace ?? '', /MB\/s/, 'control: moving, it reads a speed');
  assert.equal(sb.sendBatchSummary(b, 3_000 + pace.PACE_STALL_MS).pace, pace.PACE_WAITING);
  assert.equal(sb.sendBatchSummary(b, 3_100, false).pace, pace.PACE_WAITING, 'a link that is not up');
});
