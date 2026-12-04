/*
 * Phase D, D10 — image rows in the Mac's history (built on the D9 rig, copied rather than shared so each
 * file's stubs stay its own). Original header, kept for the rig: Phase D, D9 — the Mac as the receiver of a phone's image (`docs/phase-d-clip-image-test-plan.md` §2.7,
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
// D10 measures the size rule on the bytes read, so here the pasteboard hands back exactly what was written
// (the re-encoding case is D9's, in clipboardImageOffer.test.ts).
const reencode = (b: Buffer) => b;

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


const mib = 1024 * 1024;

/** An image the Mac's watcher can read — `size` real bytes, so the size rule sees the true length. */
function macImage(size: number, fill = 1) {
  pb.image = { type: 'public.png', data: Buffer.alloc(size, fill) };
}

const imageRows = (c: InstanceType<typeof ClipboardClient>) => c.entries().filter((e) => e.kind === 'image');

test('D9 defect, found in review: after Copy on an image offer there is ONE row for that image, and it says copied', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  r.c.copyOffer(imageRows(r.c)[0]!.offerId!);
  const rows = imageRows(r.c);
  assert.equal(rows.length, 1, 'the ended offer row stayed beside the copied row');
  assert.equal(rows[0]!.applied, true);
  assert.equal(rows[0]!.offerId, undefined);
});

test('D10: an image of exactly 1 MiB is kept whole and can be copied again; 1 MiB + 1 B keeps the thumbnail only', async () => {
  const r = rig();
  // sendImage reads `width × height` from the reader; the size rule must read the bytes it was handed.
  macImage(mib, 3);
  assert.ok((await r.c.sendImage('user')).ok);
  const whole = imageRows(r.c)[0]!;
  assert.equal(whole.image?.kept, true, '1 MiB was not kept whole');
  assert.ok(whole.id, 'a kept row has no handle to copy it by');

  macImage(mib + 1, 4);
  assert.ok((await r.c.sendImage('user')).ok);
  const big = imageRows(r.c)[0]!;
  assert.equal(big.image?.kept, undefined, '1 MiB + 1 B was kept whole');
  assert.equal(big.image?.tooLargeToKeep, true);
  assert.equal(big.id, undefined, 'a thumbnail-only row is copyable');
  assert.equal(r.c.keptImages(), 1);
});

test('D10: Copy on a kept row writes exactly its bytes again, and the watcher does not then send it', async () => {
  const r = rig();
  macImage(5000, 7);
  await r.c.sendImage('user');
  const id = imageRows(r.c)[0]!.id!;
  // A second image goes out after it, so "unchanged since the last send" cannot be what refuses below.
  macImage(6000, 8);
  await r.c.sendImage('user');
  pb.text = 'something else';
  pb.image = null;
  pb.writes.length = 0;
  const used = r.c.useImage(id);
  assert.ok(used.ok, JSON.stringify(used));
  assert.deepEqual(pb.writes, ['buffer:public.png']);
  assert.equal(sha(pb.image!.data), sha(Buffer.alloc(5000, 7)));
  const pushes = r.pushes.length;
  const auto = await r.c.sendImage('automatic');
  assert.equal(auto.ok, false);
  assert.equal(r.pushes.length, pushes, 'a re-copied image went back out on the next poll');
});

test('D10: a row with no kept bytes cannot be copied — an offer row, a too-large row, an unknown handle', () => {
  const r = rig();
  r.c.onPush(phoneImage(), 'i1');
  const offerRow = imageRows(r.c)[0]!;
  assert.equal(offerRow.id, undefined, 'a pending offer is copyable from history, around its session and expiry');
  assert.equal(r.c.useImage('image-404').ok, false);
  assert.deepEqual(pb.writes, []);
});

test('D10: images dedupe by verified digest — the same image twice is one row; a damaged one never evicts a good one', async () => {
  const r = rig();
  macImage(3000, 9);
  await r.c.sendImage('user');
  await r.c.sendImage('user');
  assert.equal(imageRows(r.c).length, 1, 'the same image kept twice');

  // A damaged arrival claiming the kept image's digest: refused, and the good row stays copyable.
  const good = imageRows(r.c)[0]!;
  const claimed = sha(Buffer.alloc(3000, 9));
  r.c.onPush({ ...phoneImage(), sha256: claimed }, 'bad');
  const after = imageRows(r.c);
  assert.ok(after.some((e) => e.id === good.id && e.image?.kept), 'a damaged image evicted the good row');
  assert.ok(after.some((e) => e.image?.damaged));
});

test('D10: the bytes leave with their row — pushed out by the 21st entry, Clear all, and the link dropping', async () => {
  const r = rig();
  macImage(2000, 1);
  await r.c.sendImage('user');
  assert.equal(r.c.keptImages(), 1);
  for (let i = 0; i < 20; i += 1) r.c.onPush({ kind: 'text', text: `t${i}`, origin: 'clipboard', atMs: i });
  assert.equal(imageRows(r.c).length, 0);
  assert.equal(r.c.keptImages(), 0, 'bytes outlived their row');

  macImage(2000, 2);
  await r.c.sendImage('user');
  r.c.clearHistory();
  assert.equal(r.c.keptImages(), 0, 'Clear all left bytes behind');

  macImage(2000, 3);
  await r.c.sendImage('user');
  r.c.clear();
  assert.equal(r.c.keptImages(), 0, 'a dropped link left bytes behind');
});

test('D10: what reaches the window carries neither the bytes nor the digest', async () => {
  const notified: unknown[] = [];
  const r = rig();
  macImage(4000, 5);
  await r.c.sendImage('user');
  r.c.onPush(phoneImage(), 'i1');
  const shown = JSON.stringify(r.c.entries());
  assert.ok(!shown.includes(Buffer.alloc(4000, 5).toString('base64').slice(0, 40)), 'kept bytes crossed to the window');
  assert.ok(!shown.includes(pixels.toString('base64').slice(0, 40)), 'offer bytes crossed to the window');
  assert.ok(!/"sha256"/.test(shown), 'a digest crossed to the window');
  // Control: the rows are there, so the absences above are about their contents.
  assert.equal(imageRows(r.c).length, 2);
  void notified;
});
