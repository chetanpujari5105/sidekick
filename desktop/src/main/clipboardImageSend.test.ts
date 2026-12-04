/*
 * Phase D, D6 — the Mac → phone image sender (`docs/phase-d-clip-image-test-plan.md` §2.5).
 *
 * Driven through the real `ClipboardWatcher.poll()` into the real `ClipboardClient.sendImage`, with the
 * *Sync images* switch read from the **real settings store** on an empty profile. The pasteboard is a
 * double: text, marker types, and an image whose full read is counted, so "the image was not read" is a
 * number. Markers are written the way a password manager writes them — **present, with empty data** —
 * and `read()` returns `""` for them, so a value check could not pass here (the Slice 12 fault).
 *
 * What this cannot reach: `electronImageReader` — its routing is tested over a stubbed pasteboard in
 * `clipImageReader.test.ts`, and the type names macOS reports stay unproven until hardware; and the
 * `main.ts` closure that writes the Activity row.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { CLIP_IMAGE_MAX_BYTES, CLIP_IMAGE_NOT_NEGOTIATED, CLIP_IMAGE_THUMB_MAX_BYTES, CLIP_IMAGE_THUMB_MAX_EDGE, buildClipImage, imageTooLargeSentence, makeThumb, watcherSentence } from '../shared/clipImage';
import { MARKER_TYPES } from '../shared/clipWatchPolicy';
import type { ImageRead, ImageReader } from './clipImageReader';
import '../shared/clipLink';
import '../renderer/clipboard';

const pb = {
  text: '',
  markers: new Set<string>(),
  image: null as null | { data: Uint8Array; mime: 'image/png' | 'image/jpeg' } | { unsupported: string; raw: Uint8Array },
  reads: 0,
};
const logLines: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'clip-send-'));
const electron = {
  app: { getPath: () => userData, getVersion: () => '0.0.0-test', isPackaged: false },
  ipcMain: { on: () => {}, handle: () => {} },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.text = t; },
    has: (t: string) => pb.markers.has(t),
    read: () => '', // a marker carries empty data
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
const { store } = require('./store') as typeof import('./store');
/* eslint-enable @typescript-eslint/no-require-imports */
const row = globalThis as unknown as { clipRowText(e: Record<string, unknown>): { body: string; muted: boolean } };

const THUMB = { mime: 'image/jpeg' as const, width: 64, height: 48, data: new Uint8Array(80).fill(5) };
const reader: ImageReader = {
  present: () => pb.image !== null,
  marked: () => MARKER_TYPES.some((t) => electron.clipboard.has(t)),
  read: (): ImageRead => {
    pb.reads += 1;
    const img = pb.image;
    if (!img) return { ok: false, reason: 'none' };
    if ('unsupported' in img) return { ok: false, reason: 'unsupportedFormat', format: img.unsupported, sha256: sha(img.raw) };
    return { ok: true, mime: img.mime, width: 640, height: 480, data: img.data, thumb: THUMB };
  },
};
const sha = (d: Uint8Array) => createHash('sha256').update(d).digest('hex');
const pixels = (seed: number, n = 5000) => new Uint8Array(n).map((_, i) => (i * seed) % 251);

function setup(negotiated: Record<string, number> = { 'clip.image': 1 }) {
  pb.text = ''; pb.markers.clear(); pb.image = null; pb.reads = 0; logLines.length = 0;
  const link = {
    sent: [] as Array<{ type: string; payload: Record<string, unknown> }>,
    isConnected: () => true,
    negotiated: () => negotiated,
    ack: { applied: true } as Record<string, unknown>,
    /** The phone answering with an `error`, built exactly as `link.ts` builds it; `code: null` is a timeout (no answer). */
    refuse: null as null | { code: string | null; message: string },
    request: async (type: string, payload: Record<string, unknown>) => {
      link.sent.push({ type, payload });
      if (link.refuse) {
        const { code, message } = link.refuse;
        if (code === null) throw new Error(message);
        throw Object.assign(new Error(`${code}: ${message}`), { code, phoneMessage: message });
      }
      return { type: 'ack', payload: link.ack };
    },
  };
  const client = new ClipboardClient(() => link as never, () => {}, () => {}, {
    session: () => 'session-1',
    syncImages: () => store.get('syncImages'),
    imageReader: reader,
  });
  const watcher = new ClipboardWatcher(() => true, () => client.send('automatic'), () => client.sendImage('automatic'));
  const images = () => link.sent.filter((s) => s.payload.kind === 'image');
  const texts = () => link.sent.filter((s) => s.payload.kind === 'text');
  return { client, watcher, link, images, texts };
}

