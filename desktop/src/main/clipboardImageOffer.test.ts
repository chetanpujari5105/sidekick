/*
 * Phase D, D9 — the Mac as the receiver of a phone's image (`docs/phase-d-clip-image-test-plan.md` §2.7,
 * `docs/protocol.md` → *Phone → Mac: manual send only* and *The phone's image push is a request with a
 * reply*). Driven through the real `ClipboardClient.onPush`, `copyOffer`, `restore`, `clear` and
 * `sendImage`, with Electron's clipboard stubbed as an observable pasteboard and a fake link whose
 * replies are **counted on the wire it was handed**, not read off a return value.
 *
 * What this cannot reach: macOS's pasteboard. "Written as PNG, unconverted" is a statement about the
 * call this code makes (`writeBuffer('public.png', bytes)`); whether another app pastes those bytes is a
 * hardware reading, taken through `NSPasteboard`, not through Chromium.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildClipImage, CLIP_IMAGE_MAX_BYTES } from '../shared/clipImage';
import '../shared/clipLink';
import { clipArrivalAction, clipArrivalActivityLabel } from './clipOffers';

/** The pasteboard double. One writer at a time, like the real one: a write replaces everything. */
const pb = {
  text: 'what the Mac had' as string,
  image: null as { type: string; data: Buffer } | null,
  writes: [] as string[],
};
const userData = mkdtempSync(join(tmpdir(), 'clip-offer-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: {
    readText: () => pb.text,
    writeText: (t: string) => { pb.writes.push(`text:${t.length}`); pb.text = t; pb.image = null; },
    writeBuffer: (type: string, data: Buffer) => { pb.writes.push(`buffer:${type}`); pb.image = { type, data: Buffer.from(data) }; pb.text = ''; },
    writeImage: () => { pb.writes.push('writeImage'); },
    read: () => '', has: () => false, availableFormats: () => [],
  },
};
const moduleWithLoad = Module as unknown as { _load: (r: string, ...rest: unknown[]) => unknown };
const realLoad = moduleWithLoad._load;
moduleWithLoad._load = function (r: string, ...rest: unknown[]) {
  if (r === 'electron') return electron;
  return realLoad.call(this, r, ...rest);
};
const logLines: string[] = [];
const realLog = console.log;
const realWarn = console.warn;
console.log = (...a: unknown[]) => logLines.push(a.map(String).join(' '));
console.warn = (...a: unknown[]) => logLines.push(a.map(String).join(' '));
process.on('exit', () => { console.log = realLog; console.warn = realWarn; });

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { CLIP_IMAGE_DAMAGED_FROM_PHONE, CLIP_IMAGE_ON_PHONE } = require('../shared/clipImage') as typeof import('../shared/clipImage');

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

/**
 * What the watcher would read back after a Copy. **Deliberately not the bytes that were written** — macOS
 * hands a reader a re-encoding often enough that an echo armed from the arrival's digest alone would let
 * the watcher push the image straight back. Same pixels, different bytes.
 */
const reencode = (b: Buffer) => Buffer.concat([b, Buffer.from('re-encoded by the pasteboard')]);

function fakeReader() {
  return {
    present: () => pb.image !== null,
    marked: () => false,
    read: () => {
      if (!pb.image) return { ok: false as const, reason: 'none' as const };
      const data = new Uint8Array(reencode(pb.image.data));
      return {
        ok: true as const, mime: 'image/png' as const, width: 64, height: 48, data,
        thumb: { mime: 'image/jpeg' as const, width: 64, height: 48, data: new Uint8Array(60).fill(9) },
      };
    },
  };
}

type Wire = { id: string; type: 'ack' | 'error'; payload: Record<string, unknown> };

