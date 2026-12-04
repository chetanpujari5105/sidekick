import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  CLIP_IMAGE_MAX_BYTES,
  CLIP_IMAGE_PREVIEW_MAX_BYTES,
  CLIP_IMAGE_THUMB_MAX_EDGE,
  CLIP_IMAGE_THUMB_MAX_BYTES,
  decodedLength,
  imageSizeVerdict,
  thumbSize,
  buildClipImage,
  parseClipImage,
} from './clipImage';

// docs/protocol.md → Images — the `clip.image` extension. Phase D, step D1: the limits and the
// payload shape only. Nothing here sends, receives or draws.

const png = (n: number): Uint8Array => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i++) out[i] = (i * 31 + 7) & 0xff;
  return out;
};
const thumb = { mime: 'image/jpeg' as const, width: 4, height: 2, data: png(40) };
const base = (data: Uint8Array) => ({
  mime: 'image/png' as const,
  width: 1920,
  height: 1080,
  data,
  thumb,
  atMs: 1_794_425_769_204,
  source: 'mac' as const,
});

test('the three sizes are the contract’s numbers', () => {
  assert.equal(CLIP_IMAGE_MAX_BYTES, 8 * 1024 * 1024);
  assert.equal(CLIP_IMAGE_PREVIEW_MAX_BYTES, 1024 * 1024);
  assert.equal(CLIP_IMAGE_THUMB_MAX_EDGE, 256);
  assert.equal(CLIP_IMAGE_THUMB_MAX_BYTES, 32 * 1024);
});

test('the size verdict, both sides of each boundary', () => {
  assert.equal(imageSizeVerdict(CLIP_IMAGE_PREVIEW_MAX_BYTES), 'whole');
  assert.equal(imageSizeVerdict(CLIP_IMAGE_PREVIEW_MAX_BYTES + 1), 'thumbOnly');
  assert.equal(imageSizeVerdict(CLIP_IMAGE_MAX_BYTES), 'thumbOnly');
  assert.equal(imageSizeVerdict(CLIP_IMAGE_MAX_BYTES + 1), 'refused');
  assert.equal(imageSizeVerdict(0), 'refused', 'an empty image is not an image');
});

test('decodedLength is the decoded length, for every padding', () => {
  for (const n of [1, 2, 3, 4, 5, 1000, 1001, 1002]) {
    const b64 = Buffer.from(png(n)).toString('base64');
    assert.equal(decodedLength(b64), n, `n=${n}`);
  }
  assert.equal(decodedLength('not base64!'), null);
  assert.equal(decodedLength('abc'), null, 'a length that is not a multiple of 4');
});

test('the build carries the decoded length and its digest, not the base64’s', () => {
  const data = png(3000);
  const built = buildClipImage(base(data));
  assert.equal(built.ok, true);
  if (!built.ok) return;
  assert.equal(built.payload.kind, 'image');
  assert.equal(built.payload.bytes, 3000);
  assert.equal(built.payload.sha256, createHash('sha256').update(data).digest('hex'));
  assert.equal(Buffer.from(built.payload.data, 'base64').length, 3000);
  assert.equal('text' in built.payload, false, '`text` is absent from an image');
  assert.equal(built.payload.thumb.mime, 'image/jpeg');
});

test('an image at the limit is built; one byte over is refused, and nothing is cut', () => {
  // Control: the base64 of an image AT the limit is ~10.7 MiB, well over the limit itself. A
  // check that measured the base64 would refuse this.
  const atLimit = buildClipImage(base(new Uint8Array(CLIP_IMAGE_MAX_BYTES)));
  assert.equal(atLimit.ok, true);
  const over = buildClipImage(base(new Uint8Array(CLIP_IMAGE_MAX_BYTES + 1)));
  assert.deepEqual(over, { ok: false, reason: 'tooLarge', bytes: CLIP_IMAGE_MAX_BYTES + 1 });
});

