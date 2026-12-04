import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LinkHistory,
  LINK_HISTORY_WINDOW_MS,
  LINK_HISTORY_MAX_EVENTS,
  LINK_HISTORY_MAX_SAMPLES,
  LINK_HISTORY_FRESH_MS,
} from './linkHistory';

/**
 * Roadmap row 1, as ruled in B7: a session-only history of the link on the Mac — latency, drops and
 * reconnects over the last 30 minutes, in memory, cleared on quit, counts and timings only.
 *
 * Every test drives the **transition** through `observe`, the same call main makes on every status,
 * rather than constructing a history by hand: what this feature gets wrong, if anything, is *when*
 * a line is written, and that lives in the write.
 */

const T0 = 1_800_000_000_000;
const MIN = 60_000;

function kinds(h: LinkHistory, now: number) {
  return h.snapshot(now).events.map((e) => e.kind);
}

test('row 1: a first connect, a drop and the reconnect after it are three lines, newest first, with the time down', () => {
  const h = new LinkHistory(T0);
  h.observe('connecting', T0 + 1_000, null);
  h.observe('connected', T0 + 2_000, null);
  h.observe('reconnecting', T0 + 10_000, null);
  h.observe('connecting', T0 + 12_000, null);
  h.observe('connected', T0 + 18_000, null);
  const snap = h.snapshot(T0 + 20_000);
  assert.deepEqual(
    snap.events.map((e) => [e.kind, e.atMs, e.downMs]),
    [
      ['reconnected', T0 + 18_000, 8_000],
      ['dropped', T0 + 10_000, undefined],
      ['connected', T0 + 2_000, undefined],
    ],
  );
  assert.equal(snap.drops, 1);
  assert.equal(snap.reconnects, 1);
});

test('row 1: a disconnect this Mac asked for is not a drop, and the connect after it is not a reconnect', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 1_000, null);
  h.observe('idle', T0 + 5_000, 'user');
  h.observe('connected', T0 + 9_000, null);
  assert.deepEqual(kinds(h, T0 + 10_000), ['connected', 'disconnected', 'connected']);
  const snap = h.snapshot(T0 + 10_000);
  assert.equal(snap.drops, 0);
  assert.equal(snap.reconnects, 0);
});

test('row 1: the app quitting writes nothing — the history is about to be gone with it', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 1_000, null);
  h.observe('idle', T0 + 5_000, 'quit');
  assert.deepEqual(kinds(h, T0 + 6_000), ['connected']);
});

test('row 1: ticks within one phase, and a retry loop that never connects, add no lines', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 1_000, null);
  for (let i = 0; i < 20; i += 1) h.observe('connected', T0 + 2_000 + i * 5_000, null);
  h.observe('reconnecting', T0 + 200_000, null);
  for (let i = 0; i < 10; i += 1) {
    h.observe('connecting', T0 + 201_000 + i * 4_000, null);
    h.observe('reconnecting', T0 + 203_000 + i * 4_000, null);
  }
  assert.deepEqual(kinds(h, T0 + 300_000), ['dropped', 'connected']);
});

test('row 1: latency is a per-minute trend over the window — median and highest, and an empty minute is null, not 0', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0, null);
  // Minute 0: 10, 12, 50 ms. Minute 1: nothing (say, disconnected). Minute 2: 20 ms.
  h.latency(10, T0 + 5_000);
  h.latency(12, T0 + 10_000);
  h.latency(50, T0 + 15_000);
  h.latency(20, T0 + 2 * MIN + 5_000);
  const snap = h.snapshot(T0 + 3 * MIN - 1);
  assert.equal(snap.buckets.length, 30);
  const last3 = snap.buckets.slice(-3);
  assert.deepEqual(last3.map((b) => [b.count, b.medianMs, b.maxMs]), [
    [3, 12, 50],
    [0, null, null],
    [1, 20, 20],
  ]);
  // Before the app opened is not "no reading", it is outside the window: those minutes say so.
  assert.equal(snap.buckets[0]!.beforeOpen, true);
  assert.equal(last3[1]!.beforeOpen, false);
  assert.deepEqual([snap.latestMs, snap.medianMs, snap.maxMs, snap.samples], [20, 16, 50, 4]);
});

test('row 1: anything older than 30 minutes leaves the history — lines and readings both', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 1_000, null);
  h.latency(99, T0 + 2_000);
  h.observe('reconnecting', T0 + 3_000, null);
  h.observe('connected', T0 + 4_000, null);
  h.latency(7, T0 + 31 * MIN);
  const snap = h.snapshot(T0 + 1_000 + LINK_HISTORY_WINDOW_MS + 5_000);
  assert.deepEqual(snap.events, [], 'all three lines are older than the window');
  assert.deepEqual([snap.samples, snap.maxMs], [1, 7], 'the 99 ms reading went with them');
  assert.equal(snap.drops, 0);
});

test('row 1: the window starts when the app opened, until the app has been open 30 minutes', () => {
  const h = new LinkHistory(T0);
  assert.equal(h.snapshot(T0 + 12 * MIN).windowStartMs, T0);
  assert.equal(h.snapshot(T0 + 45 * MIN).windowStartMs, T0 + 45 * MIN - LINK_HISTORY_WINDOW_MS);
});