test('D6: Sync images is off on a fresh install, read from the real store with nothing saved', () => {
  store.clear();
  assert.equal(store.get('syncImages'), false);
});

test('D6: switch off — the watcher sends no image, reads no image and says nothing; text in the same poll is sent', async () => {
  store.clear();
  const s = setup();
  pb.text = 'copied text';
  await s.watcher.poll();
  assert.equal(s.texts().length, 1, 'control: text is sent by the same watcher');
  pb.text = '';
  pb.image = { data: pixels(3), mime: 'image/png' };
  await s.watcher.poll();
  await s.watcher.poll();
  assert.equal(s.images().length, 0, 'an image was sent with Sync images off');
  assert.equal(pb.reads, 0, 'the image was read with Sync images off');
  assert.ok(!logLines.some((l) => l.includes('Not sending an image')), 'a sentence was said with the switch off');
  assert.ok(!s.client.entries().some((e) => e.kind === 'image'));
});

test('D6: switch on — the same image is sent once, and an unchanged image is not re-sent on the next poll', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  pb.image = { data: pixels(3), mime: 'image/png' };
  await s.watcher.poll();
  await s.watcher.poll();
  assert.equal(s.images().length, 1);
  assert.equal(s.images()[0]!.payload.sha256, sha(pixels(3)));
  const sent = s.client.entries()[0] as unknown as Record<string, unknown>;
  assert.match(row.clipRowText(sent).body, /640 × 480 .* sent to the phone/);
  store.clear();
});

test('D6: the button sends an image whatever the switch says, and prefers text when both are there', async () => {
  store.clear();
  const s = setup();
  pb.image = { data: pixels(4), mime: 'image/jpeg' };
  const r = await s.client.send('user');
  assert.ok(r.ok, 'the button did not send the image with the switch off');
  assert.equal(s.images().length, 1);
  pb.text = 'words beside a rendered picture';
  await s.client.send('user');
  assert.equal(s.texts().length, 1, 'text beside an image is sent as text');
  assert.equal(s.images().length, 1, 'an image was sent although there was text');
});

test('D6: a marked image (present type, empty data) is never sent or read by the watcher; a press asks first (ruling d) and sends nothing', async () => {
  store.clear();
  store.set('syncImages', true);
  for (const marker of MARKER_TYPES) {
    const s = setup();
    pb.image = { data: pixels(5), mime: 'image/png' };
    pb.markers.add(marker);
    assert.equal(electron.clipboard.read(), '', 'fixture: the marker carries empty data, as a password manager writes it');
    await s.watcher.poll();
    assert.equal(pb.reads, 0, `${marker}: the watcher read a marked image`);
    const pressed = await s.client.send('user');
    assert.ok(!pressed.ok && pressed.code === 'CLIP_MARKED_ASK', `${marker}: the button did not ask`);
    assert.equal(s.images().length, 0);
    assert.deepEqual(s.client.entries(), []);
  }
  const control = setup();
  pb.image = { data: pixels(5), mime: 'image/png' };
  assert.ok((await control.client.send('user')).ok, 'control: the same image unmarked is sent');
  store.clear();
});

test('D6: echo — the image the phone just sent is never pushed back, by the button or the watcher', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  const data = pixels(6);
  const built = buildClipImage({ mime: 'image/png', width: 640, height: 480, data, thumb: THUMB, atMs: 1, source: 'phone' });
  assert.ok(built.ok);
  assert.deepEqual(s.client.onPush({ ...built.payload, origin: 'manual' } as unknown as Record<string, unknown>), { ok: true });
  pb.image = { data, mime: 'image/png' };
  const pressed = await s.client.send('user');
  await s.watcher.poll();
  assert.ok(!pressed.ok && pressed.code === 'IMAGE_ECHO');
  assert.equal(s.images().length, 0);
  pb.image = { data: pixels(7), mime: 'image/png' };
  assert.ok((await s.client.send('user')).ok, 'control: a different image is sent');
  store.clear();
});

