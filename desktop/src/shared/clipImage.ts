/**
 * `clip.image`: the limits and the payload shape. Phase D, step D1 (docs/phase-d-clip-image-test-plan.md).
 *
 * The contract is `docs/protocol.md` → *Images — the `clip.image` extension*, approved 2026-11-12. This
 * file holds what that section fixes as numbers and shapes (D1), and what a history row may say about
 * an image (D2: [clipImageMeta], [clipHistoryRows]). Nothing here sends, receives, converts or draws.
 *
 * The phone has the same rules in `ClipImagePayloads.kt`. They are duplicated rather than shared,
 * for the reason `clipboardHistory.ts` gives: there is no shared runtime, and both are answerable to
 * `docs/protocol.md`.
 *
 * Main-process only. It is not loaded by `index.html`, which is what allows `export` here
 * (`scripts/check-renderer-scripts.mjs`).
 */
import { createHash } from 'node:crypto';
import { clipImageNegotiated } from './extensions';

/** The largest image sent at all: 8 MiB **decoded**. Base64 makes it ~10.7 MiB, inside the 16 MiB frame. */
export const CLIP_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

/** The largest image a history keeps whole. Above it the entry keeps the thumbnail only. */
export const CLIP_IMAGE_PREVIEW_MAX_BYTES = 1024 * 1024;

/** The thumbnail's longest edge. Made by the sender, never scaled up. */
export const CLIP_IMAGE_THUMB_MAX_EDGE = 256;

/** The thumbnail's largest decoded size. */
export const CLIP_IMAGE_THUMB_MAX_BYTES = 32 * 1024;

/** `image/png` or `image/jpeg`, nothing else, for the image and for its thumbnail. */
export const CLIP_IMAGE_MIMES = ['image/png', 'image/jpeg'] as const;
export type ClipImageMime = (typeof CLIP_IMAGE_MIMES)[number];

export interface ClipImageThumb {
  mime: ClipImageMime;
  width: number;
  height: number;
  /** Base64. */
  data: string;
}

/** `clip.push` with `kind: "image"`. `text` is absent. */
export interface ClipImagePayload {
  kind: 'image';
  mime: ClipImageMime;
  width: number;
  height: number;
  /** Length of the **decoded** `data`. */
  bytes: number;
  /** SHA-256 of the decoded `data`, lowercase hex. */
  sha256: string;
  /** Base64. */
  data: string;
  thumb: ClipImageThumb;
  atMs: number;
  source: 'phone' | 'mac';
  origin?: string;
  package?: string;
  appName?: string;
}

/** What a history does with an image of this many decoded bytes. */
export type ImageSizeVerdict = 'whole' | 'thumbOnly' | 'refused';