function fakeLink(negotiated: Record<string, number>) {
  const wire: Wire[] = [];
  const pushes: Record<string, unknown>[] = [];
  return {
    wire,
    pushes,
    link: {
      isConnected: () => true,
      token: () => 'session-1',
      negotiated: () => negotiated,
      reply: (id: string, payload: Record<string, unknown>) => wire.push({ id, type: 'ack', payload }),
      replyError: (id: string, code: string, message: string) => wire.push({ id, type: 'error', payload: { code, message } }),
      request: async (_type: string, payload: Record<string, unknown>) => {
        pushes.push(payload);
        return { payload: { applied: true, arrival: 'APPLY' } };
      },
    },
  };
}

function rig(negotiated: Record<string, number> = { 'clip.image': 1 }, session: () => string | null = () => 'session-1') {
  pb.text = 'what the Mac had';
  pb.image = null;
  pb.writes.length = 0;
  logLines.length = 0;
  const gone: string[] = [];
  const offered: { id: string; kind: string }[] = [];
  const l = fakeLink(negotiated);
  const c = new ClipboardClient(() => l.link as never, () => {}, () => {}, {
    session,
    hooks: { offered: (id: string, kind?: string) => offered.push({ id, kind: kind ?? 'text' }), gone: (id: string) => gone.push(id) },
    syncImages: () => true,
    imageReader: fakeReader(),
  });
  return { c, ...l, gone, offered };
}

const pixels = Buffer.from(new Uint8Array(4000).map((_, i) => (i * 7) % 251));

function phoneImage(data: Buffer = pixels, extra: Record<string, unknown> = { origin: 'manual' }) {
  const built = buildClipImage({
    mime: 'image/png', width: 64, height: 48, data: new Uint8Array(data),
    thumb: { mime: 'image/jpeg', width: 64, height: 48, data: new Uint8Array(60).fill(9) },
    atMs: 7, source: 'phone',
  });
  assert.ok(built.ok);
  return { ...built.payload, ...extra } as unknown as Record<string, unknown>;
}

const pendingImage = (c: InstanceType<typeof ClipboardClient>) =>
  c.entries().filter((e) => e.kind === 'image' && e.offerId && e.offerPending);

test('D9: an image from the phone is offered — never written — and the phone is answered offered:true on the push id', () => {
  const r = rig();
  assert.deepEqual(r.c.onPush(phoneImage(), 'push-1'), { ok: true });
  assert.deepEqual(pb.writes, [], 'an offered image reached the pasteboard');
  assert.equal(pendingImage(r.c).length, 1, 'no pending image offer');
  assert.deepEqual(r.wire, [{ id: 'push-1', type: 'ack', payload: { offered: true } }]);
  assert.deepEqual(r.offered.map((o) => o.kind), ['image'], 'the offer was announced as text, or not at all');
});

test('D9: no origin makes a phone image apply — clipboard, absent, a different case, a number all offer', () => {
  for (const origin of ['clipboard', undefined, 'Clipboard', 7, 'manual']) {
    const r = rig();
    const extra = origin === undefined ? {} : { origin };
    r.c.onPush(phoneImage(pixels, extra), 'p');
    assert.deepEqual(pb.writes, [], `origin ${String(origin)} wrote the pasteboard`);
    assert.equal(pendingImage(r.c).length, 1, `origin ${String(origin)} was not offered`);
  }
});

test('D9, ruling (b): the Mac answers ONLY an image push on a negotiated session — never a text push, never an older phone', () => {
  const text = rig();
  text.c.onPush({ kind: 'text', text: 'hello', origin: 'clipboard', atMs: 1 }, 'text-1');
  assert.deepEqual(text.wire, [], 'a text event was answered — an older phone would send FEATURE_UNAVAILABLE back');

  const old = rig({});
  old.c.onPush(phoneImage(), 'img-old');
  assert.deepEqual(old.wire, [], 'a session without clip.image was answered');

  const noId = rig();
  noId.c.onPush(phoneImage());
  assert.deepEqual(noId.wire, [], 'an image with no envelope id was answered');

  // Control: the same image, negotiated and with an id, IS answered — so the three zeroes above are about the rule.
  const control = rig();
  control.c.onPush(phoneImage(), 'img-1');
  assert.equal(control.wire.length, 1);
});