test('D6: over 8 MiB is refused before sending, and the watcher says so once per image, not once per poll', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  const big = new Uint8Array(CLIP_IMAGE_MAX_BYTES + 1).fill(1);
  pb.image = { data: big, mime: 'image/png' };
  for (let i = 0; i < 3; i++) await s.watcher.poll();
  const said = () => s.client.entries().filter((e) => e.image?.refused).length;
  assert.equal(s.images().length, 0);
  assert.equal(said(), 1, 'the sentence was repeated per poll');
  assert.equal(logLines.filter((l) => l.includes('Not sending an image (automatic)')).length, 1);
  assert.equal(s.client.entries()[0]!.image?.refused, imageTooLargeSentence(CLIP_IMAGE_MAX_BYTES + 1));
  const other = new Uint8Array(CLIP_IMAGE_MAX_BYTES + 2).fill(2);
  pb.image = { data: other, mime: 'image/png' };
  await s.watcher.poll();
  assert.equal(said(), 2, 'a different image did not get its own sentence');
  const pressed = await s.client.send('user');
  const again = await s.client.send('user');
  assert.ok(!pressed.ok && !again.ok && pressed.reason === again.reason && pressed.code === 'IMAGE_TOO_LARGE' && again.code === 'IMAGE_TOO_LARGE', 'a press must always answer');
  store.clear();
});

test('D6: an unconvertible format is refused with the contract sentence, once per image', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  pb.image = { unsupported: 'HEIF', raw: pixels(8) };
  await s.watcher.poll();
  await s.watcher.poll();
  const refused = s.client.entries().filter((e) => e.image?.refused);
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.image?.refused, 'This image is in a format Sidekick can’t copy (HEIF). Nothing was sent.');
  assert.equal(s.images().length, 0);
  store.clear();
});

test('D6: a phone without clip.image — the gate refuses before the image is read', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup({ 'share.file': 1 });
  pb.image = { data: pixels(9), mime: 'image/png' };
  const r = await s.client.sendImage('automatic');
  assert.ok(!r.ok && r.code === 'CLIP_IMAGE_NOT_NEGOTIATED');
  assert.equal(pb.reads, 0, 'the image was read and encoded for a phone that cannot take it');
  assert.equal(s.images().length, 0);
  store.clear();
});

test('D6: the 12.4 MB sentence reads as the contract writes it', () => {
  assert.equal(
    imageTooLargeSentence(Math.round(12.4 * 1024 * 1024)),
    'This image is 12.4 MB. The clipboard can carry images up to 8 MB, so nothing was sent. Send it as a file instead.',
  );
});

test('D6: a thumbnail always fits 256 px and 32 KiB, stepping quality then edge, PNG for transparency', () => {
  const calls: string[] = [];
  // A busy image: bytes grow with area and quality, so the first tries are too big.
  const encode = (w: number, h: number, mime: string, q: number) => {
    calls.push(`${mime} ${w}x${h} q${q}`);
    return new Uint8Array(Math.round((w * h * q) / 40));
  };
  const t = makeThumb(4032, 3024, false, encode);
  assert.ok(t);
  assert.ok(t.data.byteLength <= CLIP_IMAGE_THUMB_MAX_BYTES && Math.max(t.width, t.height) <= CLIP_IMAGE_THUMB_MAX_EDGE);
  assert.equal(t.mime, 'image/jpeg');
  assert.ok(calls.length > 1, 'control: the first try was too big, so stepping was exercised');
  assert.equal(makeThumb(800, 600, true, encode)?.mime, 'image/png');
  // Busier still: no JPEG quality fits at 256 px, so only the edge step can make it fit.
  const busier = makeThumb(4032, 3024, false, (w, h, _m, q) => new Uint8Array(Math.round((w * h * q) / 10)));
  assert.ok(busier && busier.data.byteLength <= CLIP_IMAGE_THUMB_MAX_BYTES && busier.width < 256, 'the edge did not step down');
  assert.equal(makeThumb(800, 600, false, () => new Uint8Array(CLIP_IMAGE_THUMB_MAX_BYTES + 1)), null);
});

