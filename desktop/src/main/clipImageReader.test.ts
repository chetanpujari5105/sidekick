/*
 * Row 12, B11 — the real `electronImageReader` (`clipImageReader.ts`) over a **stubbed** pasteboard, and a
 * JPEG-only pasteboard in particular. Until now no test reached this adapter at all.
 *
 * The pasteboard and `nativeImage` are doubles. The images are synthetic and made here: a JPEG is SOI, a
 * baseline SOF0 carrying its size, and EOI; a PNG is the signature and an IHDR. The `nativeImage` double
 * decodes **by magic bytes** and reads the size out of those headers, so a reader that handed it the wrong
 * buffer would get the wrong size or no image at all. `readImage()` is modelled as Electron's conversion
 * of whatever image is on the pasteboard to PNG, and is counted.
 *
 * What this cannot reach, and stays a hardware question: which type names Electron reports on this macOS
 * for a JPEG-only clip (`public.jpeg` through `has`, or only `image/jpeg` through `availableFormats`), and
 * whether real JPEG bytes decode. A clip Chromium wrote and Chromium read back would be a round trip, so
 * none is written here; the real pasteboard is never touched.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** A synthetic baseline JPEG: SOI, APP0 (JFIF), SOF0 with the size, a few scan bytes, EOI. */
function jpeg(width: number, height: number, seed = 1): Buffer {
  const app0 = [0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00];
  const sof0 = [0xff, 0xc0, 0x00, 0x11, 0x08, height >> 8, height & 0xff, width >> 8, width & 0xff, 0x03,
    0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01];
  const scan = Array.from({ length: 400 }, (_, i) => (i * seed + 3) % 251);
  return Buffer.from([0xff, 0xd8, ...app0, ...sof0, ...scan, 0xff, 0xd9]);
}

/** A synthetic PNG: the signature and an IHDR with the size; enough for the double to decode. */
function png(width: number, height: number, alpha = false, seed = 1): Buffer {
  const ihdr = Buffer.alloc(25);
  ihdr.writeUInt32BE(13, 0);
  ihdr.write('IHDR', 4, 'latin1');
  ihdr.writeUInt32BE(width, 8);
  ihdr.writeUInt32BE(height, 12);
  ihdr[16] = 8;
  ihdr[17] = alpha ? 6 : 2;
  const body = Buffer.from(Array.from({ length: 300 }, (_, i) => (i * seed + 7) % 251));
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, body]);
}

/** A stand-in for a TIFF a screenshot puts on the pasteboard. */
const TIFF = Buffer.concat([Buffer.from('II*\0'), Buffer.alloc(200, 4)]);

type FakeImage = {
  isEmpty(): boolean;
  getSize(): { width: number; height: number };
  resize(o: { width?: number; height?: number }): FakeImage;
  toPNG(): Buffer;
  toJPEG(q: number): Buffer;
  toBitmap(): Buffer;
};

function image(width: number, height: number, alpha: boolean): FakeImage {
  return {
    isEmpty: () => width === 0 || height === 0,
    getSize: () => ({ width, height }),
    resize: (o) => {
      const w = o.width ?? width;
      const h = o.height ?? Math.max(1, Math.round((height * w) / width));
      return image(w, h, alpha);
    },
    toPNG: () => png(width, height, alpha),
    toJPEG: () => jpeg(width, height),
    toBitmap: () => {
      const b = Buffer.alloc(Math.min(width * height, 64) * 4, 255);
      if (alpha) b[3] = 0;
      return b;
    },
  };
}

/** Decodes by magic bytes, reading the size from the header — never from the type name it was filed under. */
function decode(buf: Buffer): FakeImage {
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    const at = buf.indexOf(Buffer.from([0xff, 0xc0]));
    if (at < 0) return image(0, 0, false);
    return image(buf.readUInt16BE(at + 7), buf.readUInt16BE(at + 5), false);
  }
  if (buf.length > 24 && buf.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) {
    return image(buf.readUInt32BE(16), buf.readUInt32BE(20), buf[25] === 6);
  }
  return image(0, 0, false);
}