test('D9: a damaged image is answered BAD_REQUEST with the sentence; over the limit with its size; nothing written either way', () => {
  const r = rig();
  const flipped = Buffer.from(pixels);
  flipped[10] = flipped[10]! ^ 0xff;
  r.c.onPush({ ...phoneImage(), data: flipped.toString('base64') }, 'bad-1');
  assert.deepEqual(r.wire, [{ id: 'bad-1', type: 'error', payload: { code: 'BAD_REQUEST', message: CLIP_IMAGE_DAMAGED_FROM_PHONE } }]);
  assert.equal(CLIP_IMAGE_DAMAGED_FROM_PHONE, 'An image from your phone arrived damaged and was not copied. Send it again from the phone.');

  const big = rig();
  big.c.onPush({ ...phoneImage(), bytes: CLIP_IMAGE_MAX_BYTES + 1, data: 'AAAA' }, 'big-1');
  assert.equal(big.wire.length, 1);
  assert.equal(big.wire[0]!.type, 'error');
  assert.equal(big.wire[0]!.payload.code, 'BAD_REQUEST');
  assert.match(String(big.wire[0]!.payload.message), /^This image is 8\.0 MB\. The clipboard can carry images up to 8 MB, so nothing was sent\./);
  assert.deepEqual(pb.writes, []);
  assert.equal(pendingImage(big.c).length + pendingImage(r.c).length, 0);
});

test('D9: no session to bind it to — kept, not offered, and NOT acked as offered', () => {
  const r = rig({ 'clip.image': 1 }, () => null);
  r.c.onPush(phoneImage(), 'p-ns');
  assert.equal(pendingImage(r.c).length, 0);
  assert.ok(!r.wire.some((w) => w.type === 'ack'), 'an image that was not offered was acked as offered');
});

test('D9: one pending image offer — a newer one replaces it, the older is withdrawn and refused, text offers untouched', () => {
  const r = rig();
  r.c.onPush({ kind: 'text', text: 'a selection', origin: 'selection', atMs: 1 });
  r.c.onPush(phoneImage(), 'i1');
  const first = pendingImage(r.c)[0]!.offerId!;
  r.c.onPush(phoneImage(Buffer.alloc(3000, 5)), 'i2');
  const pending = pendingImage(r.c);
  assert.equal(pending.length, 1, 'two image offers kept beside each other');
  assert.notEqual(pending[0]!.offerId, first);
  assert.ok(r.gone.includes(first), 'the replaced offer was not withdrawn');
  assert.equal(r.c.copyOffer(first).ok, false, 'the replaced offer could still be copied');
  assert.deepEqual(pb.writes, []);
  const textOffers = r.c.entries().filter((e) => e.kind === 'text' && e.offerPending);
  assert.equal(textOffers.length, 1, 'an image offer evicted a text offer');
});

test('D9: Copy writes exactly the arriving bytes as public.png, once, and keeps the replaced text for Restore', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  const id = pendingImage(r.c)[0]!.offerId!;
  const copied = r.c.copyOffer(id);
  assert.ok(copied.ok);
  assert.deepEqual(pb.writes, ['buffer:public.png']);
  assert.equal(sha(pb.image!.data), sha(pixels), 'the pasteboard holds different bytes from the ones that arrived');
  assert.equal(r.c.copyOffer(id).ok, false, 'an offer was copied twice');
  assert.equal(pb.writes.length, 1);

  const displaced = r.c.entries().find((e) => e.kind === 'displaced');
  assert.ok(displaced, 'the text the image replaced was not kept');
  assert.ok(r.c.restore(displaced!.id!).ok, 'Restore refused while the pasteboard still held the copied image');
  assert.equal(pb.text, 'what the Mac had');
});

