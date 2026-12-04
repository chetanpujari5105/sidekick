/*
 * Row 3, phase 2 (B13), cut (c): the clears `main.ts` runs on every status event while the link is
 * not connected.
 *
 * `main.ts`'s `link.on('status')` handler calls ten clears on **every** non-connected status — every
 * redial round, for as long as the Mac is unpaired or the phone is away — and keeps doing so on
 * purpose: a late arrival can land after the drop, and the next tick is what removes it (the comments
 * on `ClipboardClient.clear` and `PhotosClient.clear` say so). Most clears already do nothing on an
 * empty store. Two still did work every time:
 *   - `ClipboardClient.clear` told the window `clip-changed` unconditionally, and the pane answers that
 *     with two IPC round trips (`clip-history`, `clip-watching`) and a redraw of an unchanged list;
 *   - `NativeNotifier.onCleared` set the Dock badge every time, to the 0 it already showed.
 *
 * These tests reach the real `ClipboardClient` and the real `NativeNotifier` with Electron doubled.
 * They do not reach `main.ts`'s status handler, which still calls both on every tick — that is the
 * point: the clear still runs, and still removes a late arrival; it only stops announcing nothing.
 *
 * `clearPreviews`' `rmSync` is not cut. After the first tick the folder is gone, and an `rmSync` of a
 * missing folder cost about 1.1 µs here against 1.05 µs for the `existsSync` that would guard it
 * (Node v26 on this Mac, 100,000 calls each — not Electron's runtime).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const badge: number[] = [];
const shown: string[] = [];
class FakeNotification {
  constructor(private readonly options: { title: string }) {}
  on(): void {}
  show(): void { shown.push(this.options.title); }
  close(): void {}
}
const userData = mkdtempSync(join(tmpdir(), 'status-tick-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false, setBadgeCount: (n: number) => { badge.push(n); } },
  Notification: FakeNotification,
  clipboard: {
    readText: () => '', writeText: () => {}, writeBuffer: () => {}, read: () => '', has: () => false, availableFormats: () => [],
  },
};
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  return realLoad.call(this, r, ...rest);
};
const realLog = console.log;
const realWarn = console.warn;
console.log = () => {};
console.warn = () => {};
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
const { NativeNotifier } = require('./nativeNotifier') as typeof import('./nativeNotifier');
const { NotifyDecision } = require('../shared/nativeNotify') as typeof import('../shared/nativeNotify');
/* eslint-enable @typescript-eslint/no-require-imports */

/** The status ticks of an unpaired hour, roughly: 124 redial rounds (harness A), several statuses each. */
const TICKS = 500;

function clipRig() {
  let changed = 0;
  const c = new ClipboardClient(() => null, () => {}, () => { changed += 1; });
  return { c, changed: () => changed };
}

const phoneText = (text: string) => ({ kind: 'text', text, atMs: 7, source: 'phone', origin: 'selection' });

test('B13 (c): an empty clipboard history cleared on every disconnected tick tells the window nothing — 500 ticks, 0 redraws', () => {
  const r = clipRig();
  for (let i = 0; i < TICKS; i += 1) r.c.clear();
  assert.equal(r.changed(), 0, 'every tick sent clip-changed for a list that did not change');
  assert.deepEqual(r.c.entries(), []);
});

test('B13 (c): a clip that lands after the drop is still removed by the next tick, and the window is told once', () => {
  const r = clipRig();
  for (let i = 0; i < 10; i += 1) r.c.clear();
  const quiet = r.changed();
  r.c.onPush(phoneText('arrived after the drop'), 'p1');
  assert.equal(r.c.entries().length, 1, 'control: the late arrival is in the history');
  const beforeTick = r.changed();
  r.c.clear();
  // What the pane draws the moment it is told: an empty list, the same as before the cut.
  assert.deepEqual(r.c.entries(), [], 'the late arrival survived the tick');
  assert.equal(r.changed(), beforeTick + 1, 'the window was not told the list emptied');
  for (let i = 0; i < 10; i += 1) r.c.clear();
  assert.equal(r.changed(), beforeTick + 1, 'later ticks announced an unchanged list');
  assert.equal(quiet, 0);
});

/** A notification that banners: posted after the session became ready, from an unfocused window. */
function bannering(key: string, whenMs: number) {
  return {
    key, package: 'com.example', appName: 'Example', title: `t-${key}`, text: 'body', whenMs,
    ongoing: false, clearable: true, isGroupSummary: false, canReply: false, actions: [],
  };
}

test('B13 (c): the Dock badge is set when a cleared set held something, and left alone on ticks that clear nothing', () => {
  badge.length = 0;
  shown.length = 0;
  const n = new NativeNotifier(() => {}, () => false, () => {});
  const t0 = Date.now();
  n.onSessionReady(t0);
  const decision = n.consider(bannering('k1', t0 + 1_000), null);
  assert.equal(decision, NotifyDecision.NOTIFY, 'control: the notification bannered');
  assert.deepEqual(badge, [1], 'control: posting it badged the Dock');
  n.onSessionEnded();
  n.onCleared();
  // The moment the set is dropped the badge reads 0 — what a person sees is unchanged.
  assert.deepEqual(badge, [1, 0], 'the badge was not cleared with the rows');
  for (let i = 0; i < TICKS; i += 1) n.onCleared();
  assert.deepEqual(badge, [1, 0], `${badge.length - 2} Dock badge writes for ticks that cleared nothing`);
});
