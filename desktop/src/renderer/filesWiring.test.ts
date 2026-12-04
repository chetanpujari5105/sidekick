import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FakeElement, installFakeDocument, el } from './domDouble.testkit';
import '../shared/filesRoots';
import '../shared/selection';
import '../shared/sendBatch';
import '../shared/filesListing';
import '../shared/returnRefresh';
import './icons';
import './stateBlock';
import './overflowTitle';
import './files';

/**
 * Defect 156 — **the running app's Files pane had no Pause, Resume or Cancel.**
 *
 * `renderer.ts` built the pane's bridge as an inline object literal that passed `fsPull` through and
 * not `fsPullStop`, `fsPausedPulls` or `fsCancelPaused`. The preload exposed all three and the main
 * process handled them, but the pane draws Pause and Cancel only when its bridge has `fsPullStop`,
 * and reads the paused list only through `fsPausedPulls` — so on hardware (T2, 2026-09-30 13:55) a
 * 200 MiB block pull ran with no Pause on screen. Every Files-pane test was green, because each one
 * gave the view **its own bridge double that already had the three calls** (`filesView.test.ts`'s
 * `withPullControls`): the tests were right about the view and never reached the wiring.
 *
 * So nothing here builds a bridge. The bridge and the event subscriptions come from the same two
 * functions the page calls — `filesBridgeFrom` and `wireFilesEvents` — and the only double is
 * `connect`, standing in for the preload, which is the layer that was already correct. The third
 * test holds `renderer.ts` to calling those two functions, so the tested wiring is the shipped one.
 */

const here = __dirname;
const filesSource = readFileSync(join(here, 'files.ts'), 'utf8');
const preloadSource = readFileSync(join(here, '..', 'preload.ts'), 'utf8');
const rendererSource = readFileSync(join(here, 'renderer.ts'), 'utf8');

const g = globalThis as Record<string, unknown>;
type Bridge = Record<string, (...args: unknown[]) => unknown>;
const filesBridgeFrom = g.filesBridgeFrom as (connect: unknown) => Bridge;
const wireFilesEvents = g.wireFilesEvents as (connect: unknown, view: unknown) => void;

/** Comments stripped, so a name mentioned in prose is never mistaken for a call or a use. */
const code = (source: string): string => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');

/** Every call the Files view makes on its bridge — read from the view's own code, not listed here. */
const viewCalls = [...new Set([...code(filesSource).matchAll(/this\.bridge\.([A-Za-z]+)/g)].map((m) => m[1]!))].sort();

test('156: the page\'s bridge carries every call the Files view makes, each reaching connect under its own name', () => {
  // Control: the name list really was read from the view, and includes calls known to work and the three that did not.
  for (const known of ['fsPull', 'fsRoots', 'fsPullStop', 'fsPausedPulls', 'fsCancelPaused']) {
    assert.ok(viewCalls.includes(known), `control: the view's calls include ${known} (read ${viewCalls.length}: ${viewCalls.join(', ')})`);
  }
  // Control: the preload check can tell an exposed call from an absent one.
  const exposed = (name: string) => new RegExp(`^\\s+${name}: `, 'm').test(preloadSource);
  assert.ok(exposed('fsPull') && !exposed('fsNoSuchCall'), 'control: the preload check separates present from absent');

  const calls: Array<[string, unknown[]]> = [];
  const connect = new Proxy({}, {
    get: (_t, name) => (...args: unknown[]) => { calls.push([String(name), args]); return `from connect.${String(name)}`; },
  });
  const bridge = filesBridgeFrom(connect);
  const missing = viewCalls.filter((name) => typeof bridge[name] !== 'function');
  assert.deepEqual(missing, [], `the page's bridge lacks calls the view makes: ${missing.join(', ')}`);
  for (const name of viewCalls) {
    assert.ok(exposed(name), `the preload exposes ${name} on connect`);
    calls.length = 0;
    const back = bridge[name]!({ probe: name });
    assert.equal(back, `from connect.${name}`, `${name} returns what connect returned`);
    // A call that takes nothing (fsRoots, fsPickSend, fsPausedPulls) forwards nothing; the rest forward their argument.
    const args = bridge[name]!.length === 0 ? [] : [{ probe: name }];
    assert.deepEqual(calls, [[name, args]], `${name} forwards to connect.${name}, once`);
  }
});

const DOWNLOADS = { rootId: 'downloads:connectsuite', label: 'Received files', kind: 'downloads', writable: true, freeBytes: 1e10 };
const SIZE = 200 * 1024 * 1024;
const ENTRY = { id: '1000308768', name: 'sample-200mb.bin', dir: false, size: SIZE, mtimeMs: 3, mime: 'application/octet-stream' };
const settle = async () => { for (let i = 0; i < 6; i += 1) await new Promise((r) => setImmediate(r)); };

