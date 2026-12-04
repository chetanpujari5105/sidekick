/*
 * The owner's ruling (d), 2026-11-13 — a clip an app marked private (`org.nspasteboard.*`):
 *
 * - the concealed check reads the marker's **presence** (`has`), never its value;
 * - the watcher never sends a marked clip, text or image;
 * - the send button **asks** before sending one, and the answer is bound to the clip asked about.
 *
 * Driven through the real `ClipboardClient` and `ClipboardWatcher`, with Electron's clipboard as a double
 * that writes markers the way a password manager does — **present, with empty data**: `has(marker)` is
 * true and `read(marker)` is `""`. A double that returned a value would let a value check pass, which is
 * the Slice 12 fault (`CLAUDE.md`). What this cannot reach: the pane drawing the question, and a real
 * `NSPasteboard` — both are hardware readings.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MARKER_TYPES } from '../shared/clipWatchPolicy';
import type { ImageRead, ImageReader } from './clipImageReader';
import '../shared/clipLink';
import '../renderer/clipboard';

const pb = { text: '', markers: new Set<string>(), image: null as null | Uint8Array, writes: [] as string[] };
const logLines: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'clip-marked-'));
const electron = {
  app: { getPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false },
  ipcMain: { on: () => {}, handle: () => {} },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.writes.push(t); pb.text = t; },
    has: (t: string) => pb.markers.has(t),
    read: () => '', // the convention: a marker is a present type carrying EMPTY data
    availableFormats: () => [],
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
console.log = (...a: unknown[]) => logLines.push(a.map(String).join(' '));
console.warn = (...a: unknown[]) => logLines.push(a.map(String).join(' '));
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

/* eslint-disable @typescript-eslint/no-require-imports */
const { ClipboardClient, MARKED_ASK, MARKED_CHANGED } = require('./clipboard') as typeof import('./clipboard');
const { ClipboardWatcher } = require('./clipboardWatcher') as typeof import('./clipboardWatcher');
const { store } = require('./store') as typeof import('./store');
/* eslint-enable @typescript-eslint/no-require-imports */

const THUMB = { mime: 'image/jpeg' as const, width: 64, height: 48, data: new Uint8Array(80).fill(5) };
const reader: ImageReader = {
  present: () => pb.image !== null,
  marked: () => MARKER_TYPES.some((t) => electron.clipboard.has(t)),
  read: (): ImageRead => (pb.image ? { ok: true, mime: 'image/png', width: 640, height: 480, data: pb.image, thumb: THUMB } : { ok: false, reason: 'none' }),
};
const PASSWORD = 'correct horse battery staple';

function setup() {
  pb.text = ''; pb.markers.clear(); pb.image = null; pb.writes.length = 0; logLines.length = 0;
  const link = {
    sent: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    isConnected: () => true,
    negotiated: () => ({ 'clip.image': 1 }),
    request: async (type: string, payload: Record<string, unknown>) => {
      link.sent.push({ type, payload });
      return { type: 'ack', payload: { applied: true } };
    },
  };
  const client = new ClipboardClient(() => link as never, () => {}, () => {}, {
    session: () => 'session-1', syncImages: () => true, imageReader: reader,
  });
  const watcher = new ClipboardWatcher(() => true, () => client.send('automatic'), () => client.sendImage('automatic'));
  return { client, watcher, link };
}
const mark = () => pb.markers.add('org.nspasteboard.ConcealedType');

test('(d) the concealed check is by presence: a marked clip is not kept as "displaced" when the phone’s text lands on it', () => {
  for (const marked of [false, true]) {
    const { client } = setup();
    pb.text = PASSWORD;
    if (marked) mark();
    client.onPush({ kind: 'text', text: 'from the phone', atMs: 1, source: 'phone', origin: 'clipboard' });
    const displaced = client.entries().filter((e) => e.kind === 'displaced');
    assert.equal(displaced.length, marked ? 0 : 1, marked ? 'a marked clip (present, empty data) was kept' : 'control: an unmarked clip was not kept');
    assert.deepEqual(pb.writes, ['from the phone'], 'the arrival was not applied');
  }
});

test('(d) the watcher never sends a marked clip, text or image; the same clip unmarked is sent', async () => {
  const s = setup();
  pb.text = PASSWORD;
  mark();
  await s.watcher.poll();
  assert.equal((await s.client.send('automatic')).ok, false);
  pb.text = '';
  pb.image = new Uint8Array(3000).fill(9);
  await s.watcher.poll();
  assert.equal(s.link.sent.length, 0, 'the watcher sent a marked clip');
  pb.markers.clear();
  pb.text = PASSWORD;
  await s.watcher.poll();
  assert.equal(s.link.sent.length, 1, 'control: the same text unmarked is sent');
  assert.ok(!logLines.some((l) => l.includes(PASSWORD)), 'clipboard text reached a log line');
});

