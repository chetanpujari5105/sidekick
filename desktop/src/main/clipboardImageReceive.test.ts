/*
 * Phase D, D4 — the Mac's receiver checks (`docs/phase-d-clip-image-test-plan.md` §2.4). Driven through
 * the real `ClipboardClient.onPush` with Electron's clipboard stubbed as an observable pasteboard: "writes
 * nothing" is read off the pasteboard double's recorded writes and the client's own history, never off a
 * return value. "Not decoded" is read off a spy on base64 decoding.
 *
 * The wire reply these refusals produce (ruling b — `BAD_REQUEST` with the sentence, on a negotiated
 * session) is counted in `clipboardImageOffer.test.ts`; here the refusal is `onPush`'s return value, the
 * history entry and the log line.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClipImage, CLIP_IMAGE_MAX_BYTES } from '../shared/clipImage';
import { clipArrivalActivityLabel } from './clipOffers';
import '../shared/clipLink';
import '../renderer/clipboard';

const pasteboard = { text: 'on the Mac', writes: [] as string[] };
const logLines: string[] = [];
const userData = mkdtempSync(join(tmpdir(), 'clip-recv-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: {
    readText: () => pasteboard.text,
    writeText: (t: string) => { pasteboard.writes.push(t); pasteboard.text = t; },
    writeImage: () => { pasteboard.writes.push('<image>'); },
    read: () => '', has: () => false, availableFormats: () => [],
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
console.log = (...args: unknown[]) => logLines.push(args.map(String).join(' '));
console.warn = (...args: unknown[]) => logLines.push(args.map(String).join(' '));
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
const row = globalThis as unknown as { clipRowText(entry: Record<string, unknown>): { body: string; muted: boolean } };

function client(link: unknown = null) {
  pasteboard.writes.length = 0;
  logLines.length = 0;
  return new ClipboardClient(() => link as never, () => {});
}

/** A real image payload as a phone would build it: digest and length true. */
function realImage() {
  const built = buildClipImage({
    mime: 'image/png', width: 64, height: 48, data: new Uint8Array(4000).map((_, i) => i % 251),
    thumb: { mime: 'image/jpeg', width: 64, height: 48, data: new Uint8Array(60).fill(9) },
    atMs: 7, source: 'phone',
  });
  assert.ok(built.ok);
  return { ...built.payload, origin: 'manual' } as unknown as Record<string, unknown>;
}

/** Counts base64 decodes of strings at least `min` long while `fn` runs. */
function base64DecodesDuring(min: number, fn: () => void): number {
  const real = Buffer.from;
  let n = 0;
  (Buffer as unknown as { from: unknown }).from = function (this: unknown, ...args: unknown[]) {
    if (args[1] === 'base64' && typeof args[0] === 'string' && (args[0] as string).length >= min) n += 1;
    return (real as (...a: unknown[]) => Buffer).apply(Buffer, args);
  };
  try { fn(); } finally { (Buffer as unknown as { from: unknown }).from = real; }
  return n;
}

test('D4: same length, wrong digest — refused, one damaged entry, nothing written', () => {
  const good = realImage();
  const data = Buffer.from(good.data as string, 'base64');
  data[100] = data[100]! ^ 0xff; // one byte flipped: the length still matches
  const damaged = { ...good, data: data.toString('base64') };
  const c = client();
  const outcome = c.onPush(damaged);
  assert.deepEqual(outcome, { ok: false, code: 'BAD_REQUEST', reason: 'imageDamaged' });
  assert.deepEqual(pasteboard.writes, [], 'a damaged image reached the pasteboard');
  const held = c.entries();
  assert.equal(held.length, 1, 'expected exactly the refused entry');
  assert.equal(held[0]!.image?.damaged, true);
  assert.equal(held[0]!.image?.thumbUrl, null, 'a damaged image drew its thumbnail');
  assert.equal(row.clipRowText(held[0] as unknown as Record<string, unknown>).body,
    'An image from your phone arrived damaged and was not copied. Send it again from the phone.');
  assert.ok(logLines.some((l) => l.includes('arrived damaged (digest check failed)')), 'no refusal line');
});