/** The preload's `connect`, as far as the Files pane reaches it. Its calls are recorded; its events are held for the test to fire. */
function fakeConnect() {
  const calls: string[] = [];
  const handlers: Record<string, (payload: unknown) => void> = {};
  let paused: unknown[] = [];
  let resolvePull: ((r: unknown) => void) | null = null;
  const on = (name: string) => (callback: (payload: unknown) => void) => { handlers[name] = callback; };
  const connect = {
    fsRoots: async () => ({ ok: true, data: { roots: [DOWNLOADS], grantHint: null, push: true } }),
    fsList: async () => ({ ok: true, data: { entries: [ENTRY], hasMore: false } }),
    fsSend: async () => ({ ok: false }),
    fsPickSend: async () => ({ ok: false }),
    fsCancel: async () => ({ ok: true }),
    fsSendAbort: async () => ({ aborted: false }),
    pathForFile: () => '',
    fsPull: (o: { id: string }) => { calls.push(`pull:${o.id}`); return new Promise((r) => { resolvePull = r; }); },
    fsPullStop: async (o: { transferId: string; how: string }) => { calls.push(`stop:${o.transferId}:${o.how}`); return { stopped: true }; },
    fsPausedPulls: async () => { calls.push('paused'); return paused; },
    fsCancelPaused: async (o: { rootId: string; id: string }) => { calls.push(`cancelPaused:${o.id}`); paused = []; return { removed: true }; },
    fsDrag: () => undefined,
    fsThumbs: async () => ({ ok: false }),
    fsLocalPresent: async (copies: unknown[]) => copies.map(() => true),
    onPushAgreed: on('onPushAgreed'),
    onPushChecking: on('onPushChecking'),
    onPullAgreed: on('onPullAgreed'),
    onPullFinished: on('onPullFinished'),
    onMessage: on('onMessage'),
    onStatus: on('onStatus'),
  };
  return {
    connect, calls, handlers,
    setPaused: (rows: unknown[]) => { paused = rows; },
    finishPull: async (result: unknown) => { resolvePull!(result); await settle(); },
  };
}

function mountFromConnect(connect: unknown) {
  const fake = installFakeDocument();
  const parts = [el('div'), el('div'), el('div'), el('p'), el('div'), el('div'), el('div'), el('div'), el('div'), el('div'), el('div')];
  const View = g.FilesView as new (...args: unknown[]) => { refresh(): Promise<void>; setAdvertised(on: boolean, r: string | null): void };
  const view = new View(filesBridgeFrom(connect), ...parts);
  wireFilesEvents(connect, view);
  const [, rail, , , , , table, , , detail] = parts as FakeElement[];
  return { view, rail: rail!, table: table!, detail: detail!, restore: fake.restore };
}

test('156: through the page\'s own bridge and subscriptions, a block pull shows Pause; Pause keeps it; the paused copy shows Resume and what is kept', async () => {
  const f = fakeConnect();
  const pane = mountFromConnect(f.connect);
  try {
    pane.view.setAdvertised(true, null);
    await pane.view.refresh();
    const byId = (id: string) => pane.detail.queryAll(`#${id}`);
    const row = pane.table.queryAll('.files-row').find((r) => r.textContent.includes(ENTRY.name));
    assert.ok(row, 'control: the listing drew the entry');
    row!.dispatch('click');
    row!.dispatch('dblclick');
    await settle();
    assert.deepEqual(f.calls.filter((c) => c.startsWith('pull:')), [`pull:${ENTRY.id}`], 'one pull asked for, through the page bridge');
    assert.equal(byId('files-pull-pause').length, 0, 'control: nothing to pause before the Mac agreed a block pull');

    // The agreement arrives the way the running app delivers it: through connect.onPullAgreed.
    assert.equal(typeof f.handlers.onPullAgreed, 'function', 'the page subscribed to onPullAgreed');
    f.handlers.onPullAgreed!({ transferId: 'tf-1', rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, resumedFrom: 0, blocks: true });
    assert.equal(byId('files-pull-pause').length, 1, 'Pause is drawn for a block pull in flight');
    assert.equal(byId('files-pull-cancel').length, 1, 'Cancel is drawn beside it');
    byId('files-pull-pause')[0]!.click();
    await settle();
    assert.deepEqual(f.calls.filter((c) => c.startsWith('stop:')), ['stop:tf-1:pause'], 'Pause reached connect.fsPullStop for that transfer');

    f.setPaused([{ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, size: SIZE, verifiedBytes: 100 * 1024 * 1024, updatedAtMs: 1 }]);
    await f.finishPull({ ok: false, paused: true, reason: 'Paused.' });
    assert.ok(f.calls.includes('paused'), 'the paused list was read through connect.fsPausedPulls');
    assert.match(byId('files-pull-paused')[0]?.textContent ?? '', /^Paused: .+ of .+ is on this Mac, checked block by block\./);
    assert.equal(byId('files-copy-to-mac')[0]?.textContent, 'Resume');
    assert.equal(byId('files-pull-cancel-paused').length, 1, 'the paused copy has its own Cancel');

    // A pull the Mac finished by itself reaches the view through connect.onPullFinished.
    f.setPaused([]);
    assert.equal(typeof f.handlers.onPullFinished, 'function', 'the page subscribed to onPullFinished');
    f.handlers.onPullFinished!({ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, result: { ok: true, path: '/tmp/x.bin', verified: true, verifiedBy: 'blocks', resumedFrom: 104857600 } });
    await settle();
    assert.match(pane.detail.textContent, /Verified block by block/);
    assert.equal(byId('files-pull-paused').length, 0, 'nothing is shown paused once it finished');
  } finally {
    pane.restore();
  }
});

test('156: renderer.ts builds the Files pane only through filesBridgeFrom and wireFilesEvents', () => {
  const src = code(rendererSource);
  const builds = [...src.matchAll(/createFilesView\(([^)]*\)?)\)/g)].map((m) => m[0]);
  assert.deepEqual(builds, ['createFilesView(filesBridgeFrom(connect))'], 'one construction, from the tested bridge builder');
  assert.equal((src.match(/wireFilesEvents\(connect, files\)/g) ?? []).length, 1, 'the tested subscriptions are the ones wired');
  for (const event of ['onPullAgreed', 'onPullFinished', 'onPushAgreed', 'onPushChecking']) {
    assert.equal(new RegExp(`connect\\.${event}\\(`).test(src), false, `connect.${event} is subscribed only inside wireFilesEvents`);
  }
  // Control: the matcher sees a construction when one is there, and the comment stripper keeps code.
  assert.equal([...'const x = createFilesView({ a });'.matchAll(/createFilesView\(([^)]*\)?)\)/g)].length, 1);
});