test('B11: Copy on a JPEG offer writes exactly the arriving bytes as public.jpeg — not as PNG, not converted', () => {
  // A synthetic JPEG (SOI … EOI); the Mac never decodes an arriving image, so its bytes are what is checked.
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, ...Array.from({ length: 2500 }, (_, i) => (i * 11) % 251), 0xff, 0xd9]);
  const built = buildClipImage({
    mime: 'image/jpeg', width: 300, height: 200, data: new Uint8Array(jpegBytes),
    thumb: { mime: 'image/jpeg', width: 64, height: 43, data: new Uint8Array(60).fill(9) },
    atMs: 8, source: 'phone',
  });
  assert.ok(built.ok);
  const r = rig();
  r.c.onPush({ ...built.payload, origin: 'manual' } as unknown as Record<string, unknown>, 'j1');
  const id = pendingImage(r.c)[0]!.offerId!;
  assert.ok(r.c.copyOffer(id).ok);
  assert.deepEqual(pb.writes, ['buffer:public.jpeg'], 'a JPEG offer was written under another type');
  assert.ok(pb.image!.data.equals(jpegBytes), 'the pasteboard holds other bytes than the JPEG that arrived');
});

test('D9: Restore after an image Copy is refused once a different image has been copied since', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  r.c.copyOffer(pendingImage(r.c)[0]!.offerId!);
  pb.image = { type: 'public.png', data: Buffer.alloc(900, 1) }; // the person copied another image
  const displaced = r.c.entries().find((e) => e.kind === 'displaced')!;
  assert.equal(r.c.restore(displaced.id!).ok, false, 'Restore overwrote an image copied since');
  assert.equal(pb.image.data.length, 900);
});

test('D9: after Copy the watcher does not send the image back — armed from the read-back, not the arrival digest', async () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  r.c.copyOffer(pendingImage(r.c)[0]!.offerId!);
  const sent = await r.c.sendImage('automatic');
  assert.equal(sent.ok, false);
  assert.equal(r.pushes.length, 0, 'the copied image went straight back to the phone');
  // Control: a different image on the same pasteboard does go — the refusal above is the echo rule, not a dead path.
  pb.image = { type: 'public.png', data: Buffer.alloc(900, 2) };
  const other = await r.c.sendImage('automatic');
  assert.equal(other.ok, true, `control did not send: ${JSON.stringify(other)}`);
  assert.equal(r.pushes.length, 1);
});

test('D9: the link dropping ends the image offer — withdrawn, and a Copy afterwards writes nothing', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  const id = pendingImage(r.c)[0]!.offerId!;
  r.c.clear();
  assert.ok(r.gone.includes(id));
  assert.equal(r.c.copyOffer(id).ok, false);
  assert.deepEqual(pb.writes, []);
});

test('D9: clip.request finding an image says so, keeps no row, and writes nothing', async () => {
  pb.writes.length = 0;
  const link = {
    isConnected: () => true, token: () => 's', negotiated: () => ({ 'clip.image': 1 }),
    request: async () => ({ payload: { kind: 'image', mime: 'image/png', width: 64, height: 48, bytes: 4000, atMs: 1, source: 'phone' } }),
  };
  const c = new ClipboardClient(() => link as never, () => {});
  const before = c.entries().length;
  const result = await c.request();
  assert.equal(result.ok, false);
  assert.equal(result.ok ? '' : result.reason, CLIP_IMAGE_ON_PHONE);
  assert.equal(CLIP_IMAGE_ON_PHONE, 'An image is on your phone’s clipboard — tap Send image to Mac on the phone.');
  assert.equal(c.entries().length, before, 'an image with no data became a history row');
  assert.deepEqual(pb.writes, []);
});

test('D9: the Activity row for a phone image reads as offered whatever its origin — one rule, the one main.ts calls', () => {
  for (const origin of ['clipboard', 'manual', undefined]) {
    const payload: Record<string, unknown> = { kind: 'image', ...(origin === undefined ? {} : { origin }) };
    assert.equal(clipArrivalActivityLabel({ ok: true }, clipArrivalAction(payload)), 'Offered from phone — not copied', `origin ${String(origin)}`);
  }
  // Control: text with origin clipboard is still applied, so the rule did not just become "offer everything".
  assert.equal(clipArrivalAction({ kind: 'text', origin: 'clipboard' }), 'apply');
});