/** The pasteboard double: type name → bytes. `formats` is what `availableFormats()` reports. */
const pb = { types: new Map<string, Buffer>(), formats: [] as string[], readImageCalls: 0, readBufferTypes: [] as string[] };
const userData = mkdtempSync(join(tmpdir(), 'clip-reader-'));
const electron = {
  app: { getPath: () => userData, isPackaged: false },
  clipboard: {
    readText: () => '',
    availableFormats: () => pb.formats,
    has: (t: string) => pb.types.has(t),
    read: () => '',
    readBuffer: (t: string) => { pb.readBufferTypes.push(t); return pb.types.get(t) ?? Buffer.alloc(0); },
    // Electron converts whatever image the pasteboard holds; modelled as the first decodable one, as PNG.
    readImage: () => {
      pb.readImageCalls += 1;
      for (const [type, data] of pb.types) {
        if (type === 'public.tiff') return image(800, 600, false);
        const img = decode(data);
        if (!img.isEmpty()) return img;
      }
      return image(0, 0, false);
    },
    writeBuffer: () => {}, writeText: () => {},
  },
  nativeImage: { createFromBuffer: (b: Buffer) => decode(Buffer.from(b)) },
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
const { electronImageReader } = require('./clipImageReader') as typeof import('./clipImageReader');
const { ClipboardClient } = require('./clipboard') as typeof import('./clipboard');
/* eslint-enable @typescript-eslint/no-require-imports */

const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

function board(types: Record<string, Buffer>, formats: string[] = []) {
  pb.types = new Map(Object.entries(types));
  pb.formats = formats;
  pb.readImageCalls = 0;
  pb.readBufferTypes = [];
}

test('B11: a JPEG-only pasteboard is read as image/jpeg, the raw bytes unconverted, its digest theirs, readImage never called', () => {
  const raw = jpeg(1200, 900, 5);
  board({ 'public.jpeg': raw });
  const reader = electronImageReader();
  assert.equal(reader.present(), true, 'a JPEG-only pasteboard was not seen as holding an image');
  const read = reader.read();
  assert.ok(read.ok, `refused: ${JSON.stringify(read)}`);
  assert.equal(read.mime, 'image/jpeg');
  assert.deepEqual([read.width, read.height], [1200, 900], 'the size did not come from the JPEG it was handed');
  assert.ok(Buffer.from(read.data).equals(raw), 'the JPEG was re-encoded instead of sent as it was');
  assert.equal(sha(read.data), sha(raw));
  assert.equal(pb.readImageCalls, 0, 'the JPEG went through readImage (a conversion to PNG)');
  assert.deepEqual(pb.readBufferTypes, ['public.jpeg']);
  assert.equal(read.thumb.mime, 'image/jpeg', 'a JPEG (no transparency) got a PNG thumbnail');
  assert.ok(Math.max(read.thumb.width, read.thumb.height) <= 256);
});

test('B11, controls: PNG-only stays PNG unconverted; a TIFF goes through readImage to PNG — the double tells the paths apart', () => {
  const raw = png(640, 480, false, 9);
  board({ 'public.png': raw });
  const p = electronImageReader().read();
  assert.ok(p.ok);
  assert.equal(p.mime, 'image/png');
  assert.ok(Buffer.from(p.data).equals(raw));
  assert.equal(pb.readImageCalls, 0);

  board({ 'public.tiff': TIFF });
  const t = electronImageReader().read();
  assert.ok(t.ok);
  assert.equal(t.mime, 'image/png');
  assert.deepEqual([t.width, t.height], [800, 600]);
  assert.equal(pb.readImageCalls, 1, 'a TIFF did not go through the conversion');
});

test('B11: an image/jpeg reported only by availableFormats (no public.jpeg) is converted to PNG, not passed off as JPEG', () => {
  // Which of the two macOS does for a JPEG-only clip is a hardware question; both branches are pinned here.
  const raw = jpeg(300, 200, 2);
  board({ 'image/jpeg': raw }, ['image/jpeg']);
  const reader = electronImageReader();
  assert.equal(reader.present(), true);
  const read = reader.read();
  assert.ok(read.ok);
  assert.equal(read.mime, 'image/png', 'bytes from readImage were labelled JPEG');
  assert.equal(pb.readImageCalls, 1);
  assert.deepEqual([read.width, read.height], [300, 200]);
});

test('B11: a JPEG-only pasteboard, pressed, reaches the wire as image/jpeg with the raw bytes and their digest', async () => {
  const raw = jpeg(1024, 768, 7);
  board({ 'public.jpeg': raw });
  const pushes: Record<string, unknown>[] = [];
  const link = {
    isConnected: () => true,
    token: () => 'session-1',
    negotiated: () => ({ 'clip.image': 1 }),
    request: async (_t: string, payload: Record<string, unknown>) => { pushes.push(payload); return { payload: { applied: true, arrival: 'APPLY' } }; },
  };
  const client = new ClipboardClient(() => link as never, () => {}, () => {}, {
    session: () => 'session-1', syncImages: () => false, imageReader: electronImageReader(),
  });
  const r = await client.send('user');
  assert.ok(r.ok, `not sent: ${JSON.stringify(r)}`);
  assert.equal(pushes.length, 1);
  const p = pushes[0]!;
  assert.equal(p.kind, 'image');
  assert.equal(p.mime, 'image/jpeg');
  assert.equal(p.bytes, raw.length);
  assert.equal(p.sha256, sha(raw));
  assert.ok(Buffer.from(String(p.data), 'base64').equals(raw), 'the wire carried other bytes than the pasteboard held');
  assert.deepEqual([p.width, p.height], [1024, 768]);
  assert.equal((p.thumb as Record<string, unknown>).mime, 'image/jpeg');
});