// ---- Workstream 3: the pane's controls and sentences, through the page's own bridge and events -------
//
// Every pane here is built by `filesBridgeFrom` + `wireFilesEvents` over a double of `connect` alone (the
// preload), so no production method is supplied by a test. Send, pull, Pause, the paused list and the
// phone's events all travel the routes the running app uses.

const OTHER = { rootId: 'saf:primary%3ADocuments', label: 'Documents', kind: 'saf', writable: false, freeBytes: 1e10 };
/** The same id in the other root, as an app-private path id could be — a different file entirely. */
const TWIN = { id: ENTRY.id, name: 'unrelated-notes.txt', dir: false, size: 1234, mtimeMs: 4, mime: 'text/plain' };

function fakeConnect2() {
  const calls: string[] = [];
  const handlers: Record<string, (payload: unknown) => void> = {};
  let paused: unknown[] = [];
  const pulls: Array<(r: unknown) => void> = [];
  const on = (name: string) => (callback: (payload: unknown) => void) => { handlers[name] = callback; };
  const connect = {
    fsRoots: async () => ({ ok: true, data: { roots: [DOWNLOADS, OTHER], grantHint: null, push: true } }),
    fsList: async (o: { rootId: string }) => ({ ok: true, data: { entries: o.rootId === OTHER.rootId ? [TWIN] : [ENTRY], hasMore: false } }),
    fsSend: async (o: { source: string }) => { calls.push(`send:${o.source}`); return { ok: true }; },
    fsPickSend: async () => ({ ok: false }),
    fsCancel: async () => ({ ok: true }),
    fsSendAbort: async () => ({ aborted: false }),
    pathForFile: () => '',
    fsPull: (o: { rootId: string; id: string }) => { calls.push(`pull:${o.rootId}:${o.id}`); return new Promise((r) => { pulls.push(r); }); },
    fsPullStop: async (o: { transferId: string; how: string }) => { calls.push(`stop:${o.transferId}:${o.how}`); return { stopped: true }; },
    fsPausedPulls: async () => paused,
    fsCancelPaused: async () => { paused = []; return { removed: true }; },
    fsDrag: () => undefined,
    fsThumbs: async () => ({ ok: false }),
    fsLocalPresent: async (copies: unknown[]) => copies.map(() => true),
    onPushAgreed: on('onPushAgreed'),
    onPushChecking: on('onPushChecking'),
    onPullAgreed: on('onPullAgreed'),
    onPullFinished: on('onPullFinished'),
    onMessage: on('onMessage'),
    onStatus: on('onStatus'),
  };
  return {
    connect, calls, handlers,
    setPaused: (rows: unknown[]) => { paused = rows; },
    /** Resolves the oldest unresolved pull. */
    finishPull: async (result: unknown) => { const r = pulls.shift(); assert.ok(r, 'control: a pull was waiting'); r!(result); await settle(); },
    pending: () => pulls.length,
  };
}