test('B11: every way an arriving image can be damaged is answered BAD_REQUEST with the damaged sentence — one refused row, nothing offered or written', () => {
  const good = phoneImage();
  const cases: Array<[string, Record<string, unknown>]> = [
    ['no bytes', { ...good, bytes: undefined }],
    ['bytes 0', { ...good, bytes: 0 }],
    ['bytes a fraction', { ...good, bytes: 4000.5 }],
    ['bytes a string', { ...good, bytes: '4000' }],
    ['no sha256', { ...good, sha256: undefined }],
    ['sha256 not hex', { ...good, sha256: 'z'.repeat(64) }],
    ['sha256 short', { ...good, sha256: String(good.sha256).slice(0, 40) }],
    ['no data', { ...good, data: undefined }],
    ['data not a string', { ...good, data: 12345 }],
    ['data not base64', { ...good, data: '!!!not base64!!!' }],
    ['one byte declared too many', { ...good, bytes: Number(good.bytes) + 1 }],
    ['a mime outside the contract', { ...good, mime: 'image/heic' }],
  ];
  for (const [what, payload] of cases) {
    const r = rig();
    const out = r.c.onPush(payload, `bad-${what}`);
    assert.deepEqual(out, { ok: false, code: 'BAD_REQUEST', reason: 'imageDamaged' }, `${what}: not refused as damaged`);
    assert.deepEqual(r.wire, [{ id: `bad-${what}`, type: 'error', payload: { code: 'BAD_REQUEST', message: CLIP_IMAGE_DAMAGED_FROM_PHONE } }], `${what}: answered otherwise`);
    assert.deepEqual(pb.writes, [], `${what}: reached the pasteboard`);
    assert.equal(pendingImage(r.c).length, 0, `${what}: offered`);
    const rows = r.c.entries().filter((e) => e.kind === 'image');
    assert.equal(rows.length, 1, `${what}: not kept once as a refused row`);
    assert.equal(rows[0]!.image?.damaged, true, `${what}: the row is not marked damaged`);
    assert.equal(rows[0]!.image?.thumbUrl, null, `${what}: a damaged row draws a thumbnail`);
  }
  // Control: the untouched image on the same rig is offered, so every refusal above is about its one change.
  const r = rig();
  assert.deepEqual(r.c.onPush(good, 'good'), { ok: true });
  assert.equal(pendingImage(r.c).length, 1);
});

test('B11: a damaged image arriving while a good one is offered does not replace it — Copy still writes the good bytes', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'good');
  const id = pendingImage(r.c)[0]!.offerId!;
  const flipped = Buffer.from(Buffer.alloc(3000, 6));
  const damaged = phoneImage(Buffer.alloc(3000, 6));
  flipped[5] = flipped[5]! ^ 0xff;
  r.c.onPush({ ...damaged, data: flipped.toString('base64') }, 'bad');
  assert.deepEqual(r.gone, [], 'a damaged arrival withdrew the pending offer');
  assert.equal(pendingImage(r.c).length, 1);
  assert.equal(pendingImage(r.c)[0]!.offerId, id);
  assert.ok(r.c.copyOffer(id).ok);
  assert.equal(sha(pb.image!.data), sha(pixels), 'Copy wrote other bytes than the good offer\'s');
});

test('B11: after a second image replaces the first, Copy writes the second\'s bytes, and the first\'s row reads as ended', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  const first = pendingImage(r.c)[0]!.offerId!;
  const second = Buffer.alloc(3000, 5);
  r.c.onPush(phoneImage(second), 'i2');
  const secondId = pendingImage(r.c)[0]!.offerId!;
  const firstRow = r.c.entries().find((e) => e.offerId === first)!;
  assert.equal(firstRow.offerPending, false, 'the replaced offer still reads as pending');
  assert.ok(r.c.copyOffer(secondId).ok);
  assert.deepEqual(pb.writes, ['buffer:public.png']);
  assert.ok(pb.image!.data.equals(second), 'Copy wrote the replaced image\'s bytes');
  assert.notEqual(sha(pb.image!.data), sha(pixels));
});