test('D4, control: the same image with its true digest is kept and not marked damaged', () => {
  const c = client();
  assert.deepEqual(c.onPush(realImage()), { ok: true });
  const held = c.entries();
  assert.equal(held.length, 1);
  assert.equal(held[0]!.image?.damaged, undefined);
  assert.notEqual(held[0]!.image?.thumbUrl, null);
  assert.deepEqual(pasteboard.writes, [], 'the Mac still applies no image before D9');
});

test('D4: a sender that declares fewer bytes than it sends is refused from the base64 length, without decoding', () => {
  const good = realImage();
  const longer = Buffer.concat([Buffer.from(good.data as string, 'base64'), Buffer.alloc(3000, 1)]).toString('base64');
  const c = client();
  let outcome: unknown;
  const decodes = base64DecodesDuring(longer.length, () => { outcome = c.onPush({ ...good, data: longer }); });
  assert.deepEqual(outcome, { ok: false, code: 'BAD_REQUEST', reason: 'imageDamaged' });
  assert.equal(decodes, 0, 'the oversized data was decoded before it was refused');
  assert.ok(logLines.some((l) => l.includes('(length check failed)')));
  assert.deepEqual(pasteboard.writes, []);
});

test('D4: over the 8 MiB limit is refused before its data is decoded, and nothing is kept', () => {
  const big = Buffer.alloc(CLIP_IMAGE_MAX_BYTES + 1, 3).toString('base64');
  const c = client();
  let outcome: unknown;
  const decodes = base64DecodesDuring(big.length, () => {
    outcome = c.onPush({ ...realImage(), bytes: CLIP_IMAGE_MAX_BYTES + 1, data: big });
  });
  assert.deepEqual(outcome, { ok: false, code: 'BAD_REQUEST', reason: 'imageTooLarge' });
  assert.equal(decodes, 0, 'an over-limit image was decoded');
  assert.deepEqual(c.entries(), [], 'an over-limit image was kept');
  assert.deepEqual(pasteboard.writes, []);
  // Control, so the zero above means something: the spy does see a decode of the same size.
  assert.equal(base64DecodesDuring(big.length, () => Buffer.from(big, 'base64')), 1);
});

test('D4: the refusal lines carry neither digest, nor the data, nor the thumbnail', () => {
  const good = realImage();
  const data = Buffer.from(good.data as string, 'base64');
  data[0] = data[0]! ^ 0xff;
  const c = client();
  c.onPush({ ...good, data: data.toString('base64') });
  const actual = require('node:crypto').createHash('sha256').update(data).digest('hex') as string;
  const written = logLines.join('\n');
  assert.ok(written.includes('arrived damaged'), 'control: the refusal line is in what was captured');
  for (const secret of [(good.sha256 as string).slice(0, 8), actual.slice(0, 8), (good.thumb as { data: string }).data, data.toString('base64').slice(0, 24)]) {
    assert.ok(!written.includes(secret), `the log carries ${secret.slice(0, 12)}…`);
  }
});

test('D4, control: a clip.history frame of image rows, which carry no data, is not marked damaged', async () => {
  const { data: _data, ...noData } = realImage();
  const link = { isConnected: () => true, request: async () => ({ type: 'clip.history', payload: { entries: [noData], hasMore: false } }) };
  const result = await client(link).phoneHistory();
  assert.ok(result.ok);
  assert.equal(result.data[0]!.image?.damaged, undefined);
});

test('D4: the Activity row says refused for a refused image, and main.ts draws it from onPush’s outcome', () => {
  assert.equal(clipArrivalActivityLabel({ ok: false, reason: 'imageDamaged' }, 'offer'), 'Refused from phone — image arrived damaged');
  assert.equal(clipArrivalActivityLabel({ ok: false, reason: 'imageTooLarge' }, 'apply'), 'Refused from phone — image over the 8 MB limit');
  assert.equal(clipArrivalActivityLabel({ ok: true }, 'apply'), 'Received from phone');
  assert.equal(clipArrivalActivityLabel({ ok: true }, 'offer'), 'Offered from phone — not copied');
  const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
  assert.ok(main.includes('const outcome = clip.onPush(message.payload, message.id);'), 'the push is no longer handed its envelope id, so ruling (b) cannot answer it');
  assert.ok(main.includes('clipArrivalActivityLabel(outcome, clipArrivalAction('));
});