async function readyPane() {
  const f = fakeConnect2();
  const pane = mountFromConnect(f.connect);
  pane.view.setAdvertised(true, null);
  await pane.view.refresh();
  const byId = (id: string) => pane.detail.queryAll(`#${id}`);
  const row = () => pane.table.queryAll('.files-row').find((r) => r.textContent.includes(ENTRY.name));
  // The pane's clock and timer, held by the test: the reconnect hold is five seconds of real time
  // otherwise, and a real timer would fire into a document this test has already taken down.
  const time = { nowMs: 1_000_000, timers: [] as Array<{ run: () => void; atMs: number }> };
  const view = pane.view as unknown as { clock: () => number; schedule: (run: () => void, afterMs: number) => unknown };
  view.clock = () => time.nowMs;
  view.schedule = (run, afterMs) => time.timers.push({ run, atMs: time.nowMs + afterMs });
  /**
   * Move the clock on, running each timer **at the moment it falls due** — the clock reads that
   * moment while the timer runs, so a timer that sets another one sets it from the right time.
   */
  const advance = (ms: number): void => {
    const target = time.nowMs + ms;
    for (;;) {
      const due = time.timers.filter((t) => t.atMs <= target).sort((a, b) => a.atMs - b.atMs)[0];
      if (!due) break;
      time.timers.splice(time.timers.indexOf(due), 1);
      time.nowMs = Math.max(time.nowMs, due.atMs);
      due.run();
    }
    time.nowMs = target;
  };
  return { f, pane, byId, row, advance, time };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Starts a pull of ENTRY the way a person does when it is not local: one click, then the prefetch. */
async function startPullByClick(p: Awaited<ReturnType<typeof readyPane>>) {
  const row = p.row();
  assert.ok(row, 'control: the listing drew the entry');
  row!.dispatch('click');
  await wait(300); // the pane's own 250 ms prefetch delay
  await settle();
}

/** A send that has finished on the phone, through offer → Send → fsSend → onPushAgreed → fs.transfer.done. */
async function completedSend(p: Awaited<ReturnType<typeof readyPane>>) {
  // The order the running app sees: the phone agrees while the Mac is still writing, the write finishes,
  // then the phone's verdict arrives.
  let written!: (r: unknown) => void;
  (p.f.connect as Record<string, unknown>).fsSend = (o: { source: string }) => { p.f.calls.push(`send:${o.source}`); return new Promise((r) => { written = r; }); };
  (p.pane.view as unknown as { offer(f: unknown[], skipped: number): void }).offer([{ source: '/tmp/sent.bin', name: 'sent.bin', size: 10 }], 0);
  const confirm = p.byId('files-send-confirm');
  assert.equal(confirm.length, 1, 'control: the send asks first');
  confirm[0]!.click();
  await settle();
  p.f.handlers.onPushAgreed!({ source: '/tmp/sent.bin', transferId: 'tp-1', name: 'sent.bin' });
  written({ ok: true });
  await settle();
  p.f.handlers.onMessage!({ type: 'fs.transfer.done', payload: { transferId: 'tp-1', ok: true, bytes: 10, verified: true } });
  await settle();
  assert.equal(p.byId('files-send-done').length, 1, `control: the finished send card is on screen — detail: ${p.pane.detail.textContent.slice(0, 300)} | calls ${p.f.calls.join(',')}`);
}

test('162: after a finished send, a pull of the selected file still gets Pause and Cancel — and the send result stays on show', async () => {
  const p = await readyPane();
  try {
    await completedSend(p);
    await startPullByClick(p);
    assert.deepEqual(p.f.calls.filter((c) => c.startsWith('pull:')), [`pull:${DOWNLOADS.rootId}:${ENTRY.id}`], 'control: the pull began');
    p.f.handlers.onPullAgreed!({ transferId: 'tf-1', rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, resumedFrom: 0, blocks: true });
    assert.equal(p.byId('files-pull-pause').length, 1, 'Pause is drawn although the send card was never dismissed');
    assert.equal(p.byId('files-pull-cancel').length, 1, 'Cancel too');
    assert.equal(p.byId('files-send-done').length, 1, 'the send result is still there, with its Done');
    p.byId('files-pull-pause')[0]!.click();
    await settle();
    assert.deepEqual(p.f.calls.filter((c) => c.startsWith('stop:')), ['stop:tf-1:pause'], 'the drawn Pause pauses that pull');
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
  } finally { p.pane.restore(); }
});

test('162: a send still running keeps the column — its Stop is the decision on screen', async () => {
  const p = await readyPane();
  try {
    let release!: (r: unknown) => void;
    (p.f.connect as Record<string, unknown>).fsSend = () => new Promise((r) => { release = r; });
    (p.pane.view as unknown as { offer(f: unknown[], skipped: number): void }).offer([{ source: '/tmp/s.bin', name: 's.bin', size: 10 }], 0);
    p.byId('files-send-confirm')[0]!.click();
    await settle();
    p.row()!.dispatch('click');
    await settle();
    assert.equal(p.byId('files-send-stop').length, 1, 'Stop is on screen while the send runs');
    assert.equal(p.byId('files-copy-to-mac').length, 0, 'the file’s controls wait until the send is settled');
    release({ ok: false, reason: 'stopped' });
    await settle();
  } finally { p.pane.restore(); }
});

test('163: Copy again that fails keeps the valid local copy it was replacing; one that succeeds replaces it', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/sample-200mb.bin', verified: true, verifiedBy: 'blocks' });
    assert.equal(p.byId('files-copy-to-mac')[0]?.textContent, 'Copy again', 'control: the entry is local');
    p.byId('files-copy-to-mac')[0]!.click();
    await settle();
    assert.equal(p.f.pending(), 1, 'control: Copy again asked for a new pull');
    await p.f.finishPull({ ok: false, reason: 'The phone could not open the file.' });
    assert.equal(p.byId('files-copy-to-mac')[0]?.textContent, 'Copy again', 'the earlier copy is still known');
    assert.match(p.byId('files-drag-note')[0]?.textContent ?? '', /On this Mac at \/tmp\/Sidekick\/sample-200mb\.bin/);
    p.row()!.dispatch('click');
    await wait(300); await settle();
    assert.equal(p.f.pending(), 0, 'and a row click does not start a pull by itself (T4-A finding 3)');
    p.byId('files-copy-to-mac')[0]!.click();
    await settle();
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/sample-200mb (2).bin', verified: true, verifiedBy: 'blocks' });
    assert.match(p.byId('files-drag-note')[0]?.textContent ?? '', /\(2\)\.bin/, 'a successful Copy again points at the new copy');
  } finally { p.pane.restore(); }
});

test('164: a pull in one folder never marks a same-id file in another folder as copying, and finishing there clears the right one', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    p.f.handlers.onPullAgreed!({ transferId: 'tf-9', rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, resumedFrom: 0, blocks: true });
    // Navigate to the other folder while the pull runs, and select its unrelated file with the same id.
    const railRows = p.pane.rail.queryAll('.files-root');
    assert.equal(railRows.length, 2, 'control: both folders are on the rail');
    railRows.find((r) => r.textContent.includes(OTHER.label))!.dispatch('click');
    await settle();
    const twin = p.pane.table.queryAll('.files-row').find((r) => r.textContent.includes(TWIN.name));
    assert.ok(twin, 'control: the other folder is listed');
    twin!.dispatch('click');
    await settle();
    assert.notEqual(p.byId('files-copy-to-mac')[0]?.textContent, 'Copying…', 'the unrelated file is not copying');
    assert.equal(p.byId('files-pull-pause').length, 0, 'and has no Pause of someone else’s pull');
    // The first pull ends while the other folder is open; back home, nothing stale is left.
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/sample-200mb.bin', verified: true, verifiedBy: 'blocks' });
    railRows.find((r) => r.textContent.includes(DOWNLOADS.label))!.dispatch('click');
    await settle();
    p.row()!.dispatch('click');
    await settle();
    assert.equal(p.byId('files-pull-pause').length, 0, 'no stale Pause for a pull that ended elsewhere');
    assert.equal(p.byId('files-copy-to-mac')[0]?.textContent, 'Copy again', 'its result landed on the right file');
    // Copy it again: until the phone agrees the new pull, nothing may offer to pause — a Pause drawn now
    // would be bound to the finished transfer's id, if that id had been left under this file's key.
    p.byId('files-copy-to-mac')[0]!.click();
    await settle();
    assert.equal(p.f.pending(), 1, 'control: the new pull began');
    assert.equal(p.byId('files-pull-pause').length, 0, 'no Pause bound to tf-9, the pull that already ended');
    await p.f.finishPull({ ok: false, cancelled: true, reason: 'Cancelled. Nothing was saved.' });
  } finally { p.pane.restore(); }
});