test('row 1: what the history holds is counts and timings — no address, name or sentence can be in it', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0 + 1_000, null);
  h.latency(12, T0 + 2_000);
  h.observe('reconnecting', T0 + 3_000, null);
  h.observe('connected', T0 + 4_000, null);
  h.observe('idle', T0 + 4_500, 'user');
  const snap = h.snapshot(T0 + 5_000);
  // Every kind is present, so a field riding on any of them is walked (mutation M9 hid on the one
  // kind this fixture first left out).
  assert.deepEqual(new Set(snap.events.map((e) => e.kind)), new Set(['connected', 'dropped', 'reconnected', 'disconnected']));
  // Every string in the snapshot is one of the closed set of event kinds; everything else is a number,
  // a boolean or null.
  const strings: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === 'string') strings.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  walk(snap);
  assert.ok(strings.length > 0, 'control: the kinds were found');
  assert.ok(strings.every((s) => ['connected', 'dropped', 'reconnected', 'disconnected'].includes(s)), strings.join());
});

test('row 1: the memory bounds are reported, never silent', () => {
  const h = new LinkHistory(T0);
  for (let i = 0; i < LINK_HISTORY_MAX_EVENTS + 4; i += 1) {
    h.observe(i % 2 === 0 ? 'connected' : 'reconnecting', T0 + i * 100, null);
  }
  for (let i = 0; i < LINK_HISTORY_MAX_SAMPLES + 3; i += 1) h.latency(5, T0 + i);
  const snap = h.snapshot(T0 + 60_000);
  assert.equal(snap.events.length, LINK_HISTORY_MAX_EVENTS);
  assert.equal(snap.eventsCapped, 4);
  assert.equal(snap.samples, LINK_HISTORY_MAX_SAMPLES);
  assert.equal(snap.samplesCapped, 3);
});

test('row 1 (review): "now" only while connected and the reading is fresh — after a drop it is the last reading, with its age', () => {
  const h = new LinkHistory(T0);
  h.observe('connected', T0, null);
  h.latency(11, T0 + 5_000);
  let snap = h.snapshot(T0 + 6_000);
  assert.equal(snap.latestCurrent, true);
  assert.equal(snap.latestAtMs, T0 + 5_000);
  // The socket closes a second after the last pong: the reading is young and still not "now".
  h.observe('reconnecting', T0 + 6_500, null);
  snap = h.snapshot(T0 + 7_000);
  assert.equal(snap.latestCurrent, false);
  // Connected, but the last pong is older than the heartbeat's dead interval: not "now" either.
  const quiet = new LinkHistory(T0);
  quiet.observe('connected', T0, null);
  quiet.latency(9, T0 + 1_000);
  assert.equal(quiet.snapshot(T0 + 1_000 + LINK_HISTORY_FRESH_MS).latestCurrent, true);
  assert.equal(quiet.snapshot(T0 + 1_001 + LINK_HISTORY_FRESH_MS).latestCurrent, false);
});

test('row 1 (review): an hour and a half with nobody reading still holds 30 minutes and reports nothing discarded', () => {
  // Pruning used to happen only in snapshot(), which runs only while the pane is open. Fed for 90
  // minutes with no snapshot, the cap kicked in after an hour and stamped each discard with *now* —
  // so the pane, once opened, said hundreds of readings "in this window were not kept".
  const h = new LinkHistory(T0);
  h.observe('connected', T0, null);
  let last = T0;
  for (let i = 0; i < 1080; i += 1) {
    last = T0 + i * 5_000;
    h.latency(10, last);
  }
  const snap = h.snapshot(last);
  assert.equal(snap.samples, 361, 'the window holds its 30 minutes of readings at one per 5 s, both ends inclusive');
  assert.equal(snap.samplesCapped, 0, 'nothing inside the window was discarded');
});

test('row 1 (review): a discarded reading is counted at its own time, so it leaves the count when it would have left the window', () => {
  // 730 readings in under a second overflow the cap by 10. Those 10 were taken at T0+0…9 ms; the push
  // that discarded them happened at T0+720…729 ms. Half an hour later the window starts at T0+500 ms:
  // the readings that were discarded are older than the window, so nothing *in* it was lost.
  const h = new LinkHistory(T0);
  for (let i = 0; i < LINK_HISTORY_MAX_SAMPLES + 10; i += 1) h.latency(5, T0 + i);
  assert.equal(h.snapshot(T0 + 1_000).samplesCapped, 10, 'control: the cap did discard 10');
  const later = h.snapshot(T0 + LINK_HISTORY_WINDOW_MS + 500);
  assert.equal(later.samplesCapped, 0);
  assert.equal(later.samples, LINK_HISTORY_MAX_SAMPLES + 10 - 500);
});

test('row 1 (review): the same for lines — a discarded line is counted at its own time', () => {
  const h = new LinkHistory(T0);
  // 510 edges, one per ms: 10 over the cap, the oldest 10 at T0+0…9.
  for (let i = 0; i < LINK_HISTORY_MAX_EVENTS + 10; i += 1) h.observe(i % 2 === 0 ? 'connected' : 'reconnecting', T0 + i, null);
  assert.equal(h.snapshot(T0 + 1_000).eventsCapped, 10, 'control: the cap did discard 10');
  assert.equal(h.snapshot(T0 + LINK_HISTORY_WINDOW_MS + 300).eventsCapped, 0);
});
