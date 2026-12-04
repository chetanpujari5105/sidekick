import { clipboard, nativeImage, type NativeImage } from 'electron';
import { createHash } from 'node:crypto';
import { MARKER_TYPES } from '../shared/clipWatchPolicy';
import { makeThumb, type ClipImageMime } from '../shared/clipImage';

/**
 * What this Mac's pasteboard holds as an image, read for `clip.image` (Phase D, D6).
 *
 * `ClipboardClient` depends on [ImageReader] rather than on Electron, so its decisions — the switch, the
 * gate, the markers, the size, the echo — are tested against a double. **This adapter's routing is tested
 * over a stubbed pasteboard and `nativeImage`** (`clipImageReader.test.ts`, B11: a JPEG-only pasteboard goes
 * out as the raw JPEG, PNG stays PNG, a TIFF goes through `readImage()`). **What stays unproven until
 * hardware**: which type names Electron reports on this macOS, and whether real PNG or JPEG bytes decode. A
 * clip Chromium wrote and Chromium read back would be a round trip, not evidence (`CLAUDE.md`), so no such
 * test is written.
 */
export interface ImageReader {
  /** Cheap: is any image type on the pasteboard? Nothing is decoded. */
  present(): boolean;
  /** Any of the three `org.nspasteboard` markers, by **presence** (`has`), never by value. */
  marked(): boolean;
  /** The full read and encode. Called only once the switch, the markers and the gate have allowed it. */
  read(): ImageRead;
}

export type ImageRead =
  | { ok: true; mime: ClipImageMime; width: number; height: number; data: Uint8Array; thumb: { mime: ClipImageMime; width: number; height: number; data: Uint8Array } }
  | { ok: false; reason: 'none' }
  | { ok: false; reason: 'unsupportedFormat'; format: string; sha256: string }
  | { ok: false; reason: 'badThumb'; sha256: string };

/** Raw types read unconverted, so the digest is of the bytes the pasteboard holds, not of a re-encode. */
const RAW: ReadonlyArray<{ type: string; mime: ClipImageMime }> = [
  { type: 'public.png', mime: 'image/png' },
  { type: 'public.jpeg', mime: 'image/jpeg' },
];
/** Types `readImage()` converts to PNG (TIFF is what macOS screenshots and most apps put there). */
const CONVERTIBLE = ['public.tiff', 'image/tiff', 'image/png', 'image/jpeg'];
/** Image types this build cannot convert, and the name the sentence uses for each. */
const UNSUPPORTED: Record<string, string> = { 'public.heic': 'HEIC', 'public.heif': 'HEIF', 'org.webmproject.webp': 'WebP', 'com.compuserve.gif': 'GIF' };

function hasAlpha(img: NativeImage): boolean {
  const bgra = img.toBitmap();
  for (let i = 3; i < bgra.length; i += 4) if (bgra[i]! < 255) return true;
  return false;
}

function thumbOf(img: NativeImage, alpha: boolean) {
  const { width, height } = img.getSize();
  return makeThumb(width, height, alpha, (w, h, mime, q) => {
    const small = img.resize({ width: w, height: h, quality: 'good' });
    return mime === 'image/png' ? small.toPNG() : small.toJPEG(q);
  });
}

export function electronImageReader(): ImageReader {
  const formats = (): string[] => {
    try { return clipboard.availableFormats(); } catch { return []; }
  };
  const has = (t: string): boolean => {
    try { return clipboard.has(t); } catch { return false; }
  };
  return {
    present: () =>
      formats().some((f) => f.startsWith('image/')) || [...RAW.map((r) => r.type), ...CONVERTIBLE, ...Object.keys(UNSUPPORTED)].some(has),
    marked: () => MARKER_TYPES.some(has),
    read: (): ImageRead => {
      for (const { type, mime } of RAW) {
        if (!has(type)) continue;
        const data = clipboard.readBuffer(type);
        const img = nativeImage.createFromBuffer(data);
        if (data.length === 0 || img.isEmpty()) continue;
        const { width, height } = img.getSize();
        const thumb = thumbOf(img, mime === 'image/png' && hasAlpha(img.resize({ width: Math.min(width, 256) })));
        if (!thumb) return { ok: false, reason: 'badThumb', sha256: createHash('sha256').update(data).digest('hex') };
        return { ok: true, mime, width, height, data, thumb };
      }
      const img = clipboard.readImage();
      if (!img.isEmpty()) {
        const data = img.toPNG();
        const { width, height } = img.getSize();
        const thumb = thumbOf(img, hasAlpha(img.resize({ width: Math.min(width, 256) })));
        if (!thumb) return { ok: false, reason: 'badThumb', sha256: createHash('sha256').update(data).digest('hex') };
        return { ok: true, mime: 'image/png', width, height, data, thumb };
      }
      for (const [type, name] of Object.entries(UNSUPPORTED)) {
        if (!has(type)) continue;
        const raw = clipboard.readBuffer(type);
        return { ok: false, reason: 'unsupportedFormat', format: name, sha256: createHash('sha256').update(raw).digest('hex') };
      }
      return { ok: false, reason: 'none' };
    },
  };
}