/** How many times a phrase is on screen in the detail column — repetition is the defect, so it is counted. */
const count = (text: string, phrase: RegExp) => (text.match(new RegExp(phrase.source, 'g')) ?? []).length;

test('165: a paused pull says it is paused and what is kept once, with one instruction — no "paused — Paused."', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    p.f.handlers.onPullAgreed!({ transferId: 'tf-2', rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, resumedFrom: 0, blocks: true });
    p.byId('files-pull-pause')[0]!.click();
    p.f.setPaused([{ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, size: SIZE, verifiedBytes: 100 * 1024 * 1024, updatedAtMs: 1 }]);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
    const text = p.pane.detail.textContent;
    assert.match(p.byId('files-pull-paused')[0]?.textContent ?? '', /^Paused: .+ of .+ is on this Mac, checked block by block\./, 'control: the paused note is drawn');
    assert.doesNotMatch(text, /paused — Paused/);
    assert.equal(count(text, /Resume continues from there/), 1, `one instruction: ${text}`);
    assert.equal(count(text, /kept/), 1, `"kept" once: ${text}`);
  } finally { p.pane.restore(); }
});

test('165: an interruption says what stopped it, that it is kept, and how it continues — once each, never "paused"', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    p.f.setPaused([{ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, size: SIZE, verifiedBytes: 100 * 1024 * 1024, updatedAtMs: 1 }]);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'interruption', reason: 'the connection to the phone ended' });
    // The reconnect hold comes first (its own tests are below); this test is about the sentence
    // the interruption settles on once the hold is over.
    p.advance(5_000);
    const status = p.pane.detail.queryAll('.files-detail-note').map((n) => n.textContent).find((t) => t.startsWith(ENTRY.name)) ?? '';
    assert.match(status, new RegExp(`^${ENTRY.name.replace('.', '\\.')} stopped: the connection to the phone ended\\.`));
    assert.match(status, /continues by itself if the phone reconnects within 10 minutes/);
    const text = p.pane.detail.textContent;
    assert.equal(count(text, /kept/), 1, text);
    assert.doesNotMatch(status, /paused/i, 'an interruption is not a Pause the person chose');
  } finally { p.pane.restore(); }
});

test('165: "started again from the beginning" appears for a real restart and never otherwise', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', verified: true, verifiedBy: 'blocks', restarted: { why: 'source-changed' } });
    assert.match(p.pane.detail.textContent, /The file changed on the phone since it paused, so it started again from the beginning\./);
    p.byId('files-copy-to-mac')[0]!.click();
    await settle();
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a (2).bin', verified: true, verifiedBy: 'blocks', resumedFrom: 1024 });
    assert.doesNotMatch(p.pane.detail.textContent, /started again/, 'a resume is not a restart');
    assert.match(p.pane.detail.textContent, /continued from where it had paused/);
  } finally { p.pane.restore(); }
});

test('249: a copy moved away since it was pulled is not drawn as on this Mac, and selecting copies it again', async () => {
  const p = await readyPane();
  try {
    const LOCAL = '/tmp/Sidekick/sample-200mb.bin';
    const present = new Map<string, boolean>();
    const asked: Array<{ path: string; size: number }> = [];
    let hold: Promise<void> | null = null;
    (p.f.connect as Record<string, unknown>).fsLocalPresent = async (copies: Array<{ path: string; size: number }>) => {
      if (hold) await hold;
      return copies.map((c) => { asked.push(c); return present.get(c.path) ?? true; });
    };
    const pulls = () => p.f.calls.filter((c) => c.startsWith('pull:')).length;
    const selectAgain = async () => { p.row()!.dispatch('click'); await settle(); await wait(300); await settle(); };

    await startPullByClick(p);
    await p.f.finishPull({ ok: true, path: LOCAL, verified: true, verifiedBy: 'blocks' });
    assert.match(p.pane.detail.textContent, /On this Mac at \/tmp\/Sidekick\/sample-200mb\.bin/, 'control: a fresh copy is drawn as here');

    // Control: still there, at the phone's size. Selecting again draws it as here and copies nothing.
    await selectAgain();
    assert.deepEqual(asked.at(-1), { path: LOCAL, size: SIZE }, 'the path was checked, against the phone file size');
    assert.match(p.pane.detail.textContent, /On this Mac at /);
    assert.equal(pulls(), 1, 'a copy that is still here is not copied again');

    // Moved to the Trash with the link up the whole time (the first B5 sighting).
    present.set(LOCAL, false);
    // While the check is unanswered — past the 250 ms prefetch delay — nothing claims the copy is here,
    // and nothing is copied yet: both wait for the answer.
    let release!: () => void;
    hold = new Promise((r) => { release = r; });
    await selectAgain();
    // Neither sentence: the row's *On this Mac at* and the last outcome's *is on this Mac* (seen for one
    // tick on hardware, 2026-11-14, before this assertion covered it).
    assert.doesNotMatch(p.pane.detail.textContent, /On this Mac at |is on this Mac/, 'not drawn as here before the check answers');
    assert.equal(pulls(), 1, 'the prefetch waits for the check');
    hold = null;
    release();
    await settle(); await wait(300); await settle();
    assert.doesNotMatch(p.pane.detail.textContent, /On this Mac at|is on this Mac/, 'a path that is gone is not offered as here');
    assert.equal(pulls(), 2, 'the copy is not skipped: selecting copies it again (defect 244 prefetch)');
    assert.equal(p.f.pending(), 1);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/sample-200mb (2).bin', verified: true, verifiedBy: 'blocks' });
    assert.match(p.pane.detail.textContent, /On this Mac at \/tmp\/Sidekick\/sample-200mb \(2\)\.bin/);
  } finally { p.pane.restore(); }
});

