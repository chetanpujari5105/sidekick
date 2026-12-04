/*
 * DEC-02 A — docs/protocol.md → The echo → *The connect that completes pairing* (PKT-006, `7a37fc6`).
 *
 * On the connect at which this Mac stores a new pairing, the real `ClipboardClient` arms its unchanged
 * rule with what the pasteboard holds, without sending it. Driven through the real client and the real
 * `ClipboardWatcher.poll()`; the pasteboard and the link are doubles, and every clipboard string here is
 * synthetic.
 *
 * The order the tests replay is main.ts's: a non-connected status tick runs `clip.clear()` (so the
 * interlock's last-sent is empty when pairing starts) → `link.ts` emits PAIRED_THIS_CONNECT_EVENT inside
 * the pairing branch of `onHelloAck`, before `setPhase('connected')` → the watcher's first poll. No
 * `clip.clear()` runs between the last two, because main.ts calls it on non-connected ticks only.
 *
 * What this cannot reach: the one-line listener in main.ts that connects the event to `pairedJustNow`
 * (read from code), and a real phone's clipboard. That the event fires once, on the pairing connect
 * only, and before the first `connected` status, is `pairingV2Link.test.ts`.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ImageRead, ImageReader } from './clipImageReader';

const pb = {
  text: '',
  image: null as null | Uint8Array,
  imageReads: 0,
};
const logLines: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'clip-first-connect-'));
const electron = {
  app: { getPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false },
  ipcMain: { on: () => {}, handle: () => {} },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.text = t; },
    has: () => false,
    read: () => '',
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
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
const { ClipboardWatcher } = require('./clipboardWatcher') as typeof import('./clipboardWatcher');
/* eslint-enable @typescript-eslint/no-require-imports */

const THUMB = { mime: 'image/jpeg' as const, width: 64, height: 48, data: new Uint8Array(80).fill(5) };
const reader: ImageReader = {
  present: () => pb.image !== null,
  marked: () => false,
  read: (): ImageRead => {
    pb.imageReads += 1;
    if (!pb.image) return { ok: false, reason: 'none' };
    return { ok: true, mime: 'image/png', width: 640, height: 480, data: pb.image, thumb: THUMB };
  },
};
const pixels = (seed: number, n = 5000) => new Uint8Array(n).map((_, i) => (i * seed) % 251);

/** Synthetic, distinctive, and never a real clipboard: the log check below searches for it. */
const BEFORE_PAIRING = 'synthetic-before-pairing-7f3a';
const AFTER_PAIRING = 'synthetic-after-pairing-91c2';

function setup(opts: { syncImages?: boolean } = {}) {
  pb.text = ''; pb.image = null; pb.imageReads = 0; logLines.length = 0;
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
    session: () => 'session-1',
    syncImages: () => opts.syncImages ?? false,
    imageReader: reader,
  });
  const watcher = new ClipboardWatcher(() => true, () => client.send('automatic'), () => client.sendImage('automatic'));
  const pushes = (kind: 'text' | 'image') => link.sent.filter((s) => s.type === 'clip.push' && s.payload.kind === kind).length;
  return { client, watcher, link, pushes };
}

/** main.ts's order on a pairing connect: a non-connected tick clears, then the link's event, then polls. */
function pairingConnect(client: InstanceType<typeof ClipboardClient>): void {
  client.clear();
  client.pairedJustNow();
}

test('pairing connect (clear on the connecting tick, event before the first connected status, then the first poll): the clipboard already there is not pushed', async () => {
  const { client, watcher, pushes } = setup();
  pb.text = BEFORE_PAIRING;
  pairingConnect(client);
  const result = await client.send('automatic');
  assert.equal(result.ok, false, 'the first automatic send after pairing is refused');
  assert.match(String((result as { reason: string }).reason), /already the last thing sent/, 'refused by the unchanged rule');
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes('text'), 0, 'no clip.push reached the link');
});