/*
 * The owner's ruling (a), 2026-11-13: the not-negotiated sentence is said **once per connection by the
 * watcher**, and **every press explains itself**. Driven through the real watcher and client, and the
 * watcher's "does this result speak?" rule is the production function `main.ts` calls, not a copy.
 */
test('(a) the watcher says "can’t receive images yet" once per connection; every press always answers with it', async () => {
  store.clear();
  store.set('syncImages', true);
  let session = 'session-1';
  const s = setup({ 'share.file': 1 });
  const client = new ClipboardClient(() => s.link as never, () => {}, () => {}, {
    session: () => session,
    syncImages: () => store.get('syncImages'),
    imageReader: reader,
  });
  const spoken: string[] = [];
  const watcher = new ClipboardWatcher(() => true, () => client.send('automatic'), async () => {
    const r = await client.sendImage('automatic');
    const said = watcherSentence(r);
    if (said !== null) spoken.push(said);
    return r;
  });
  pb.image = { data: pixels(21), mime: 'image/png' };
  for (let i = 0; i < 3; i++) await watcher.poll();
  assert.deepEqual(spoken, [CLIP_IMAGE_NOT_NEGOTIATED], 'the watcher spoke more or less than once on one connection');

  const first = await client.send('user');
  const second = await client.send('user');
  for (const [name, r] of [['first press', first], ['second press', second]] as const) {
    assert.ok(!r.ok, `${name} sent`);
    assert.equal(r.reason, CLIP_IMAGE_NOT_NEGOTIATED, `${name} did not explain itself`);
  }
  assert.equal(s.images().length, 0);

  session = 'session-2';
  await watcher.poll();
  await watcher.poll();
  assert.deepEqual(spoken, [CLIP_IMAGE_NOT_NEGOTIATED, CLIP_IMAGE_NOT_NEGOTIATED], 'a new connection did not say it again, or said it twice');
  store.clear();
});

test('(a) a press after the watcher refused an image still answers with the sentence, for size and format too', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  for (const [image, sentence] of [
    [{ unsupported: 'HEIF', raw: pixels(22) }, 'This image is in a format Sidekick can’t copy (HEIF). Nothing was sent.'],
    [{ data: new Uint8Array(CLIP_IMAGE_MAX_BYTES + 3).fill(4), mime: 'image/png' as const }, imageTooLargeSentence(CLIP_IMAGE_MAX_BYTES + 3)],
  ] as const) {
    pb.image = image as typeof pb.image;
    await s.watcher.poll();
    await s.watcher.poll();
    for (let i = 0; i < 2; i++) {
      const r = await s.client.send('user');
      assert.ok(!r.ok);
      assert.equal(r.reason, sentence, `press ${i + 1} did not explain itself`);
    }
  }
  store.clear();
});

test('238: an OFFER ack is reported as offered for text and for an image — not as "did not apply", and not as a warning', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  s.link.ack = { applied: false, arrival: 'OFFER' };
  pb.text = 'copied text';
  const text = await s.client.send('automatic');
  assert.ok(text.ok);
  assert.equal(text.data.arrival, 'offered');
  pb.text = '';
  pb.image = { data: pixels(9), mime: 'image/png' };
  const image = await s.client.sendImage('automatic');
  assert.ok(image.ok);
  assert.equal(image.data.arrival, 'offered');
  const pushes = logLines.filter((l) => l.includes('clip.push → phone'));
  assert.equal(pushes.length, 2, `control: both pushes logged — ${pushes.join(' | ')}`);
  for (const l of pushes) {
    assert.ok(l.includes('offered on the phone — waiting for a tap there'), l);
    assert.ok(l.includes(' I [clipboard]'), `an offer was logged at warning level: ${l}`);
    assert.ok(!l.includes('NOT applied'), l);
  }
});

/*
 * The phone's refusal of an image this Mac pushed. Read from code, not on hardware: the phone answers
 * `error BAD_REQUEST` with its own sentence for an image it cannot take (`ClipboardPayloads.pushGate`,
 * `IMAGE_UNSUPPORTED` and `IMAGE_DAMAGED` alike). The sentence here is deliberately not the phone's text:
 * the Mac must pass on whatever the phone said, not a copy of it.
 */