test('(d) a press on marked text sends nothing and asks; nothing is kept', async () => {
  const s = setup();
  pb.text = PASSWORD;
  mark();
  const r = await s.client.send('user');
  assert.ok(!r.ok);
  assert.equal(r.reason, MARKED_ASK);
  assert.equal(r.code, 'CLIP_MARKED_ASK');
  assert.equal(typeof (r as { ask?: unknown }).ask, 'string', 'the question carries no handle to answer it with');
  assert.ok(!(r as { ask: string }).ask.includes(PASSWORD));
  assert.equal(s.link.sent.length, 0, 'a press on a marked clip sent it without asking');
  assert.equal(s.client.entries().length, 0);
});

test('(d) "Send anyway" sends the clip asked about, once, and keeps it out of this Mac’s history and log', async () => {
  const s = setup();
  pb.text = PASSWORD;
  mark();
  const asked = await s.client.send('user');
  const ask = (asked as { ask: string }).ask;
  const r = await s.client.send('user', { confirmMarked: ask });
  assert.ok(r.ok, 'the confirmed send was refused');
  assert.equal(s.link.sent.length, 1);
  assert.equal(s.link.sent[0]!.payload.text, PASSWORD);
  assert.equal(s.client.entries().length, 0, 'a marked clip entered this Mac’s history');
  assert.ok(!logLines.some((l) => l.includes(PASSWORD)));
  assert.ok(logLines.some((l) => l.includes('marked private') && l.includes(`${Buffer.byteLength(PASSWORD)} bytes`)), 'no log line says a marked clip was sent');
  const again = await s.client.send('user', { confirmMarked: ask });
  assert.ok(!again.ok && again.code === 'CLIP_MARKED_CHANGED', 'one answer sent the clip twice');
});

test('(d) the answer is bound to the clip asked about: a changed clipboard, or an older question, sends nothing', async () => {
  const s = setup();
  pb.text = PASSWORD;
  mark();
  const first = (await s.client.send('user')) as { ask: string };
  pb.text = 'a different password';
  const changed = await s.client.send('user', { confirmMarked: first.ask });
  assert.ok(!changed.ok);
  assert.equal(changed.reason, MARKED_CHANGED);
  assert.equal(s.link.sent.length, 0, 'the answer to one clip sent another');
  pb.text = PASSWORD;
  const second = (await s.client.send('user')) as { ask: string };
  const stale = await s.client.send('user', { confirmMarked: first.ask });
  assert.ok(!stale.ok && stale.reason === MARKED_CHANGED, 'an older question’s answer was honoured');
  assert.ok((await s.client.send('user', { confirmMarked: second.ask })).ok, 'control: the current question’s answer sends');
});

test('(d) a press on a marked image asks too; "Send anyway" sends that image and a changed one is refused', async () => {
  const s = setup();
  pb.image = new Uint8Array(3000).fill(4);
  mark();
  const asked = await s.client.send('user');
  assert.ok(!asked.ok && asked.code === 'CLIP_MARKED_ASK', 'a marked image was not asked about');
  assert.equal(s.link.sent.length, 0);
  pb.image = new Uint8Array(3000).fill(5);
  const changed = await s.client.send('user', { confirmMarked: (asked as { ask: string }).ask });
  assert.ok(!changed.ok && changed.reason === MARKED_CHANGED);
  const again = (await s.client.send('user')) as { ask: string };
  const r = await s.client.send('user', { confirmMarked: again.ask });
  assert.ok(r.ok, 'the confirmed image was not sent');
  assert.equal(s.link.sent.filter((x) => x.payload.kind === 'image').length, 1);
  assert.equal(s.client.entries().length, 0, 'a marked image entered this Mac’s history');
});

test('(d) the pane draws the question only for the ask code with a handle, and never for a refusal that merely says so', async () => {
  const askOf = (globalThis as unknown as { clipMarkedAsk(r: unknown): { question: string; handle: string } | null }).clipMarkedAsk;
  const s = setup();
  pb.text = PASSWORD;
  mark();
  const asked = await s.client.send('user');
  assert.deepEqual(askOf(asked), { question: MARKED_ASK, handle: (asked as { ask: string }).ask });
  assert.equal(askOf({ ok: false, reason: MARKED_ASK, code: 'CLIP_MARKED_CHANGED', ask: 'h' }), null, 'a refusal carrying the question’s words drew buttons');
  assert.equal(askOf({ ok: false, reason: MARKED_ASK, code: 'CLIP_MARKED_ASK' }), null, 'a question with no handle drew a button that cannot work');
  assert.equal(askOf({ ok: true, data: { bytes: 3 } }), null);
});

test('(d) an unmarked press is not asked about', async () => {
  const s = setup();
  pb.text = 'ordinary text';
  assert.ok((await s.client.send('user')).ok);
  store.clear();
});