test('pairing connect, then a new copy on the Mac: the new copy is pushed once', async () => {
  const { client, watcher, pushes } = setup();
  pb.text = BEFORE_PAIRING;
  pairingConnect(client);
  await watcher.poll();
  pb.text = AFTER_PAIRING;
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes('text'), 1, 'exactly one push, of the copy made after pairing');
});

test('pairing connect, then a press of Send this Mac\'s clipboard: the user trigger still sends the unchanged clipboard', async () => {
  const { client, pushes } = setup();
  pb.text = BEFORE_PAIRING;
  pairingConnect(client);
  const result = await client.send('user');
  assert.equal(result.ok, true, 'a press is not overruled by the arming');
  assert.equal(pushes('text'), 1);
});

test('reconnect to the already-paired phone (a drop clears, no pairing event): the clipboard is pushed once, as before', async () => {
  const { client, watcher, pushes } = setup();
  pb.text = BEFORE_PAIRING;
  client.clear(); // the drop and the reconnect's connecting ticks; no PAIRED_THIS_CONNECT_EVENT on a reconnect
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes('text'), 1, 'one push on the reconnect, unchanged behaviour');
});

test('a drop after a pairing connect clears the arming: the next connect pushes once, as before', async () => {
  const { client, watcher, pushes } = setup();
  pb.text = BEFORE_PAIRING;
  pairingConnect(client);
  await watcher.poll();
  assert.equal(pushes('text'), 0, 'control: nothing on the pairing connect');
  client.clear(); // the link dropped; the reconnect is an ordinary connect
  await watcher.poll();
  assert.equal(pushes('text'), 1, 'the reconnect behaves as it always has');
});

test('pairing connect with Sync images on and an image on the pasteboard: the image is not pushed; a new image is', async () => {
  const { client, watcher, pushes } = setup({ syncImages: true });
  pb.image = pixels(3);
  pairingConnect(client);
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes('image'), 0, 'the image already there is not pushed');
  pb.image = pixels(7);
  await watcher.poll();
  assert.equal(pushes('image'), 1, 'an image copied after pairing is pushed');
});

/*
 * Text AND an image on the pasteboard at pairing (Office and Pages put a rendered image beside copied
 * text). `pairedJustNow` arms only the text, by its `!text` guard, and that is safe only because the
 * watcher never tries an image while text is present (`why === 'empty'`) and `send('automatic')` never
 * hands off to `sendImage`. The guard restates that order; this test is what ties the two together.
 */
test('pairing connect with text and an image on the pasteboard, Sync images on: neither is pushed; a new text copy sends text only', async () => {
  const { client, watcher, pushes } = setup({ syncImages: true });
  pb.text = BEFORE_PAIRING;
  pb.image = pixels(3);
  pairingConnect(client);
  await watcher.poll();
  await watcher.poll();
  await watcher.poll();
  assert.equal(pushes('text'), 0, 'the text already there is not pushed');
  assert.equal(pushes('image'), 0, 'the image beside it is not pushed on the first polls either');
  assert.equal(pb.imageReads, 0, 'with text present, nothing reads the image at all');
  pb.text = AFTER_PAIRING;
  await watcher.poll();
  assert.equal(pushes('text'), 1, 'a text copy made after pairing is pushed');
  assert.equal(pushes('image'), 0, 'and the image still is not');
});

test('pairing connect with Sync images off: the arming reads no image at all', () => {
  const { client } = setup({ syncImages: false });
  pb.image = pixels(3);
  pairingConnect(client);
  assert.equal(pb.imageReads, 0, 'no image read when the watcher would never send one');
});

test('the arming writes no clipboard text to any log line', async () => {
  const { client, watcher } = setup();
  pb.text = BEFORE_PAIRING;
  pairingConnect(client);
  await watcher.poll();
  assert.ok(logLines.length > 0, 'control: the arming logged something');
  assert.ok(logLines.some((l) => l.includes('pairing')), 'control: the arming line is among them');
  assert.equal(logLines.filter((l) => l.includes(BEFORE_PAIRING)).length, 0, 'no line carries the clipboard text');
});