test('mime is png or jpeg and nothing else, for the image and its thumbnail', () => {
  const tiff = buildClipImage({ ...base(png(10)), mime: 'image/tiff' as never });
  assert.deepEqual(tiff, { ok: false, reason: 'unsupportedFormat', mime: 'image/tiff' });
  const webpThumb = buildClipImage({ ...base(png(10)), thumb: { ...thumb, mime: 'image/webp' as never } });
  assert.equal(webpThumb.ok, false);
  assert.equal(buildClipImage({ ...base(png(10)), mime: 'image/jpeg' }).ok, true, 'control: jpeg');
});

test('a thumbnail over its bounds is refused by the builder, never shipped', () => {
  const big = buildClipImage({ ...base(png(10)), thumb: { ...thumb, data: png(CLIP_IMAGE_THUMB_MAX_BYTES + 1) } });
  assert.equal(big.ok, false);
  const wide = buildClipImage({ ...base(png(10)), thumb: { ...thumb, width: 257, height: 10 } });
  assert.equal(wide.ok, false);
  const ok = buildClipImage({ ...base(png(10)), thumb: { ...thumb, width: 256, height: 144 } });
  assert.equal(ok.ok, true, 'control: exactly 256 on the long edge');
});

test('the thumbnail is never scaled up, and keeps the aspect ratio', () => {
  assert.deepEqual(thumbSize(100, 50), { width: 100, height: 50 });
  assert.deepEqual(thumbSize(1920, 1080), { width: 256, height: 144 });
  assert.deepEqual(thumbSize(1080, 1920), { width: 144, height: 256 });
  assert.deepEqual(thumbSize(4000, 1), { width: 256, height: 1 }, 'never zero');
});

test('parse round-trips what the build made', () => {
  const built = buildClipImage(base(png(500)));
  assert.equal(built.ok, true);
  if (!built.ok) return;
  const wire = JSON.parse(JSON.stringify(built.payload));
  const parsed = parseClipImage(wire);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.image.bytes, 500);
  assert.equal(parsed.image.width, 1920);
  assert.equal(parsed.image.sha256, built.payload.sha256);
});

test('parse refuses a malformed image as malformed, and never throws', () => {
  const built = buildClipImage(base(png(500)));
  if (!built.ok) throw new Error('control failed: build');
  const good = JSON.parse(JSON.stringify(built.payload));
  const broken: Array<[string, unknown]> = [
    ['no data', { ...good, data: undefined }],
    ['data not base64', { ...good, data: '!!!!' }],
    ['width zero', { ...good, width: 0 }],
    ['height fractional', { ...good, height: 1.5 }],
    ['sha256 short', { ...good, sha256: 'abc' }],
    ['bytes a string', { ...good, bytes: '500' }],
    ['no thumb', { ...good, thumb: undefined }],
    ['thumb not an object', { ...good, thumb: 'x' }],
    ['not an object at all', null],
  ];
  for (const [name, payload] of broken) {
    let result;
    assert.doesNotThrow(() => { result = parseClipImage(payload); }, name);
    assert.deepEqual(result, { ok: false, reason: 'malformed' }, name);
  }
  assert.equal(parseClipImage(good).ok, true, 'control: the unbroken payload parses');
});

test('parse sorts an unknown mime and a non-image kind apart from a malformed one', () => {
  const built = buildClipImage(base(png(500)));
  if (!built.ok) throw new Error('control failed: build');
  const good = JSON.parse(JSON.stringify(built.payload));
  assert.deepEqual(parseClipImage({ ...good, mime: 'image/heif' }), { ok: false, reason: 'unsupportedFormat', mime: 'image/heif' });
  assert.deepEqual(parseClipImage({ ...good, kind: 'text' }), { ok: false, reason: 'notImage' });
});

test('parse refuses a declared size over the limit before looking at the data', () => {
  const built = buildClipImage(base(png(500)));
  if (!built.ok) throw new Error('control failed: build');
  const good = JSON.parse(JSON.stringify(built.payload));
  assert.deepEqual(
    parseClipImage({ ...good, bytes: CLIP_IMAGE_MAX_BYTES + 1 }),
    { ok: false, reason: 'tooLarge', bytes: CLIP_IMAGE_MAX_BYTES + 1 },
  );
});