export function imageSizeVerdict(bytes: number): ImageSizeVerdict {
  if (!(bytes > 0) || bytes > CLIP_IMAGE_MAX_BYTES) return 'refused';
  return bytes <= CLIP_IMAGE_PREVIEW_MAX_BYTES ? 'whole' : 'thumbOnly';
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/**
 * The decoded length of a base64 string, without decoding it, or `null` when it is not base64.
 * The limits are on decoded bytes; a check against the string's length would refuse an image that is
 * a third under the limit.
 */
export function decodedLength(b64: string): number | null {
  if (typeof b64 !== 'string' || b64.length % 4 !== 0 || !BASE64.test(b64)) return null;
  const pad = b64.endsWith('==') ? 2 : b64.endsWith('=') ? 1 : 0;
  return (b64.length / 4) * 3 - pad;
}

/** The thumbnail's size for an image: longest edge at most 256, never scaled up, never zero. */
export function thumbSize(width: number, height: number): { width: number; height: number } {
  const long = Math.max(width, height);
  if (long <= CLIP_IMAGE_THUMB_MAX_EDGE) return { width, height };
  const scale = CLIP_IMAGE_THUMB_MAX_EDGE / long;
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

export type ClipImageRefusal =
  | { ok: false; reason: 'tooLarge'; bytes: number }
  | { ok: false; reason: 'unsupportedFormat'; mime: string }
  | { ok: false; reason: 'badThumb' };

export interface ClipImageSource {
  mime: ClipImageMime;
  width: number;
  height: number;
  data: Uint8Array;
  thumb: { mime: ClipImageMime; width: number; height: number; data: Uint8Array };
  atMs: number;
  source: 'phone' | 'mac';
}

const isMime = (m: unknown): m is ClipImageMime => (CLIP_IMAGE_MIMES as readonly unknown[]).includes(m);

/**
 * Builds the payload, or refuses. **Nothing is ever cut down to fit**: an image over the limit is a
 * refusal carrying its size, so the sender can say how large it was.
 */
export function buildClipImage(src: ClipImageSource): { ok: true; payload: ClipImagePayload } | ClipImageRefusal {
  if (!isMime(src.mime)) return { ok: false, reason: 'unsupportedFormat', mime: String(src.mime) };
  const bytes = src.data.byteLength;
  if (imageSizeVerdict(bytes) === 'refused') return { ok: false, reason: 'tooLarge', bytes };
  const t = src.thumb;
  if (
    !isMime(t.mime) ||
    t.data.byteLength === 0 ||
    t.data.byteLength > CLIP_IMAGE_THUMB_MAX_BYTES ||
    Math.max(t.width, t.height) > CLIP_IMAGE_THUMB_MAX_EDGE
  ) {
    return { ok: false, reason: 'badThumb' };
  }
  return {
    ok: true,
    payload: {
      kind: 'image',
      mime: src.mime,
      width: src.width,
      height: src.height,
      bytes,
      sha256: createHash('sha256').update(src.data).digest('hex'),
      data: Buffer.from(src.data).toString('base64'),
      thumb: { mime: t.mime, width: t.width, height: t.height, data: Buffer.from(t.data).toString('base64') },
      atMs: src.atMs,
      source: src.source,
    },
  };
}

export type ParsedClipImage =
  | { ok: true; image: ClipImagePayload }
  | { ok: false; reason: 'notImage' }
  | { ok: false; reason: 'malformed' }
  | { ok: false; reason: 'unsupportedFormat'; mime: string }
  | { ok: false; reason: 'tooLarge'; bytes: number };

const posInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n > 0;
const SHA256 = /^[0-9a-f]{64}$/;

/**
 * Reads an arriving payload's **shape**. It never throws, whatever arrives. It does not check that
 * the data's length and digest match what is declared — that is the receiver's check (D4), done
 * before anything is written.
 *
 * The declared size is checked **before** the data is looked at, so a peer that ignores the limit is
 * refused without its payload being decoded.
 */
export function parseClipImage(payload: unknown): ParsedClipImage {
  if (payload === null || typeof payload !== 'object') return { ok: false, reason: 'malformed' };
  const p = payload as Record<string, unknown>;
  if (p.kind !== 'image') return { ok: false, reason: 'notImage' };
  if (!isMime(p.mime)) {
    return typeof p.mime === 'string'
      ? { ok: false, reason: 'unsupportedFormat', mime: p.mime }
      : { ok: false, reason: 'malformed' };
  }
  if (typeof p.bytes !== 'number' || !Number.isInteger(p.bytes)) return { ok: false, reason: 'malformed' };
  if (p.bytes > CLIP_IMAGE_MAX_BYTES) return { ok: false, reason: 'tooLarge', bytes: p.bytes };
  if (!posInt(p.bytes) || !posInt(p.width) || !posInt(p.height)) return { ok: false, reason: 'malformed' };
  if (typeof p.sha256 !== 'string' || !SHA256.test(p.sha256)) return { ok: false, reason: 'malformed' };
  if (typeof p.data !== 'string' || decodedLength(p.data) === null) return { ok: false, reason: 'malformed' };
  const t = p.thumb;
  if (t === null || typeof t !== 'object') return { ok: false, reason: 'malformed' };
  const th = t as Record<string, unknown>;
  if (!isMime(th.mime) || !posInt(th.width) || !posInt(th.height) || typeof th.data !== 'string' || decodedLength(th.data) === null) {
    return { ok: false, reason: 'malformed' };
  }
  if (typeof p.atMs !== 'number' || (p.source !== 'phone' && p.source !== 'mac')) return { ok: false, reason: 'malformed' };
  const image: ClipImagePayload = {
    kind: 'image',
    mime: p.mime,
    width: p.width,
    height: p.height,
    bytes: p.bytes,
    sha256: p.sha256,
    data: p.data,
    thumb: { mime: th.mime, width: th.width, height: th.height, data: th.data },
    atMs: p.atMs,
    source: p.source,
  };
  for (const key of ['origin', 'package', 'appName'] as const) {
    if (typeof p[key] === 'string') image[key] = p[key] as string;
  }
  return { ok: true, image };
}

/**
 * What an **arriving `clip.push`** of `kind: "image"` turned out to be (D4). Only the image's own size,
 * length and digest are judged here; the thumbnail is [clipImageMeta]'s business, and a bad thumbnail
 * keeps the entry with the plain icon rather than making the image "damaged".
 */
export type ImageArrival =
  | { ok: true; data: Buffer }
  | { ok: false; reason: 'tooLarge'; bytes: number }
  | { ok: false; reason: 'damaged'; why: 'shape' | 'length' | 'digest' };

/**
 * The receiver's check, done **before anything is written** (`docs/protocol.md`: *"The receiver decodes,
 * checks both, and refuses a mismatch … writing nothing"*).
 *
 * - The declared `bytes` is read first, so a peer that ignores the 8 MiB limit is refused **without its
 *   `data` being decoded**.
 * - The length is compared from the base64 alone ([decodedLength]), so a sender whose `data` is longer
 *   than it declared is refused without decoding either.
 * - Only then is `data` decoded and its SHA-256 compared — and compared even when the length matched,
 *   because a corrupt image of the right size is still corrupt.
 *
 * For an arriving push only: a `clip.history` row or a `clip.request` answer carries no `data` by
 * contract and is never passed here.
 */
export function verifyArrivingImage(payload: Record<string, unknown>): ImageArrival {
  const bytes = payload.bytes;
  if (typeof bytes !== 'number' || !Number.isInteger(bytes) || bytes <= 0) return { ok: false, reason: 'damaged', why: 'shape' };
  if (bytes > CLIP_IMAGE_MAX_BYTES) return { ok: false, reason: 'tooLarge', bytes };
  if (typeof payload.sha256 !== 'string' || !SHA256.test(payload.sha256)) return { ok: false, reason: 'damaged', why: 'shape' };
  if (typeof payload.data !== 'string') return { ok: false, reason: 'damaged', why: 'shape' };
  const length = decodedLength(payload.data);
  if (length === null) return { ok: false, reason: 'damaged', why: 'shape' };
  if (length !== bytes) return { ok: false, reason: 'damaged', why: 'length' };
  const data = Buffer.from(payload.data, 'base64');
  if (createHash('sha256').update(data).digest('hex') !== payload.sha256) return { ok: false, reason: 'damaged', why: 'digest' };
  return { ok: true, data };
}

/**
 * D9, ruling (b): the Mac's answer to a damaged image from the phone — sent back as the `error`'s
 * `message`, which the phone shows as it came, and drawn on the refused history row.
 */
export const CLIP_IMAGE_DAMAGED_FROM_PHONE = 'An image from your phone arrived damaged and was not copied. Send it again from the phone.';

/** D8/D9: what a `clip.request` that found an image says. The answer carries no `data`, so nothing is copied or kept. */
export const CLIP_IMAGE_ON_PHONE = 'An image is on your phone’s clipboard — tap Send image to Mac on the phone.';

/** The Mac's sentence when the phone has not negotiated `clip.image` (docs/protocol.md, the sentence table). */
export const CLIP_IMAGE_NOT_NEGOTIATED = 'Your phone’s Sidekick can’t receive images yet — update it on the phone.';

export type ClipImageSendDecision = { send: true } | { send: false; sentence: string | null };

/**
 * The gate every image send passes (D3): **never `kind: "image"` unless `clip.image` is negotiated on
 * the live session.**
 *
 * Refused, it says [CLIP_IMAGE_NOT_NEGOTIATED] **once per session** — keyed on the session token, so two
 * copies in one session give one sentence and a reconnect, which carries a new token, gives a second.
 * Not once per copy, and not once per image: the watcher sees every copy, and a sentence per copy would
 * repeat an unchanged fact. With no session there is nothing to send to and nothing to say here; the
 * not-connected refusal is the sender's.
 */
/**
 * What the **automatic watcher** says about one `sendImage('automatic')` result, or `null` for silence —
 * the owner's ruling (a), 2026-11-13, in the one place `main.ts` asks it.
 *
 * The refusals that speak are the size, format, thumbnail and not-negotiated ones, and the phone's own
 * refusal of a pushed image (defect 268, `IMAGE_PHONE_REFUSED`, its sentence as the phone wrote it); each speaks only
 * the first time: [ClipboardClient] marks a repeat with a `_SAID` code (the not-negotiated one once per
 * connection, the others once per image). A switch that is off, an empty pasteboard, a marked image and
 * an unchanged one are silence. **This is for the watcher only** — a press answers with `reason` every
 * time, which is why nothing here is consulted on the button's path.
 */
export function watcherSentence(result: { ok: boolean; reason?: string; code?: string }): string | null {
  if (result.ok || !result.reason) return null;
  return /^(IMAGE_TOO_LARGE|IMAGE_FORMAT|IMAGE_THUMB|IMAGE_PHONE_REFUSED|CLIP_IMAGE_NOT_NEGOTIATED)$/.test(result.code ?? '') ? result.reason : null;
}

export class ClipImageGate {
  private toldSession: string | null = null;

  decide(negotiated: Readonly<Record<string, number>> | null, session: string | null): ClipImageSendDecision {
    if (session === null) return { send: false, sentence: null };
    if (clipImageNegotiated(negotiated)) return { send: true };
    if (this.toldSession === session) return { send: false, sentence: null };
    this.toldSession = session;
    return { send: false, sentence: CLIP_IMAGE_NOT_NEGOTIATED };
  }
}

/**
 * What a **history row** may say about an image, and the one place that decides it (D2).
 *
 * A history row never carries `data` (`docs/protocol.md` → *Everything else carries over from text*),
 * so [parseClipImage], which requires it, cannot read one. This reads what a row is allowed to hold:
 * the dimensions and size when they are positive integers, and a thumbnail the renderer may draw.
 *
 * **`thumbUrl` is decided here and nowhere else.** The renderer draws a thumbnail only when this
 * returned one and the plain image icon otherwise, so a thumbnail with the wrong mime, broken base64,
 * an edge over 256 or more than 32 KiB never reaches an `<img>`. A thumbnail that passes all of that
 * and still will not decode is the renderer's half: its `error` event swaps in the same icon. Either
 * way the entry stays in the list.
 */
export interface ClipImageMeta {
  mime?: ClipImageMime;
  width?: number;
  height?: number;
  bytes?: number;
  thumbUrl: string | null;
  /** Set by the receiver when [verifyArrivingImage] found the image damaged (D4). Its thumbnail is then not drawn. */
  damaged?: true;
  /** D6: an image this Mac's watcher did not send, with the sentence saying why. Once per image. */
  refused?: string;
  /** D10: this side holds the image whole (≤ the 1 MiB preview cap), so the row can be copied again. **Local.** */
  kept?: true;
  /** D10: over the preview cap — the row keeps the thumbnail only and says so. **Local.** */
  tooLargeToKeep?: true;
}

/** D10, the contract's sentence for a row that kept only the thumbnail. */
export const CLIP_IMAGE_NOT_KEPT = 'Too large to keep here — copy it again to send it again.';

export function clipImageMeta(raw: unknown): ClipImageMeta | null {
  if (raw === null || typeof raw !== 'object') return null;
  const p = raw as Record<string, unknown>;
  if (p.kind !== 'image') return null;
  const meta: ClipImageMeta = { thumbUrl: null };
  if (isMime(p.mime)) meta.mime = p.mime;
  if (posInt(p.width)) meta.width = p.width;
  if (posInt(p.height)) meta.height = p.height;
  if (posInt(p.bytes)) meta.bytes = p.bytes;
  const t = p.thumb;
  if (t !== null && typeof t === 'object') {
    const th = t as Record<string, unknown>;
    const length = typeof th.data === 'string' ? decodedLength(th.data) : null;
    if (
      isMime(th.mime) &&
      posInt(th.width) &&
      posInt(th.height) &&
      Math.max(th.width, th.height) <= CLIP_IMAGE_THUMB_MAX_EDGE &&
      length !== null &&
      length > 0 &&
      length <= CLIP_IMAGE_THUMB_MAX_BYTES
    ) {
      meta.thumbUrl = `data:${th.mime};base64,${th.data as string}`;
    }
  }
  return meta;
}

/**
 * One row of a `clip.history` frame from the phone, made safe to hand to the renderer (D2).
 *
 * - **`data` is dropped from every row.** The contract says a history frame never carries it; a phone
 *   that sends it anyway is a peer bug, and the renderer has no use for 8 MiB of base64 in a list.
 * - **An image row gets [ClipImageMeta]** in place of its raw `thumb`, so the renderer draws only what
 *   [clipImageMeta] allowed.
 * - **Every other kind passes through untouched**, `hologram` included: an unknown kind is kept and
 *   labelled by the pane, never dropped here.
 * - A row that is not an object has nothing to keep and is left out, rather than reaching a renderer
 *   that reads `entry.kind` off it.
 */
export function clipHistoryRows(raw: readonly unknown[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  for (const row of raw) {
    if (row === null || typeof row !== 'object' || Array.isArray(row)) continue;
    const { data: _data, thumb: _thumb, ...rest } = row as Record<string, unknown>;
    const meta = clipImageMeta(row);
    out.push(meta ? { ...rest, image: meta } : rest);
  }
  return out;
}

// ---- D6: the Mac → phone sender's pure half -----------------------------------------------------------

const MIB = 1024 * 1024;

/** The contract's over-limit sentence (docs/protocol.md, the sentence table). `12.4 MB`, one decimal. */
export function imageTooLargeSentence(bytes: number): string {
  return (
    `This image is ${(bytes / MIB).toFixed(1)} MB. The clipboard can carry images up to ` +
    `${CLIP_IMAGE_MAX_BYTES / MIB} MB, so nothing was sent. Send it as a file instead.`
  );
}

/** The contract's unconvertible-format sentence. */
export function imageFormatSentence(format: string): string {
  return `This image is in a format Sidekick can’t copy (${format}). Nothing was sent.`;
}

/**
 * Makes a thumbnail that **always** fits the contract — longest edge ≤ 256 px and ≤ 32 KiB — or says it
 * could not. `encode(width, height, quality)` is the platform's resize-and-encode; this decides the
 * steps. JPEG quality comes down first (80, 60, 40, 25), then the edge halves, so a busy screenshot still
 * gets a small thumbnail rather than a refusal. PNG is used when the image has transparency
 * (docs/protocol.md → *Three sizes*); it has no quality knob, so only its edge steps down.
 */
export function makeThumb(
  width: number,
  height: number,
  alpha: boolean,
  encode: (w: number, h: number, mime: ClipImageMime, quality: number) => Uint8Array,
): { mime: ClipImageMime; width: number; height: number; data: Uint8Array } | null {
  let size = thumbSize(width, height);
  const mime: ClipImageMime = alpha ? 'image/png' : 'image/jpeg';
  const qualities = alpha ? [100] : [80, 60, 40, 25];
  for (;;) {
    for (const q of qualities) {
      const data = encode(size.width, size.height, mime, q);
      if (data.byteLength > 0 && data.byteLength <= CLIP_IMAGE_THUMB_MAX_BYTES) return { mime, ...size, data };
    }
    if (Math.max(size.width, size.height) <= 16) return null;
    size = { width: Math.max(1, Math.round(size.width / 2)), height: Math.max(1, Math.round(size.height / 2)) };
  }
}