test('165: a source rejection is never worded as paused, through the page route', async () => {
  const p = await readyPane();
  try {
    await startPullByClick(p);
    await p.f.finishPull({ ok: false, sourceChanged: true, reason: `${ENTRY.name} changed on the phone since the transfer paused, so it has to start again.` });
    const status = p.pane.detail.queryAll('.files-detail-note').map((n) => n.textContent).find((t) => t.startsWith(ENTRY.name)) ?? '';
    assert.match(status, /Nothing was saved\.$/, `control: the rejection is shown: ${status}`);
    assert.doesNotMatch(status, /^\S+ paused|Resume continues|kept/);
    assert.equal(p.byId('files-copy-to-mac')[0]?.textContent, 'Copy to Mac', 'nothing local, nothing paused: a plain copy is offered');
  } finally { p.pane.restore(); }
});

// ---- Speed, time left and the reconnect hold, through the real pane ---------------------------------
//
// `shared/transferPace.test.ts` and `shared/sendBatchHold.test.ts` prove the rules. These prove the
// pane: that the phone's `bytesPerSecond` reaches the words on screen, that a transfer with no
// reading is described in words and never as a zero, and that the pane's own timer and its own
// reading of the connection move a held transfer on. Not reached: real time, and the main process
// marking a failure as the connection's.

const MB = 1024 * 1024;
const pullProgressWords = (p: Awaited<ReturnType<typeof readyPane>>) => p.byId('files-pull-progress')[0]?.textContent ?? '';
const pullStatus = (p: Awaited<ReturnType<typeof readyPane>>) =>
  p.pane.detail.queryAll('.files-detail-note').map((n) => n.textContent).find((t) => t.startsWith(ENTRY.name)) ?? '';
async function runningPull(p: Awaited<ReturnType<typeof readyPane>>) {
  await startPullByClick(p);
  p.f.handlers.onPullAgreed!({ transferId: 'tf-1', rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, resumedFrom: 0, blocks: true });
}
const progress = (p: Awaited<ReturnType<typeof readyPane>>, payload: Record<string, unknown>) =>
  p.f.handlers.onMessage!({ type: 'fs.transfer.progress', payload: { transferId: 'tf-1', total: SIZE, ...payload } });
/** A second of the phone's counts at 10 MB/s, ending at 50 MB: the Mac measures over recent counts (defects 233, 250). */
function movingToFiftyMb(p: Awaited<ReturnType<typeof readyPane>>): void {
  for (let k = 0; k <= 4; k++) {
    if (k > 0) p.advance(250);
    progress(p, { bytes: 40 * MB + k * 2.5 * MB, bytesPerSecond: 10 * MB });
  }
}

test('pace: a copy in flight shows the phone’s speed and the time left', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    movingToFiftyMb(p);
    assert.match(pullProgressWords(p), /The phone has sent 50 MB of 200 MB \(25%\)\. 10 MB\/s · about 15 s left\./);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
  } finally { p.pane.restore(); }
});

test('250: a copy whose bytes stop says Waiting… after three seconds, by the same rule as a send', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    movingToFiftyMb(p);
    assert.match(pullProgressWords(p), /The phone has sent 50 MB of 200 MB \(25%\)\. 10 MB\/s · about 15 s left\./, 'control: a moving copy shows its speed');
    // One tick short of three seconds is not yet a stall.
    p.advance(2_000);
    assert.match(pullProgressWords(p), /10 MB\/s/, 'two seconds without bytes is not a stall');
    // Then nothing for three seconds: no event arrives, and the detail is redrawn on its own.
    p.advance(1_000);
    assert.match(pullProgressWords(p), /The phone has sent 50 MB of 200 MB \(25%\)\. Waiting…$/);
    assert.doesNotMatch(pullProgressWords(p), /MB\/s|left/, 'the last speed is not a current fact');
    // Bytes moving again bring the speed back.
    p.advance(250);
    progress(p, { bytes: 52.5 * MB, bytesPerSecond: 10 * MB });
    assert.doesNotMatch(pullProgressWords(p), /Waiting/, 'a byte moving ends the stall');
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
  } finally { p.pane.restore(); }
});

test('pace: an event with no usable rate shows the count alone — never a zero speed', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    for (const bytesPerSecond of [0, undefined, -1, 'fast']) {
      progress(p, { bytes: 50 * MB, bytesPerSecond });
      const words = pullProgressWords(p);
      assert.match(words, /The phone has sent 50 MB of 200 MB \(25%\)\.$/, String(bytesPerSecond));
      assert.doesNotMatch(words, /\/s|left/, String(bytesPerSecond));
    }
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
  } finally { p.pane.restore(); }
});

test('pace: a copy that finishes without one speed reading says so in words', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', verified: true, verifiedBy: 'blocks' });
    assert.match(pullStatus(p), /Finished too quickly to measure a speed\.$/);
  } finally { p.pane.restore(); }
});

test('pace: a copy that was measured on the way says nothing more about speed when it ends', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    movingToFiftyMb(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', verified: true, verifiedBy: 'blocks' });
    assert.match(pullStatus(p), /is on this Mac/, 'control: the outcome line is the one being read');
    assert.doesNotMatch(pullStatus(p), /too quickly|\/s/);
  } finally { p.pane.restore(); }
});