const PHONE_SAYS = 'A sentence only the phone wrote (image/png). Nothing was kept.';

test('B11: the phone\'s "unsupported" reply to a press — its sentence comes back as said, nothing is counted as sent, and a second press asks again', async () => {
  store.clear();
  const s = setup();
  s.link.refuse = { code: 'BAD_REQUEST', message: PHONE_SAYS };
  pb.image = { data: pixels(31), mime: 'image/png' };
  for (let i = 1; i <= 2; i++) {
    const r = await s.client.send('user');
    assert.ok(!r.ok, `press ${i} reported a refused image as sent`);
    assert.equal(r.reason, PHONE_SAYS, `press ${i} did not pass on the phone's sentence`);
    assert.equal(r.code, 'BAD_REQUEST');
    assert.equal(s.images().length, i, `press ${i} did not reach the wire — a press always asks`);
  }
  assert.ok(!s.client.entries().some((e) => e.kind === 'image' && !e.image?.refused), 'a refused image is in the history as sent');
  assert.ok(!logLines.some((l) => l.includes('clip.push → phone: image')), 'a refused image was logged as pushed');
  // Control: the same press with the phone accepting is sent and kept, so the absences above are about the refusal.
  s.link.refuse = null;
  const ok = await s.client.send('user');
  assert.ok(ok.ok);
  assert.ok(s.client.entries().some((e) => e.kind === 'image' && !e.image?.refused));
});

test('268: an image the phone refused is not re-sent by the watcher on every poll — said once, a different image still goes', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  s.link.refuse = { code: 'BAD_REQUEST', message: PHONE_SAYS };
  pb.image = { data: pixels(33), mime: 'image/png' };
  const first = await s.client.sendImage('automatic');
  assert.ok(!first.ok);
  assert.equal(first.reason, PHONE_SAYS);
  assert.equal(watcherSentence(first), PHONE_SAYS, 'the watcher has no voice for the phone\'s refusal: nothing reaches the Activity pane');
  for (let i = 0; i < 4; i++) await s.watcher.poll();
  assert.equal(s.images().length, 1, `the refused image was pushed ${s.images().length} times — once per poll`);
  const again = await s.client.sendImage('automatic');
  assert.ok(!again.ok);
  assert.equal(watcherSentence(again), null, 'the refusal was said again for the same image');
  const rows = s.client.entries().filter((e) => e.image?.refused);
  assert.equal(rows.length, 1, 'the refusal was not in the history once');
  assert.equal(rows[0]!.image?.refused, PHONE_SAYS);
  // A press of the same image still asks, whatever the watcher was told.
  const pressed = await s.client.send('user');
  assert.ok(!pressed.ok && pressed.reason === PHONE_SAYS);
  assert.equal(s.images().length, 2, 'a press did not reach the wire after the watcher was refused');
  // A different image is its own attempt.
  pb.image = { data: pixels(34), mime: 'image/png' };
  await s.watcher.poll();
  assert.equal(s.images().length, 3, 'a different image was held back by the first one\'s refusal');
  store.clear();
});

test('268, control: no answer (a timeout) is not a refusal — the watcher tries the same image again', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  s.link.refuse = { code: null, message: 'clip.push timed out after 10000ms' };
  pb.image = { data: pixels(35), mime: 'image/png' };
  await s.watcher.poll();
  await s.watcher.poll();
  assert.equal(s.images().length, 2, 'a missing answer was treated as the phone saying no');
  assert.equal(s.client.entries().filter((e) => e.image?.refused).length, 0, 'a timeout was drawn as a refusal');
  store.clear();
});

test('268: after the link drops, the refused image is tried once more on the new connection', async () => {
  store.clear();
  store.set('syncImages', true);
  const s = setup();
  s.link.refuse = { code: 'BAD_REQUEST', message: PHONE_SAYS };
  pb.image = { data: pixels(36), mime: 'image/png' };
  await s.watcher.poll();
  await s.watcher.poll();
  assert.equal(s.images().length, 1);
  s.client.clear();
  await s.watcher.poll();
  await s.watcher.poll();
  assert.equal(s.images().length, 2, 'a new connection did not try the image once, or tried it every poll');
  store.clear();
});
