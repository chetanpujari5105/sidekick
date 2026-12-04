import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

/**
 * Roadmap item 14: recording the mirror on the Mac. The rules that decide what a recording is —
 * its container, its two caps, the room it needs and the sentences it ends with — in one home.
 */

const require_ = createRequire(import.meta.url);
type Ended = 'person' | 'length' | 'size' | 'session' | 'quit';
const rec = require_('./mirrorRecording.ts') as {
  RECORDING_MAX_MS: number;
  RECORDING_MAX_BYTES: number;
  RECORDING_BITS_PER_SECOND: number;
  RECORDING_DISK_FLOOR_BYTES: number;
  RECORDING_LIMITS: readonly string[];
  recordingType: (isSupported: (mime: string) => boolean) => { mime: string; ext: string } | null;
  recordingExtAllowed: (ext: unknown) => boolean;
  recordingCapReached: (progress: { elapsedMs: number; bytes: number }) => 'length' | 'size' | null;
  recordingHasRoom: (freeBytes: number) => boolean;
  recordingDurationText: (ms: number) => string;
  recordingSavedSentence: (saved: { path: string; durationMs: number; bytes: number; ended: Ended }) => string;
};

const MiB = 1024 * 1024;

test('the container is the first the recorder supports, MP4 before WebM, because QuickTime does not open WebM', () => {
  assert.deepEqual(rec.recordingType(() => true), { mime: 'video/mp4;codecs=avc1', ext: 'mp4' });
  assert.deepEqual(rec.recordingType((m) => m.startsWith('video/webm')), { mime: 'video/webm;codecs=vp9', ext: 'webm' });
  assert.deepEqual(rec.recordingType((m) => m === 'video/webm'), { mime: 'video/webm', ext: 'webm' });
  // Nothing supported is a refusal, never a guess at a type the recorder will then reject.
  assert.equal(rec.recordingType(() => false), null);
});

test('only the two extensions the type list can produce may name a file', () => {
  assert.equal(rec.recordingExtAllowed('mp4'), true);
  assert.equal(rec.recordingExtAllowed('webm'), true);
  for (const bad of ['mov', '../x', 'mp4/../../x', '', 4, null, undefined]) {
    assert.equal(rec.recordingExtAllowed(bad), false, String(bad));
  }
});

test('a recording stops at five minutes or at its byte cap, whichever comes first', () => {
  assert.equal(rec.RECORDING_MAX_MS, 5 * 60_000);
  assert.equal(rec.recordingCapReached({ elapsedMs: rec.RECORDING_MAX_MS - 1, bytes: 0 }), null);
  assert.equal(rec.recordingCapReached({ elapsedMs: rec.RECORDING_MAX_MS, bytes: 0 }), 'length');
  assert.equal(rec.recordingCapReached({ elapsedMs: 0, bytes: rec.RECORDING_MAX_BYTES - 1 }), null);
  assert.equal(rec.recordingCapReached({ elapsedMs: 0, bytes: rec.RECORDING_MAX_BYTES }), 'size');
  // Both at once: the length is what the person was told about, so it is what they are told.
  assert.equal(rec.recordingCapReached({ elapsedMs: rec.RECORDING_MAX_MS, bytes: rec.RECORDING_MAX_BYTES }), 'length');
});

test('the byte cap leaves room for five minutes at the set bitrate, so the length cap is the one people meet', () => {
  const fiveMinutes = (rec.RECORDING_BITS_PER_SECOND / 8) * (rec.RECORDING_MAX_MS / 1000);
  assert.ok(rec.RECORDING_MAX_BYTES > fiveMinutes, `${rec.RECORDING_MAX_BYTES} <= ${fiveMinutes}`);
  // And not so far above it that the byte cap stops protecting the disk.
  assert.ok(rec.RECORDING_MAX_BYTES <= 2 * fiveMinutes);
});

test('a recording starts only when a full-length one would still leave the disk above its floor', () => {
  const need = rec.RECORDING_MAX_BYTES + rec.RECORDING_DISK_FLOOR_BYTES;
  assert.equal(rec.recordingHasRoom(need), true);
  assert.equal(rec.recordingHasRoom(need - 1), false);
  assert.equal(rec.RECORDING_DISK_FLOOR_BYTES, 1024 * MiB);
  for (const bad of [NaN, -1, Infinity * -1]) assert.equal(rec.recordingHasRoom(bad), false, String(bad));
});

test('durations read the way a person says them', () => {
  assert.equal(rec.recordingDurationText(400), 'under a second');
  assert.equal(rec.recordingDurationText(12_400), '12 s');
  assert.equal(rec.recordingDurationText(60_000), '1 min');
  assert.equal(rec.recordingDurationText(65_000), '1 min 5 s');
  assert.equal(rec.recordingDurationText(300_000), '5 min');
});

test('the saved sentence says where, how long, and — when the person did not stop it — why it stopped', () => {
  const base = { path: '/Users/x/Movies/Sidekick recording.mp4', durationMs: 12_000, bytes: 3 * MiB };
  const byPerson = rec.recordingSavedSentence({ ...base, ended: 'person' });
  assert.equal(byPerson, 'Saved a 12 s recording (3.0 MB) to /Users/x/Movies/Sidekick recording.mp4.');
  // Every other ending names its cause, and no two causes share a sentence.
  const others = (['length', 'size', 'session', 'quit'] as Ended[]).map((ended) => rec.recordingSavedSentence({ ...base, ended }));
  for (const sentence of others) assert.ok(sentence.startsWith(byPerson.replace(/\.$/, '')), sentence);
  assert.match(others[0]!, /stopped by itself at the 5-minute limit/);
  assert.match(others[1]!, /stopped by itself at the size limit/);
  assert.match(others[2]!, /mirroring ended/);
  assert.match(others[3]!, /Sidekick was quitting/);
});

test('the standing copy states blank protected screens and no sound before anything is pressed', () => {
  const all = rec.RECORDING_LIMITS.join(' ');
  assert.match(all, /record as a blank screen/);
  assert.match(all, /no sound/i);
  assert.match(all, /5 minutes/);
  // The no-sound line gives the reason, so it does not read as a bug.
  assert.match(all, /carries no audio/);
});