// Row 9 (B6, 2026-11-14): a finished copy says what it averaged, over the elapsed time the main
// process measured — the rule a send's "Arrived" line already uses (`paceFinishedText`), not a second one.
test('row 9: a finished copy says what it averaged, from the bytes and the time the Mac measured', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', bytes: SIZE, elapsedMs: 4_000, verified: true, verifiedBy: 'blocks' });
    assert.match(pullStatus(p), /is on this Mac/, 'control: the outcome line is the one being read');
    assert.match(pullStatus(p), / averaged 50 MB\/s\.$/);
    assert.doesNotMatch(pullStatus(p), /too quickly/);
  } finally { p.pane.restore(); }
});

test('row 9: a copy measured on the way still says its average when it ends', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    movingToFiftyMb(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', bytes: SIZE, elapsedMs: 8_000, verified: true, verifiedBy: 'blocks' });
    assert.match(pullStatus(p), / averaged 25 MB\/s\.$/);
  } finally { p.pane.restore(); }
});

test('row 9: a copy under a second says it was too quick — never an average over a few ticks', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    movingToFiftyMb(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', bytes: SIZE, elapsedMs: 900, verified: true, verifiedBy: 'blocks' });
    assert.match(pullStatus(p), /Finished too quickly to measure a speed\.$/);
    assert.doesNotMatch(pullStatus(p), /averaged/);
  } finally { p.pane.restore(); }
});

test('row 9: a copy that continued from a kept part names no average — the bytes before it were not timed', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: true, path: '/tmp/Sidekick/a.bin', bytes: SIZE, elapsedMs: 4_000, verified: true, verifiedBy: 'blocks', resumedFrom: 50 * MB });
    assert.match(pullStatus(p), /continued from where it had paused/, 'control: the resumed sentence is drawn');
    assert.doesNotMatch(pullStatus(p), /averaged|too quickly/);
  } finally { p.pane.restore(); }
});

test('row 9: a copy finished by the automatic resume route gets the same line', async () => {
  const p = await readyPane();
  try {
    // The detail column draws the selected file, so the copy is started (and interrupted) from it first.
    await runningPull(p);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'interruption', reason: 'the connection to the phone ended' });
    assert.match(pullStatus(p), /Reconnecting/, 'control: the interrupted copy is the one on screen');
    p.f.handlers.onPullFinished!({ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, result: { ok: true, path: '/tmp/x.bin', bytes: SIZE, elapsedMs: 2_000, verified: true, verifiedBy: 'blocks', restarted: { why: 'the kept part did not match' } } });
    await settle();
    assert.match(pullStatus(p), / averaged 100 MB\/s\.$/);
  } finally { p.pane.restore(); }
});

test('hold: an interrupted copy is "reconnecting" for five seconds, and only then "stopped"', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'interruption', reason: 'the connection to the phone ended' });
    const held = pullStatus(p);
    assert.match(held, /the connection dropped\. Reconnecting — the copy continues by itself when the phone is back\./);
    assert.doesNotMatch(held, /stopped/);
    assert.equal(count(p.pane.detail.textContent, /kept/), 1, 'what arrived is said to be kept once, in the hold too');
    p.advance(4_999);
    assert.equal(pullStatus(p), held, 'still held one millisecond before the five seconds are up');
    p.advance(1);
    assert.match(pullStatus(p), /stopped: the connection to the phone ended\./);
    assert.doesNotMatch(pullStatus(p), /Reconnecting/);
  } finally { p.pane.restore(); }
});

test('hold: a person’s Pause and a failure are never worded as reconnecting', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'person', reason: 'Paused.' });
    assert.doesNotMatch(pullStatus(p), /Reconnecting|connection dropped/);
    assert.equal(p.time.timers.length, 0, 'and no hold timer was set for it');
  } finally { p.pane.restore(); }
});

test('hold: a copy that resumed and finished inside the hold is not overwritten when the hold’s timer fires', async () => {
  const p = await readyPane();
  try {
    await runningPull(p);
    await p.f.finishPull({ ok: false, paused: true, stoppedBy: 'interruption', reason: 'the connection to the phone ended' });
    p.advance(2_000);
    p.f.handlers.onPullFinished!({ rootId: DOWNLOADS.rootId, id: ENTRY.id, name: ENTRY.name, result: { ok: true, path: '/tmp/x.bin', verified: true, verifiedBy: 'blocks', resumedFrom: 50 * MB } });
    await settle();
    const finished = pullStatus(p);
    assert.match(finished, /continued from where it had paused/);
    p.advance(10_000);
    assert.equal(pullStatus(p), finished);
  } finally { p.pane.restore(); }
});

/** One file offered and confirmed, its write still in flight; `finish` resolves that write. */
async function sendInFlight(p: Awaited<ReturnType<typeof readyPane>>, size = 200 * MB) {
  const writes: Array<(r: unknown) => void> = [];
  (p.f.connect as Record<string, unknown>).fsSend = (o: { source: string }) => { p.f.calls.push(`send:${o.source}`); return new Promise((r) => { writes.push(r); }); };
  (p.pane.view as unknown as { offer(f: unknown[], skipped: number): void }).offer([{ source: '/tmp/big.bin', name: 'big.bin', size }], 0);
  p.byId('files-send-confirm')[0]!.click();
  await settle();
  p.f.handlers.onPushAgreed!({ source: '/tmp/big.bin', transferId: 'tp-1', name: 'big.bin' });
  return { finish: async (r: unknown) => { writes.shift()!(r); await settle(); }, pending: () => writes.length };
}
const sends = (p: Awaited<ReturnType<typeof readyPane>>) => p.f.calls.filter((c) => c.startsWith('send:')).length;
const sendCard = (p: Awaited<ReturnType<typeof readyPane>>) => p.pane.detail.textContent;

test('pace: a send in flight shows the phone’s speed and time left, on the file and for the batch', async () => {
  const p = await readyPane();
  try {
    const send = await sendInFlight(p);
    // A second of the phone's counts at 10 MB/s (defect 233: the Mac measures over recent counts).
    for (let k = 0; k <= 4; k++) {
      if (k > 0) p.advance(250);
      p.f.handlers.onMessage!({ type: 'fs.transfer.progress', payload: { transferId: 'tp-1', bytes: 40 * MB + k * 2.5 * MB, total: 200 * MB, bytesPerSecond: 10 * MB } });
    }
    await settle();
    assert.match(sendCard(p), /50 MB of 200 MB on the phone · 10 MB\/s · about 15 s left/);
    assert.equal(p.byId('files-send-pace')[0]?.textContent, '10 MB/s · about 15 s left');
    // Then nothing for three seconds: the card is redrawn on its own and says so (defect 233).
    p.advance(3_000);
    await settle();
    assert.match(sendCard(p), /50 MB of 200 MB on the phone · Waiting…/);
    assert.equal(p.byId('files-send-pace')[0]?.textContent, 'Waiting…');
    assert.doesNotMatch(sendCard(p), /10 MB\/s/, 'the last speed is not a current fact');
    await send.finish({ ok: true });
  } finally { p.pane.restore(); }
});

test('pace: a send with no reading has no speed line, and a file that arrived unmeasured says so', async () => {
  const p = await readyPane();
  try {
    await completedSend(p);
    assert.equal(p.byId('files-send-pace').length, 0);
    assert.match(sendCard(p), /Arrived · checksum matched · finished too quickly to measure a speed/);
    assert.doesNotMatch(sendCard(p), /\d\s?[KMG]?B\/s/);
  } finally { p.pane.restore(); }
});

test('234 - a medium send that took over a second ends with its average speed', async () => {
  const p = await readyPane();
  try {
    const send = await sendInFlight(p);
    p.f.handlers.onMessage!({ type: 'fs.transfer.done', payload: { transferId: 'tp-1', ok: true, bytes: 200 * MB, elapsedMs: 4_000, verified: true } });
    await send.finish({ ok: true });
    assert.match(sendCard(p), /Arrived · checksum matched · averaged 50 MB\/s/);
    assert.doesNotMatch(sendCard(p), /too quickly/);
  } finally { p.pane.restore(); }
});

test('234 - a send that resumed from a kept partial ends without an average', async () => {
  const p = await readyPane();
  try {
    const writes: Array<(r: unknown) => void> = [];
    (p.f.connect as Record<string, unknown>).fsSend = () => new Promise((r) => { writes.push(r); });
    (p.pane.view as unknown as { offer(f: unknown[], skipped: number): void }).offer([{ source: '/tmp/big.bin', name: 'big.bin', size: 200 * MB }], 0);
    p.byId('files-send-confirm')[0]!.click();
    await settle();
    p.f.handlers.onPushAgreed!({ source: '/tmp/big.bin', transferId: 'tp-1', name: 'big.bin', offset: 120 * MB } as never);
    p.f.handlers.onMessage!({ type: 'fs.transfer.done', payload: { transferId: 'tp-1', ok: true, bytes: 200 * MB, elapsedMs: 1_500, verified: true } });
    writes.shift()!({ ok: true });
    await settle();
    assert.match(sendCard(p), /Arrived · checksum matched/, 'control: it arrived');
    assert.doesNotMatch(sendCard(p), /averaged|\d\s?[KMG]?B\/s|too quickly/);
  } finally { p.pane.restore(); }
});

test('hold: a send the connection dropped is held, and starts again when the phone is back inside five seconds', async () => {
  const p = await readyPane();
  try {
    const send = await sendInFlight(p);
    await send.finish({ ok: false, reason: 'the connection closed after 50 of 200 bytes', interrupted: true });
    assert.match(sendCard(p), /Connection dropped — trying again for a few seconds/);
    assert.doesNotMatch(sendCard(p), /the connection closed after/, 'not yet a failure');
    assert.equal(p.byId('files-send-stop').length, 1, 'the batch is still running: Stop, not Done');
    assert.equal(sends(p), 1, 'control: one write so far');
    // The pane is still advertised — the phone is connected — so the first tick restarts the file.
    p.advance(500);
    await settle();
    assert.equal(sends(p), 2, 'the file was started again');
    assert.doesNotMatch(sendCard(p), /Connection dropped/);
  } finally { p.pane.restore(); }
});

test('hold: with the phone still away at five seconds the send is marked interrupted, and was not restarted', async () => {
  const p = await readyPane();
  try {
    const send = await sendInFlight(p);
    p.pane.view.setAdvertised(false, 'The phone is not connected.');
    await send.finish({ ok: false, reason: 'the connection closed', interrupted: true });
    p.advance(4_999);
    await settle();
    assert.equal(sends(p), 1, 'nothing restarted while the phone was away');
    p.advance(1);
    await settle();
    p.pane.view.setAdvertised(true, null);
    await settle();
    assert.equal(sends(p), 1, 'and nothing restarted after the hold ran out, though the phone came back');
    assert.match(sendCard(p), /did not come back within 5 seconds/);
    assert.equal(p.byId('files-send-done').length, 1, 'the batch has settled');
  } finally { p.pane.restore(); }
});

test('hold: a send that failed for its own reason is failed at once', async () => {
  const p = await readyPane();
  try {
    const send = await sendInFlight(p);
    await send.finish({ ok: false, reason: 'No space left on the phone.', code: 'NO_SPACE' });
    assert.match(sendCard(p), /No space left on the phone\./);
    assert.doesNotMatch(sendCard(p), /Connection dropped/);
    assert.equal(p.time.timers.length, 0);
  } finally { p.pane.restore(); }
});
