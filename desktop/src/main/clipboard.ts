import { clipboard } from 'electron';
import { MessageType, type PhoneResult } from '../shared/protocol';
import {
  ClipHistory,
  byteLength,
  tooLarge,
  type ClipItem,
  MAX_TEXT_BYTES,
} from '../shared/clipboardHistory';
import { ClipEcho, type SendTrigger } from '../shared/clipEcho';
import { createHash, randomUUID } from 'node:crypto';
import { MARKER_TYPES } from '../shared/clipWatchPolicy';
import {
  CLIP_IMAGE_DAMAGED_FROM_PHONE, CLIP_IMAGE_MAX_BYTES, CLIP_IMAGE_NOT_NEGOTIATED, CLIP_IMAGE_ON_PHONE, ClipImageGate,
  buildClipImage, clipHistoryRows, clipImageMeta, imageFormatSentence, imageSizeVerdict, imageTooLargeSentence, verifyArrivingImage,
  type ClipImagePayload,
} from '../shared/clipImage';
import { clipImageNegotiated } from '../shared/extensions';
import type { ImageReader } from './clipImageReader';

/**
 * What [ClipboardClient.onPush] did with an arriving entry — for the Activity row and the tests, beside
 * the history entry and the log line. An **image** push on a session that negotiated `clip.image` is also
 * answered on the wire (ruling b, D9): `ack {offered: true}` or `error BAD_REQUEST` with the sentence. A
 * text push is an event and is never answered.
 */
/** D6, unapproved wording: the contract has no sentence for a thumbnail that cannot be made. */
const NO_THUMB_SENTENCE = 'Sidekick could not make a preview of this image, so nothing was sent.';

export type ClipArrivalOutcome =
  | { ok: true }
  | { ok: false; code: 'BAD_REQUEST'; reason: 'imageTooLarge' | 'imageDamaged' };
import { ask, rows } from './feature';
import { ClipImageOfferSlot, ClipOffers, OFFERS_MAX, OFFER_TTL_MS, clipArrivalAction, offerRefusalText, originClass } from './clipOffers';
import type { LinkClient } from './link';
import { log } from './logger';
import { pushAckOf, pushLogWords, type PushAck } from '../shared/clipPushAck';

/**
 * The Mac's half of the clipboard — and the direction that works is not the one people expect.
 *
 * ### What the hardware reading decided
 *
 * `docs/testing.md` → **Slice 11**. Android refuses a clipboard read to any app that is not
 * **focused** — a bound AccessibilityService does not help, a foreground service does not help, and
 * an app cannot even read back a clip it wrote itself. Writes are unrestricted. So:
 *
 *  - **Mac → phone** works whenever the link is up. Send it and the phone offers it.
 *  - **Phone → Mac** arrives only when somebody opens ConnectSuite on the phone, which is when it
 *    may look. A `clip.request` to a backgrounded phone answers `PHONE_NOT_FOREGROUND`, and that is
 *    a live pane with a sentence in it — not a grey chip, because **there is no permission to
 *    grant** and a fixHint pointing at Settings would send somebody hunting for a switch that does
 *    not exist.
 *
 * ### This Mac applies what arrives, and what that cost
 *
 * It did not, at first. An entry landed in the history and waited for a click, on the argument that
 * a clipboard is a single-slot store with no undo. That argument was right and the conclusion was
 * wrong: it made the feature a list to operate rather than a clipboard, and the whole point is that
 * ⌘V works without touching anything.
 *
 * `docs/protocol.md` named the condition for changing it — *"if this is ever revisited, it is
 * revisited with an undo, not by removing the confirmation"* — so [captureDisplaced] runs first. The
 * text this Mac's clipboard held is put in the history as a `displaced` entry before it is
 * overwritten, and **Restore puts it back**. That is the undo the contract asked for, and it is the
 * reason auto-apply is defensible here and not on the phone: the phone may not read its own
 * clipboard in the background, so it cannot see what it is about to destroy. Same platform question,
 * opposite answer, and the asymmetry is a measurement rather than a preference.
 *
 * A `displaced` entry's **text is never rendered**. It is the one item in this history nobody chose
 * to put there, and on this platform it may be a password — see [looksConcealed] for how far that
 * check actually goes, which is not as far as it looks.
 *
 * ### Nothing here logs clipboard text
 *
 * The logger writes to a rotating file. Lengths, kinds, counters — never content. The same rule
 * binds the phone, and it is the reason "memory only" is not enough on its own.
 */
/** S7 hooks: an offer appeared, or left (copied, dismissed, replaced, expired, link dropped). */
export interface ClipOfferHooks {
  /** `kind` picks the notification's fixed copy — *"Text offered"* is false of a picture. */
  offered(offerId: string, kind?: 'text' | 'image'): void;
  gone(offerId: string): void;
}

/** Ruling (d), 2026-11-13: what a press on a marked clip asks, in the pane (`docs/protocol.md`). */
export const MARKED_ASK = 'The app that copied this marked it private — password managers do this. Send it to your phone anyway?';
/** The answer to [MARKED_ASK] arrived for a clip that is no longer the one asked about. */
export const MARKED_CHANGED = 'Your clipboard changed, so nothing was sent.';

type SendOptions = { confirmMarked?: string };

/**
 * What a `displaced` entry's Restore checks before it writes: that the pasteboard still holds what
 * replaced it. Text by value; an image (D9) by the digest the watcher reads back, `null` when no read-back
 * was possible — which refuses, the claim that says less.
 */
type RestoreGuard = { text: string } | { imageSha: string | null };
type SendResult = PhoneResult<PushAck>;

export class ClipboardClient {
  private readonly history = new ClipHistory(undefined, () => this.pruneKept());

  /**
   * D10: the bytes of image rows kept whole (≤ 1 MiB), keyed by verified digest. **Off the row on
   * purpose**: rows cross to the window and into log-adjacent code, and bytes must do neither. Pruned
   * whenever a row leaves the history, so the bytes leave with it.
   */
  private readonly keptBytes = new Map<string, { data: Buffer; mime: 'image/png' | 'image/jpeg' }>();
  private imageRowSeq = 0;

  /**
   * S7 (defect 185): arrivals whose `origin` is not exactly `clipboard` — a selection another phone app
   * handed over, or a push from a phone too old to say — wait here until a person presses Copy on this
   * Mac. `docs/protocol.md` → *Provenance*.
   */
  private readonly offers = new ClipOffers();

  /** D9: the one pending **image** offer — its own slot, so it neither evicts a text offer nor is evicted by one. */
  private readonly imageOffers = new ClipImageOfferSlot();

  /**
   * For each `displaced` entry, the text that displaced it. Restore puts the entry back only while
   * this Mac's clipboard still holds exactly that — so it can never overwrite something copied since.
   */
  private readonly restoreGuards = new Map<string, RestoreGuard>();
  private displacedSeq = 0;
  private offered = 0;
  private offersCopied = 0;
  private offerRefusals = 0;

  /**
   * The echo interlock, and the whole of what stops two auto-applying clipboards writing each other
   * in a circle. One home, in `src/shared/`, so `clipEcho.test.ts` calls the rule rather than
   * modelling it — and so this class holds no clipboard-comparison state of its own.
   */
  private readonly echo = new ClipEcho();

  /** D3: no image goes to a phone that has not negotiated `clip.image`. One instance, so "once per session" holds. */
  private readonly imageGate = new ClipImageGate();

  private sent = 0;
  private received = 0;
  private applied = 0;
  private refused = 0;

  constructor(
    private readonly link: () => LinkClient | null,
    private readonly notify: (entry: ClipItem & { applied: boolean }) => void,
    /**
     * Called whenever the history changes for a reason the renderer did not ask for.
     *
     * The watcher sends without anybody clicking anything, so the pane has no event to refresh on
     * and the list sat at *"Nothing yet"* over a history with entries in it — found by the pane
     * probe, which reads the list rather than trusting that a send implies a redraw. An arrival
     * already had `notify`; this is the other half, and the two exist separately because "something
     * arrived" and "the list moved" are different facts and the pane says different things about
     * them.
     */
    private readonly onChanged: () => void = () => {},
    private readonly options: {
      /** The authenticated control session an offer is bound to. Default: the link's session token. */
      session?: () => string | null;
      hooks?: ClipOfferHooks;
      /**
       * D6: the *Sync images* switch, read **at the moment of acting**, so a flip takes effect on the next
       * poll. Absent means off — the contract's default, and the safe one.
       */
      syncImages?: () => boolean;
      /** D6: this Mac's pasteboard as an image. Absent means no image is ever read. */
      imageReader?: ImageReader;
    } = {},
  ) {}

  private session(): string | null {
    if (this.options.session) return this.options.session();
    const link = this.link();
    return link?.isConnected() ? link.token() : null;
  }

  private offerGone(id: string): void {
    this.options.hooks?.gone(id);
  }

  private tally(): string {
    return (
      `${this.sent} sent / ${this.received} received / ${this.applied} of ${this.received} applied / ` +
      `${this.refused} refused since launch; offers: ${this.offered} offered / ${this.offersCopied} copied / ` +
      `${this.offerRefusals} refused / ${this.offers.size} text + ${this.imageOffers.size} image pending`
    );
  }

  /**
   * Whether the current pasteboard is marked concealed — a password manager's copy.
   *
   * **Measured, and the measurement did not reach as far as the check does.** `docs/testing.md` →
   * Slice 12: `clipboard.read(TYPE)` returns the marker when one is genuinely on the pasteboard
   * (written with `writeBuffer`, read back as `"1"`) and returns `""` for ordinary text — so the
   * read path is live and it is not a query that answers `""` to everything. What could **not** be
   * built with Electron's API is a pasteboard carrying text *and* the marker at once:
   * `clipboard.write({ [TYPE]: … })` silently drops the custom type, and `writeBuffer` replaces the
   * whole pasteboard. So the real case — 1Password's actual copy — is **unmeasured on this Mac**.
   *
   * Which is why this is defence in depth and not the safeguard. The safeguard is that a `displaced`
   * entry's text is never drawn: if this check silently returns `""` for a real password manager,
   * the password sits in a memory-only history that renders as a Restore button and is gone on
   * disconnect. Getting the check wrong costs nothing; relying on it would have.
   */
  private looksConcealed(): boolean {
    // Ruling (d): by **presence**. The convention writes a marker as a present type carrying empty
    // data, so `read(type) !== ''` — what this was until 2026-11-13 — was false for every real
    // password-manager copy (Slice 13). The watcher and the image reader already asked `has`.
    return MARKER_TYPES.some((type) => {
      try {
        return clipboard.has(type);
      } catch {
        return false;
      }
    });
  }

  /** The one question a press on a marked clip is waiting on. A newer question replaces it. */
  private markedAsk: { nonce: string; digest: string } | null = null;

  /**
   * Ruling (d): what to do with a clip that is marked, or with an answer to the question about one.
   * `'send'` lets the caller go on; anything else is the result to return. **The watcher never sends a
   * marked clip**; a press asks, and **Send anyway** is honoured only for the clip it was asked about —
   * bound by digest in this process, so the pane holds a handle and never the clip.
   */
  private markedVerdict(trigger: SendTrigger, marked: boolean, digest: string, confirm: string | undefined): 'send' | SendResult {
    if (trigger === 'automatic') return marked ? { ok: false, reason: '', code: 'CLIP_MARKED' } : 'send';
    if (confirm === undefined) {
      if (!marked) return 'send';
      const nonce = randomUUID();
      this.markedAsk = { nonce, digest };
      log.info('clipboard', `A press on a clip marked private: asked before sending; nothing sent — ${this.tally()}`);
      return { ok: false, reason: MARKED_ASK, code: 'CLIP_MARKED_ASK', ask: nonce };
    }
    const pending = this.markedAsk;
    // An answer to an older question leaves the current one standing; the current one is answered once.
    if (pending !== null && pending.nonce === confirm) this.markedAsk = null;
    if (pending === null || pending.nonce !== confirm || pending.digest !== digest) {
      log.info('clipboard', `"Send anyway" arrived for a clip that is no longer the one asked about; nothing sent — ${this.tally()}`);
      return { ok: false, reason: MARKED_CHANGED, code: 'CLIP_MARKED_CHANGED' };
    }
    return 'send';
  }

  /**
   * Puts whatever this Mac's clipboard holds into the history, so applying over it is undoable.
   *
   * Returns whether anything was captured, which is a thing the log line needs: "applied over
   * nothing" and "applied over something we could not keep" are different events, and a person
   * looking for their Restore button deserves to find out which happened.
   */
  private captureDisplaced(incoming: string | null, guard: RestoreGuard): 'captured' | 'nothing there' | 'concealed' | 'same text' {
    const current = clipboard.readText();
    if (!current) return 'nothing there';
    if (current === incoming) return 'same text';
    if (this.looksConcealed()) return 'concealed';

    this.displacedSeq += 1;
    const id = `displaced-${this.displacedSeq}`;
    this.history.add({ kind: 'displaced', text: current, atMs: Date.now(), source: 'mac', id });
    this.restoreGuards.set(id, guard);
    // Bounded by the history: a guard whose entry has scrolled out of the 20 is dropped with it.
    const held = new Set(this.history.newestFirst().map((e) => e.id));
    for (const key of this.restoreGuards.keys()) if (!held.has(key)) this.restoreGuards.delete(key);
    return 'captured';
  }

  /**
   * An entry that arrived from the phone: stored, **applied**, and offered as undoable.
   *
   * The order is the interlock. `echo.arrived` is armed *before* the write, because a write that
   * lands first leaves a window in which this side's own send path could read its own new clipboard
   * and push it back to where it came from.
   */
  private receive(entry: ClipItem): void {
    this.received += 1;
    if (entry.text === undefined || entry.kind !== 'text') {
      this.history.add({ ...entry, receivedAtMs: Date.now(), applied: false });
      this.notify({ ...entry, applied: false });
      log.info(
        'clipboard',
        `A ${entry.kind} entry arrived and there was nothing to apply — ${this.tally()}`,
      );
      return;
    }
    this.applyArrival(entry, entry.text);
  }

  /** The apply half: interlock, displaced capture, write, history. Shared by an arrival and an offer's Copy. */
  private applyArrival(entry: ClipItem, text: string, copiedByPerson = false): void {
    this.echo.arrived(text);
    const displaced = this.captureDisplaced(text, { text });
    clipboard.writeText(text);
    this.echo.wroteLocally(text);
    this.applied += 1;

    // `receivedAtMs` is this Mac's clock and `atMs` is the phone's; both are kept because the sync
    // timeline needs to say which machine's clock each of its rows came from. See `ClipItem`.
    this.history.add({ ...entry, receivedAtMs: Date.now(), applied: true, ...(copiedByPerson ? { copiedByPerson: true } : {}) });
    this.notify({ ...entry, applied: true });
    log.info(
      'clipboard',
      `Applied an arriving entry to this Mac's clipboard: ${byteLength(text)} bytes, ` +
        `previous clipboard ${displaced} — ${this.tally()}`,
    );
  }

  /**
   * A `clip.push` from the phone. **Applied only when `origin` is exactly `clipboard`**; any other text
   * is held as an offer and this Mac's clipboard is not touched (S7).
   */
  onPush(payload: Record<string, unknown>, requestId?: string): ClipArrivalOutcome {
    const sent = String(payload.kind ?? 'text');
    // Defect 269: `displaced` is this Mac's own kind (`LocalClipEntry`), never a phone's. A phone naming it is an
    // unknown kind, kept under a name that cannot be drawn as what this Mac's clipboard held.
    const kind = (sent === 'displaced' ? 'displaced (from the phone)' : sent) as ClipItem['kind'];
    const entry: ClipItem = {
      kind,
      // Defect 269: only a text entry keeps text. Any other kind carrying it would be de-duplicated against real
      // rows by that text, and could evict this Mac's own Restore row.
      text: kind === 'text' && typeof payload.text === 'string' ? payload.text : undefined,
      atMs: Number(payload.atMs ?? Date.now()),
      source: 'phone',
      package: typeof payload.package === 'string' ? payload.package : undefined,
      appName: typeof payload.appName === 'string' ? payload.appName : undefined,
    };
    // D2: an image keeps its dimensions and a drawable thumbnail, never its `data`. It still goes to
    // [receive], whose guard keeps it without applying it — this Mac cannot copy an image until D9.
    const image = clipImageMeta(payload);
    if (image) entry.image = image;
    // D4: an image's size, length and digest are checked before anything is kept or written.
    if (entry.kind === 'image') {
      const check = verifyArrivingImage(payload);
      // The pasteboard type comes from the declared `mime`, vetted by [clipImageMeta]; one it cannot vet is a
      // malformed payload, refused like any other shape failure rather than written under a guessed type.
      const format = entry.image?.mime ?? null;
      if (!check.ok || format === null) {
        const refused = this.refuseImage(entry, check.ok ? { reason: 'damaged', why: 'shape' } : check);
        if (!refused.ok) {
          this.answerImagePush(requestId, {
            code: 'BAD_REQUEST',
            message: refused.reason === 'imageTooLarge' ? imageTooLargeSentence(Number(payload.bytes)) : CLIP_IMAGE_DAMAGED_FROM_PHONE,
          });
        }
        return refused;
      }
      // D6's echo rule: this image is never pushed back to the phone that just sent it.
      this.imageEcho.arrived(String(payload.sha256));
      // D9: offered whatever its `origin` says — [clipArrivalAction] has no image branch that applies.
      if (this.offerImage(entry, check.data, format, originClass(payload))) this.answerImagePush(requestId, { offered: true });
      return { ok: true };
    }
    if (entry.kind === 'text' && entry.text !== undefined && clipArrivalAction(payload) === 'offer') {
      this.offer(entry, entry.text, originClass(payload));
      return { ok: true };
    }
    this.receive(entry);
    return { ok: true };
  }

  private imagesRefused = 0;
  private imageReplies = 0;

  /**
   * Ruling (b): answers the phone's image push — **only** an image, **only** on a session that negotiated
   * `clip.image`, **only** when the push carried an id. A text push is an event; answering it would earn
   * `FEATURE_UNAVAILABLE` back from an older phone. Nothing is answered when nothing was offered and
   * nothing was refused: an image kept with no session to bind it to is not "offered".
   */
  private answerImagePush(requestId: string | undefined, answer: { offered: true } | { code: string; message: string }): void {
    const link = this.link();
    if (requestId === undefined || !link || !clipImageNegotiated(link.negotiated())) return;
    this.imageReplies += 1;
    if ('offered' in answer) {
      link.reply(requestId, { offered: true });
      log.info('clipboard', `Answered the phone's image push: offered — ${this.imageReplies} answer(s) sent`);
    } else {
      link.replyError(requestId, answer.code, answer.message);
      log.info('clipboard', `Answered the phone's image push: ${answer.code}, with the sentence — ${this.imageReplies} answer(s) sent`);
    }
  }

  /** D9: holds a verified phone image as **the** pending image offer. Never writes the pasteboard. */
  private offerImage(entry: ClipItem, data: Buffer, mime: 'image/png' | 'image/jpeg', origin: string): boolean {
    this.received += 1;
    const session = this.session();
    const receivedAtMs = Date.now();
    const sha256 = createHash('sha256').update(data).digest('hex');
    const what = `${mime} ${entry.image?.width ?? '?'}×${entry.image?.height ?? '?'}, ${data.length} bytes`;
    if (!session) {
      this.history.add({ ...entry, receivedAtMs, applied: false });
      this.notify({ ...entry, applied: false });
      log.info('clipboard', `An image from the phone (origin ${origin}, ${what}) was kept, not offered: no session to bind it to — ${this.tally()}`);
      return false;
    }
    const { offer, replaced } = this.imageOffers.put({
      data, mime, sha256, width: entry.image?.width, height: entry.image?.height, atMs: entry.atMs, session,
    });
    if (replaced) this.offerGone(replaced);
    this.offered += 1;
    // The digest, so the copied row retires this one (D10 dedupe); no bytes, so it is never copyable from history.
    this.history.add({ ...entry, receivedAtMs, applied: false, offerId: offer.id, sha256 });
    this.notify({ ...entry, applied: false, offerId: offer.id });
    this.options.hooks?.offered(offer.id, 'image');
    const timer = setTimeout(() => this.sweepOffers(), OFFER_TTL_MS + 50);
    (timer as unknown as { unref?: () => void }).unref?.();
    log.info(
      'clipboard',
      `Offered an image from the phone (origin ${origin}): ${what}, NOT applied — waiting for Copy; ` +
        `one image offer at a time${replaced ? ', the previous one replaced' : ''} — ${this.tally()}`,
    );
    return true;
  }

  /** The digest the watcher would compute from this Mac's pasteboard now, or null with no image there. */
  private readBackSha(): string | null {
    const reader = this.options.imageReader;
    if (!reader?.present()) return null;
    const read = reader.read();
    return read.ok ? createHash('sha256').update(read.data).digest('hex') : 'sha256' in read ? read.sha256 : null;
  }

  /**
   * D4. **Over the limit:** a peer bug; nothing is decoded, kept or written — a log line, no history entry.
   * **Damaged** (length or digest wrong, or no usable `data`): one refused entry in the history, drawn with
   * the damaged sentence and no thumbnail, and nothing written to the pasteboard. Neither line carries the
   * image, the thumbnail or any part of either digest.
   */
  private refuseImage(entry: ClipItem, check: { reason: 'tooLarge'; bytes: number } | { reason: 'damaged'; why: string }): ClipArrivalOutcome {
    this.received += 1;
    this.imagesRefused += 1;
    const what = `${entry.image?.mime ?? 'unknown type'} ${entry.image?.width ?? '?'}×${entry.image?.height ?? '?'}`;
    if (check.reason === 'tooLarge') {
      log.warn(
        'clipboard',
        `Refused an image from the phone: ${what}, declares ${check.bytes} bytes, over the ${CLIP_IMAGE_MAX_BYTES} byte limit; ` +
          `not decoded, nothing kept or written — ${this.imagesRefused} image(s) refused; ${this.tally()}`,
      );
      return { ok: false, code: 'BAD_REQUEST', reason: 'imageTooLarge' };
    }
    const refused: ClipItem = { ...entry, image: { ...(entry.image ?? {}), thumbUrl: null, damaged: true } };
    this.history.add({ ...refused, receivedAtMs: Date.now(), applied: false });
    this.notify({ ...refused, applied: false });
    log.warn(
      'clipboard',
      `An image from the phone arrived damaged (${check.why} check failed): ${what}, declared ${entry.image?.bytes ?? '?'} bytes; ` +
        `nothing written — ${this.imagesRefused} image(s) refused; ${this.tally()}`,
    );
    return { ok: false, code: 'BAD_REQUEST', reason: 'imageDamaged' };
  }

  /** Holds an arriving text as a pending offer. Never writes the clipboard; never logs the text. */
  private offer(entry: ClipItem, text: string, origin: string): void {
    this.received += 1;
    const session = this.session();
    const created = session
      ? this.offers.create({ text, atMs: entry.atMs, appName: entry.appName, package: entry.package, session })
      : null;
    const receivedAtMs = Date.now();
    if (!created) {
      this.history.add({ ...entry, receivedAtMs, applied: false });
      this.notify({ ...entry, applied: false });
      log.info(
        'clipboard',
        `An arriving entry (origin ${origin}) was not applied and not offered: ` +
          `${session ? `over the ${MAX_TEXT_BYTES} byte cap` : 'no session to bind it to'} — ${this.tally()}`,
      );
      return;
    }
    for (const id of created.evicted) this.offerGone(id);
    this.offered += 1;
    const offerId = created.offer.id;
    this.history.add({ ...entry, receivedAtMs, applied: false, offerId });
    this.notify({ ...entry, applied: false, offerId });
    this.options.hooks?.offered(offerId);
    const timer = setTimeout(() => this.sweepOffers(), OFFER_TTL_MS + 50);
    (timer as unknown as { unref?: () => void }).unref?.();
    log.info(
      'clipboard',
      `Offered an arriving entry (origin ${origin}): ${byteLength(text)} bytes, NOT applied — ` +
        `waiting for Copy, at most ${OFFERS_MAX} pending — ${this.tally()}`,
    );
  }

  private sweepOffers(): void {
    const gone = [...this.offers.sweep(), ...this.imageOffers.sweep()];
    if (gone.length === 0) return;
    for (const id of gone) this.offerGone(id);
    log.info('clipboard', `${gone.length} offer(s) expired; the clipboard was not touched — ${this.tally()}`);
    this.onChanged();
  }

  /**
   * **Copy**, on an offer: applies exactly that offer's text, once, on the session it arrived on.
   * A refusal writes nothing.
   */
  copyOffer(offerId: string): PhoneResult<{ bytes: number }> {
    if (this.imageOffers.owns(offerId)) return this.copyImageOffer(offerId);
    const taken = this.offers.take(offerId, this.session());
    if (!taken.ok) {
      this.offerRefusals += 1;
      if (taken.refusal !== 'other-session') this.offerGone(offerId);
      log.info('clipboard', `Refused a Copy on an offer: ${taken.refusal} — nothing written — ${this.tally()}`);
      this.onChanged();
      return { ok: false, reason: offerRefusalText(taken.refusal) };
    }
    this.offerGone(offerId);
    const { offer } = taken;
    this.offersCopied += 1;
    this.applyArrival(
      { kind: 'text', text: offer.text, atMs: offer.atMs, source: 'phone', package: offer.package, appName: offer.appName },
      offer.text,
      true,
    );
    return { ok: true, data: { bytes: byteLength(offer.text) } };
  }

  /**
   * D9, **Copy** on the image offer: writes exactly the bytes that arrived, as `public.png` or `public.jpeg`,
   * once, on the session it arrived on. What it replaces is kept the way text is — a `displaced` entry
   * Restore puts back — and the echo is armed from **what the watcher will read back**, not from the
   * arrival's digest: the pasteboard may hand a reader other bytes for the same picture.
   */
  private copyImageOffer(offerId: string): PhoneResult<{ bytes: number }> {
    const taken = this.imageOffers.take(offerId, this.session());
    if (!taken.ok) {
      this.offerRefusals += 1;
      if (taken.refusal !== 'other-session') this.offerGone(offerId);
      log.info('clipboard', `Refused a Copy on the image offer: ${taken.refusal} — nothing written — ${this.tally()}`);
      this.onChanged();
      return { ok: false, reason: offerRefusalText(taken.refusal) };
    }
    this.offerGone(offerId);
    const { offer } = taken;
    this.offersCopied += 1;
    // An image already on the pasteboard is not kept here (a displaced entry holds text); D10 decides
    // whether history holds images. The log says which happened, so a missing Restore is explained.
    const imageThere = !clipboard.readText() && (this.options.imageReader?.present() ?? false);
    const guard: RestoreGuard = { imageSha: null };
    const displaced = this.captureDisplaced(null, guard);
    const thumbUrl = this.thumbOf(offerId);
    const { back, armed } = this.writeImageBytes(offer.data, offer.mime);
    guard.imageSha = back;
    this.imageEcho.arrived(armed);
    this.applied += 1;
    this.addImageRow(
      {
        kind: 'image', atMs: offer.atMs, source: 'phone', receivedAtMs: Date.now(), applied: true, copiedByPerson: true,
        image: { mime: offer.mime, width: offer.width, height: offer.height, bytes: offer.data.length, thumbUrl },
      },
      offer.sha256, offer.data, offer.mime,
    );
    this.onChanged();
    log.info(
      'clipboard',
      `Copied the image offer to this Mac's clipboard: ${offer.mime}, ${offer.data.length} bytes, previous clipboard ` +
        `${imageThere ? 'an image, not kept' : displaced}; echo armed from the ${back ? 'read-back' : 'arrival (no read-back)'} — ${this.tally()}`,
    );
    return { ok: true, data: { bytes: offer.data.length } };
  }

  /**
   * Writes image bytes to the pasteboard unconverted and arms "do not send this back automatically" from
   * what the watcher will **read back**, falling back to the bytes' own digest when no read-back exists.
   */
  private writeImageBytes(data: Buffer, mime: 'image/png' | 'image/jpeg'): { back: string | null; armed: string } {
    clipboard.writeBuffer(mime === 'image/png' ? 'public.png' : 'public.jpeg', data);
    const back = this.readBackSha();
    const armed = back ?? createHash('sha256').update(data).digest('hex');
    this.imageEcho.wroteLocally(armed);
    return { back, armed };
  }

  /**
   * D10: the one way an image row enters the history. `sha256` must be **verified** (computed here or
   * checked on arrival). With `data` at or under the preview cap the bytes are kept and the row gets a
   * handle; over it, the row keeps its thumbnail and says so; with no `data` it is a description only.
   */
  private addImageRow(row: ClipItem, sha256: string, data: Uint8Array | null, mime: 'image/png' | 'image/jpeg'): void {
    const whole = data !== null && imageSizeVerdict(data.length) === 'whole';
    const image = { ...(row.image ?? { thumbUrl: null }) };
    if (whole) {
      image.kept = true;
      this.keptBytes.set(sha256, { data: Buffer.from(data), mime });
    } else if (data !== null) {
      image.tooLargeToKeep = true;
    }
    this.imageRowSeq += 1;
    this.history.add({ ...row, image, sha256, ...(whole ? { id: `image-${this.imageRowSeq}` } : {}) });
    this.pruneKept();
  }

  /** Drops bytes no kept row refers to any more — called on every history removal and after every image add. */
  private pruneKept(): void {
    if (this.keptBytes.size === 0) return;
    const held = new Set(
      this.history.newestFirst().filter((e) => e.kind === 'image' && e.image?.kept && e.sha256).map((e) => e.sha256!),
    );
    for (const key of this.keptBytes.keys()) if (!held.has(key)) this.keptBytes.delete(key);
  }

  /** How many images this side holds whole — for the tests and the tally. */
  keptImages(): number {
    return this.keptBytes.size;
  }

  /**
   * D10, **Copy** on a kept image row: puts exactly its bytes on this Mac's clipboard again. Named by the
   * row's handle — the bytes never cross IPC. Like `use` for text: the watcher's next poll does not send it.
   */
  useImage(id: string): PhoneResult<{ bytes: number }> {
    const row = this.history.newestFirst().find((e) => e.kind === 'image' && e.id === id && e.image?.kept);
    const kept = row?.sha256 ? this.keptBytes.get(row.sha256) : undefined;
    if (!kept) {
      log.info('clipboard', `Refused a Copy from history: that image is no longer kept here — nothing written — ${this.tally()}`);
      return { ok: false, reason: 'That image is no longer kept here, so there is nothing to copy. Copy it again where it came from.' };
    }
    const { back } = this.writeImageBytes(kept.data, kept.mime);
    log.info(
      'clipboard',
      `Copied an image from history to this Mac's clipboard: ${kept.mime}, ${kept.data.length} bytes; ` +
        `the watcher will not send it (${back ? 'read-back' : 'its own digest'}) — ${this.tally()}`,
    );
    return { ok: true, data: { bytes: kept.data.length } };
  }

  /** The vetted thumbnail of the history row an offer was drawn from, so the copied row keeps it. */
  private thumbOf(offerId: string): string | null {
    return this.history.newestFirst().find((e) => e.offerId === offerId)?.image?.thumbUrl ?? null;
  }

  /** **Dismiss**, on an offer. The clipboard is not touched. */
  dismissOffer(offerId: string): PhoneResult<{ dismissed: boolean }> {
    const dismissed = this.offers.dismiss(offerId) || this.imageOffers.dismiss(offerId);
    this.offerGone(offerId);
    log.info('clipboard', `Offer ${dismissed ? 'dismissed' : 'already gone'}; the clipboard was not touched — ${this.tally()}`);
    this.onChanged();
    return { ok: true, data: { dismissed } };
  }

  /**
   * **Restore**, on a `displaced` entry — only while this Mac's clipboard still holds the entry that
   * displaced it. Anything copied since is never overwritten by an undo.
   */
  restore(id: string): PhoneResult<null> {
    const item = this.history.newestFirst().find((e) => e.kind === 'displaced' && e.id === id);
    const replacedBy = this.restoreGuards.get(id);
    if (!item || item.text === undefined || replacedBy === undefined) {
      return { ok: false, reason: 'That entry is no longer in the history, so there is nothing to put back.' };
    }
    // Text replaced it: the pasteboard must still hold that text. An image replaced it (D9): the pasteboard
    // must still hold that image, by the digest the watcher reads — any copy since, of either kind, refuses.
    const unchanged = 'text' in replacedBy
      ? clipboard.readText() === replacedBy.text
      : replacedBy.imageSha !== null && !clipboard.readText() && this.readBackSha() === replacedBy.imageSha;
    if (!unchanged) {
      log.info('clipboard', `Refused a Restore: the clipboard changed since the entry was replaced — ${this.tally()}`);
      return {
        ok: false,
        reason: 'Your clipboard has changed since this was replaced, so Restore would overwrite what is on it now. Nothing was changed.',
      };
    }
    this.restoreGuards.delete(id);
    this.echo.wroteLocally(item.text);
    clipboard.writeText(item.text);
    log.info('clipboard', `Restored a displaced entry: ${byteLength(item.text)} bytes — ${this.tally()}`);
    return { ok: true, data: null };
  }

  /** Asks the phone for what it holds now. Only answerable while ConnectSuite is on screen there. */
  async request(): Promise<PhoneResult<ClipItem>> {
    const result = await ask(
      this.link(),
      'clipboard',
      MessageType.CLIP_REQUEST,
      {},
      (ack): ClipItem => ({
        kind: String(ack.kind ?? 'text') as ClipItem['kind'],
        text: typeof ack.text === 'string' ? ack.text : undefined,
        atMs: Number(ack.atMs ?? Date.now()),
        source: 'phone',
        package: typeof ack.package === 'string' ? ack.package : undefined,
        appName: typeof ack.appName === 'string' ? ack.appName : undefined,
      }),
    );
    if (result.ok && result.data.kind === 'image') {
      // D8/D9: the answer describes the phone's image and carries no `data`, so there is nothing to copy and
      // no row to keep — a row here would look copyable and is not. Phone → Mac stays a press on the phone.
      log.info('clipboard', `clip.request: the phone's clipboard holds an image; said so, nothing copied or kept — ${this.tally()}`);
      return { ok: false, reason: CLIP_IMAGE_ON_PHONE, code: 'CLIP_IMAGE_ON_PHONE' };
    }
    if (result.ok) {
      // Applied for the same reason a push is: somebody asked the phone for its clipboard, and
      // handing them a row to click afterwards is the behaviour this change exists to remove.
      this.receive(result.data);
    } else {
      this.refused += 1;
      // Logged at info rather than warn: an unfocused phone is the ordinary state of a phone, not
      // a fault. A warn here would fill the file with the feature working as designed.
      log.info('clipboard', `clip.request refused: ${result.reason ?? 'no reason given'} — ${this.tally()}`);
    }
    return result;
  }

  /**
   * Sends this Mac's current clipboard to the phone, which offers or applies it per its setting.
   *
   * **The trigger is not decoration.** `user` is a click on *Send this Mac's clipboard* and skips
   * the unchanged rule, because a person who presses a button twice means it. `automatic` is the
   * watcher, and it must not: a poller that skipped the unchanged rule would re-send the same
   * clipboard every 500 ms for as long as the app was open. That is not a cycle and no echo rule
   * would stop it — it is the failure the button was hiding, and it is why this parameter exists
   * rather than the watcher reusing the click's path.
   */
  async send(trigger: SendTrigger = 'user', opts: SendOptions = {}): Promise<SendResult> {
    const text = clipboard.readText();
    if (!text) {
      // D6: the button sends an image whatever *Sync images* says — a press is a person choosing it.
      // Only when there is no plain text: Office and Pages put a rendered image beside copied text, and
      // that copy is a person's words, not a picture of them.
      if (trigger === 'user' && this.options.imageReader?.present()) return this.sendImage('user', opts);
      return { ok: false, reason: 'This Mac’s clipboard has no text in it.' };
    }
    // Ruling (d): before anything else is decided about this text, including its size.
    const marked = this.looksConcealed();
    if (marked || opts.confirmMarked !== undefined) {
      const verdict = this.markedVerdict(trigger, marked, createHash('sha256').update(`text\0${text}`).digest('hex'), opts.confirmMarked);
      if (verdict !== 'send') return verdict;
    }
    if (tooLarge(text)) {
      this.refused += 1;
      log.info(
        'clipboard',
        `Refused to send ${byteLength(text)} bytes, over the ${MAX_TEXT_BYTES} byte cap; ` +
          `nothing was truncated — ${this.tally()}`,
      );
      return {
        ok: false,
        reason:
          `That is ${Math.round(byteLength(text) / 1024)} KB, over the ` +
          `${MAX_TEXT_BYTES / 1024} KB clipboard limit. Nothing was sent, and nothing was cut short — ` +
          'send it as a file instead.',
      };
    }

    const decision = this.echo.maySend(text, trigger);
    if (!decision.send) {
      // A click gets a sentence; a poll gets silence. The interlock refusing an unchanged clipboard
      // is the watcher working correctly and happens once or twice a second — logging it would bury
      // the file, and the counters carry the ratio instead.
      if (trigger === 'user') {
        log.info('clipboard', `Not sending: ${decision.why} — ${this.tally()}`);
      }
      return {
        ok: false,
        reason:
          decision.why === 'echo'
            ? 'That is the entry the phone just sent — not sending it back.'
            : 'That is already the last thing sent to the phone.',
      };
    }

    const entry: ClipItem = { kind: 'text', text, atMs: Date.now(), source: 'mac' };
    const result = await ask(
      this.link(),
      'clipboard',
      MessageType.CLIP_PUSH,
      { kind: 'text', text, atMs: entry.atMs, source: 'mac' },
      // The ack says what the phone DID, not merely that it heard. A phone that cannot show a
      // notification refuses to replace its own clipboard — see ClipArrival on the phone side and
      // `clip.push` in docs/protocol.md — and this is the only screen left that can say so.
      (ack) => pushAckOf('text', byteLength(text), ack as Record<string, unknown> | undefined),
    );
    if (result.ok) {
      // Counted, echoed and historied whatever the phone did with it: the transfer happened, the
      // entry is in the phone's history, and the interlock MUST be armed either way — an arrival
      // the phone kept can still come back on its next focused read, and disarming here would be
      // an echo loop that only appears on phones with notifications switched off.
      this.sent += 1;
      this.echo.sent(text);
      // A marked clip sent on a person's say-so stays out of this Mac's history (ruling d): the echo is
      // still armed, because the phone can send it back whatever this side remembers.
      if (!marked) {
        this.history.add(entry);
        this.onChanged();
      } else {
        log.info('clipboard', `A clip marked private was sent on a person's say-so: text, ${byteLength(text)} bytes; not kept in this Mac's history`);
      }
      // An OFFER is the phone's default and a state, not a failure (defect 238): only `kept` warns.
      const line = `clip.push → phone: ${byteLength(text)} bytes, ${pushLogWords(result.data)} — ${this.tally()}`;
      if (result.data.arrival === 'kept') log.warn('clipboard', line);
      else log.info('clipboard', line);
    }
    return result;
  }

  /**
   * The last hop of every image send, and the only one: **the gate is here, so nothing that builds an
   * image payload can reach the wire around it** (Phase D, D3). D6 adds what calls this — the watcher
   * with *Sync images*, and the manual button — along with the size refusal, conversion, markers and echo.
   *
   * Refused for a phone without `clip.image`: nothing is sent, and the result carries
   * [CLIP_IMAGE_NOT_NEGOTIATED] with `code: 'CLIP_IMAGE_NOT_NEGOTIATED'` the first time in a session and
   * `'CLIP_IMAGE_NOT_NEGOTIATED_SAID'` after, so a caller shows the sentence once. The log line names the
   * kind, mime, dimensions and size — never the image, the thumbnail or any part of the digest.
   */
  async pushImage(payload: ClipImagePayload): Promise<PhoneResult<{ bytes: number; applied?: boolean; note?: string }>> {
    const what = `${payload.mime} ${payload.width}×${payload.height}, ${payload.bytes} bytes`;
    return this.imageRefusal(what) ?? this.wireImage(payload, what);
  }

  /**
   * The D3 gate, asked **once** per attempt: `decide` remembers that it spoke, so asking twice would eat
   * the once-per-session sentence. `null` is "go on" — including when disconnected, where `ask` refuses
   * without sending, with the not-connected sentence.
   */
  private imageRefusal(what: string): PhoneResult<never> | null {
    const link = this.link();
    if (!link?.isConnected()) return null;
    const decision = this.imageGate.decide(link.negotiated(), this.session());
    if (decision.send) return null;
    if (decision.sentence !== null) {
      log.info('clipboard', `Not sending an image (${what}): the phone has not negotiated clip.image — said once this session — ${this.tally()}`);
    }
    return {
      ok: false,
      reason: CLIP_IMAGE_NOT_NEGOTIATED,
      code: decision.sentence !== null ? 'CLIP_IMAGE_NOT_NEGOTIATED' : 'CLIP_IMAGE_NOT_NEGOTIATED_SAID',
    };
  }

  /** The wire half. Private, and reached only past [imageRefusal]. */
  private async wireImage(payload: ClipImagePayload, what: string): Promise<PhoneResult<PushAck>> {
    const link = this.link();
    const result = await ask(
      link,
      'clipboard',
      MessageType.CLIP_PUSH,
      payload as unknown as Record<string, unknown>,
      (ack) => pushAckOf('image', payload.bytes, ack as Record<string, unknown> | undefined),
    );
    if (result.ok) {
      this.sent += 1;
      const line = `clip.push → phone: image ${what}, ${pushLogWords(result.data)} — ${this.tally()}`;
      if (result.data.arrival === 'kept') log.warn('clipboard', line);
      else log.info('clipboard', line);
    }
    return result;
  }

  /**
   * The echo interlock for images, keyed by `sha256` — **the same `ClipEcho`**, not a copy of its rule
   * (docs/protocol.md → *Echo*, "compared by `sha256`"; `scripts/check-clip-echo.mjs`). A second instance
   * rather than the text one, so a digest and a text never meet in one comparison.
   */
  private readonly imageEcho = new ClipEcho();
  /** The image refusal last spoken by an automatic send, by digest: one sentence per image, not per poll. */
  private lastRefusedImage: string | null = null;
  /** Defect 268: the image the phone last answered with a refusal, and its sentence, for an automatic send. */
  private phoneRefusedImage: { sha256: string; sentence: string } | null = null;
  private imagesSent = 0;
  private imagesWithheld = 0;

  /**
   * Sends what this Mac's pasteboard holds as an image (Phase D, D6). The order is the point — each
   * step is cheaper than the next, and nothing is read or encoded that a cheaper step could refuse:
   *
   * 1. **An automatic send with *Sync images* off does nothing**, says nothing, and reads no image.
   * 2. No image on the pasteboard: nothing to do.
   * 3. **A concealed, transient or auto-generated marker** (by `has`): not sent, not kept, not logged
   *    beyond a count.
   * 4. **The D3 gate**: a phone without `clip.image` is told once per session, before any read.
   * 5. The read; a format this build cannot convert, or a thumbnail it cannot make, is refused.
   * 6. **Over 8 MiB is refused before sending**, with its size. Nothing is ever cut down to fit.
   * 7. **Echo by `sha256`**: never the image the phone just sent; an automatic trigger never the same
   *    image twice.
   *
   * An automatic refusal at 5 or 6 is spoken **once per image** — a history row, a log line and the
   * returned sentence — and is silent on every later poll of the same image. A press always answers.
   */
  async sendImage(trigger: SendTrigger, opts: SendOptions = {}): Promise<SendResult> {
    const reader = this.options.imageReader;
    if (trigger === 'automatic' && !(this.options.syncImages?.() ?? false)) {
      return { ok: false, reason: '', code: 'SYNC_IMAGES_OFF' };
    }
    if (!reader?.present()) return { ok: false, reason: 'This Mac’s clipboard has no image in it.', code: 'NO_IMAGE' };
    // Ruling (d): the watcher never sends, or reads, a marked image. A press reads it — to bind the
    // question to these bytes — and asks below.
    const marked = reader.marked();
    if (marked && trigger === 'automatic') {
      this.imagesWithheld += 1;
      return { ok: false, reason: '', code: 'IMAGE_MARKED' };
    }
    const gate = this.imageRefusal('an image on this Mac’s clipboard');
    if (gate) return gate;

    const read = reader.read();
    if (!read.ok) {
      if (read.reason === 'none') return { ok: false, reason: 'This Mac’s clipboard has no image in it.', code: 'NO_IMAGE' };
      if (read.reason === 'unsupportedFormat') {
        return this.refuseImageSend(trigger, read.sha256, imageFormatSentence(read.format), 'IMAGE_FORMAT', `format ${read.format}`);
      }
      return this.refuseImageSend(trigger, read.sha256, NO_THUMB_SENTENCE, 'IMAGE_THUMB', 'no thumbnail fits 32 KiB');
    }
    const built = buildClipImage({ ...read, atMs: Date.now(), source: 'mac' });
    if (!built.ok) {
      const sha = createHash('sha256').update(read.data).digest('hex');
      if (built.reason === 'tooLarge') {
        return this.refuseImageSend(trigger, sha, imageTooLargeSentence(built.bytes), 'IMAGE_TOO_LARGE', `${built.bytes} bytes, over ${CLIP_IMAGE_MAX_BYTES}`);
      }
      return this.refuseImageSend(trigger, sha, NO_THUMB_SENTENCE, 'IMAGE_THUMB', built.reason);
    }
    const payload = built.payload;
    if (marked || opts.confirmMarked !== undefined) {
      const verdict = this.markedVerdict(trigger, marked, `image\0${payload.sha256}`, opts.confirmMarked);
      if (verdict !== 'send') return verdict;
    }
    const echo = this.imageEcho.maySend(payload.sha256, trigger);
    if (!echo.send) {
      if (echo.why === 'unchanged') return { ok: false, reason: 'That is already the last image sent to the phone.', code: 'IMAGE_UNCHANGED' };
      return { ok: false, reason: 'That is the image the phone just sent — not sending it back.', code: 'IMAGE_ECHO' };
    }
    // Defect 268: an image the phone answered with a refusal is not pushed again by the watcher on every
    // poll. Keyed by digest; a press always asks; a link drop or a successful send forgets it.
    if (trigger === 'automatic' && this.phoneRefusedImage?.sha256 === payload.sha256) {
      return { ok: false, reason: this.phoneRefusedImage.sentence, code: 'IMAGE_PHONE_REFUSED_SAID' };
    }
    const what = `${payload.mime} ${payload.width}×${payload.height}, ${payload.bytes} bytes`;
    const result = await this.wireImage(payload, what);
    if (!result.ok && trigger === 'automatic' && result.code !== undefined) {
      // The phone answered, and the answer was no (`BAD_REQUEST` for a damaged or unsupported image). A result
      // with no code is no answer at all — a timeout or a dropped link — and the next poll may try again.
      this.phoneRefusedImage = { sha256: payload.sha256, sentence: result.reason };
      this.history.add({ kind: 'image', atMs: Date.now(), source: 'mac', image: { thumbUrl: null, refused: result.reason } });
      this.onChanged();
      this.imagesWithheld += 1;
      log.info(
        'clipboard',
        `The phone refused an image (automatic, ${what}): ${result.code}; not sent again until it changes or the link drops — ` +
          `images: ${this.imagesSent} sent / ${this.imagesWithheld} withheld; ${this.tally()}`,
      );
      return { ok: false, reason: result.reason, code: 'IMAGE_PHONE_REFUSED' };
    }
    if (result.ok) {
      this.phoneRefusedImage = null;
      this.imageEcho.sent(payload.sha256);
      this.imagesSent += 1;
      this.lastRefusedImage = null;
      if (!marked) {
        const meta = clipImageMeta(payload);
        this.addImageRow({ kind: 'image', atMs: payload.atMs, source: 'mac', ...(meta ? { image: meta } : {}) }, payload.sha256, read.data, payload.mime);
        this.onChanged();
      } else {
        log.info('clipboard', `A clip marked private was sent on a person's say-so: image, ${payload.bytes} bytes; not kept in this Mac's history`);
      }
    }
    return result;
  }

  private refuseImageSend(trigger: SendTrigger, sha256: string, sentence: string, code: string, why: string): PhoneResult<never> {
    if (trigger === 'automatic') {
      if (this.lastRefusedImage === sha256) return { ok: false, reason: sentence, code: `${code}_SAID` };
      this.lastRefusedImage = sha256;
      this.history.add({ kind: 'image', atMs: Date.now(), source: 'mac', image: { thumbUrl: null, refused: sentence } });
      this.onChanged();
    }
    this.imagesWithheld += 1;
    log.info('clipboard', `Not sending an image (${trigger}): ${why}; nothing sent — images: ${this.imagesSent} sent / ${this.imagesWithheld} withheld; ${this.tally()}`);
    return { ok: false, reason: sentence, code };
  }

  /** The phone's history, newest first. This Mac's own is [entries]. */
  async phoneHistory(limit = 20): Promise<PhoneResult<ClipItem[]>> {
    return ask(
      this.link(),
      'clipboard',
      MessageType.CLIP_HISTORY,
      { limit },
      // D2: through [clipHistoryRows], so a row carrying an image reaches the renderer as dimensions
      // and a vetted thumbnail, never as raw `data`, and an unknown kind is kept rather than dropped.
      (ack) => clipHistoryRows(rows(ack, 'entries')) as unknown as ClipItem[],
    );
  }

  /**
   * The history for the main window. A `displaced` entry goes **without its text** — Restore is by id —
   * and an offered entry says whether its offer is still pending.
   */
  entries(): ClipItem[] {
    return this.history.newestFirst().map((entry) => {
      if (entry.kind === 'displaced') {
        const { text: _hidden, ...rest } = entry;
        return rest;
      }
      if (entry.sha256 !== undefined) {
        // D10: the digest is a local key; the window names a row by its handle and never needs it.
        const { sha256: _local, ...rest } = entry;
        entry = rest;
      }
      return entry.offerId ? { ...entry, offerPending: this.offers.has(entry.offerId) || this.imageOffers.has(entry.offerId) } : entry;
    });
  }

  /**
   * Puts an older entry on this Mac's clipboard, from a click on a history row.
   *
   * Also the Restore path for a `displaced` entry, which is the undo the contract required before
   * the confirmation could be removed. Both tell the interlock this side wrote its own clipboard,
   * so the watcher's next poll does not read the write back out and send it.
   */
  use(text: string): void {
    this.echo.wroteLocally(text);
    clipboard.writeText(text);
    log.info('clipboard', `Applied an entry to this Mac's clipboard: ${byteLength(text)} bytes — ${this.tally()}`);
  }

  /**
   * This connect completed a new pairing (DEC-02 A; docs/protocol.md → The echo → *The connect that
   * completes pairing*). What the pasteboard holds now was there before the person paired, so it is
   * treated as already sent: the **unchanged** rule is armed with it and nothing is sent. Only a copy
   * made after pairing goes to the phone automatically; a press of *Send this Mac's clipboard* still
   * sends, because `user` skips the unchanged rule.
   *
   * `wroteLocally`, never `arrived`: arming the echo rule would make that press refuse as an echo.
   * Called by main.ts on `PAIRED_THIS_CONNECT_EVENT`, which fires before this connect's first
   * `connected` status, so no `clear()` (non-connected ticks only) undoes it before the first poll.
   *
   * The image half arms only when the watcher could send an image at all (*Sync images* on, an image
   * present, no private marker) — otherwise nothing is read. Logged by kind and size, never content.
   */
  pairedJustNow(): void {
    const text = clipboard.readText();
    if (text) this.echo.wroteLocally(text);
    let image = 'no image armed';
    const reader = this.options.imageReader;
    if (!text && (this.options.syncImages?.() ?? false) && reader?.present() && !reader.marked()) {
      const read = reader.read();
      if (read.ok) {
        this.imageEcho.wroteLocally(createHash('sha256').update(read.data).digest('hex'));
        image = `an image of ${read.data.byteLength} bytes armed`;
      }
    }
    log.info(
      'clipboard',
      `A new pairing completed on this connect: ${text ? `text of ${byteLength(text)} bytes armed` : 'no text'}, ${image}; ` +
        'nothing sent — only a copy made after pairing is pushed automatically',
    );
  }

  /**
   * Cleared on disconnect — an entry held against a phone that has gone is a stale claim.
   *
   * The interlock is **not** fully cleared with it. `ClipEcho.linkDropped` drops what this side last
   * sent and keeps what it last received, which is what stops the reconnect bounce: a phone
   * refocusing after a drop reads back the clip this Mac gave it, and a Mac that auto-applies would
   * write that stale text over whatever the person copied in the meantime. See `clipEcho.ts`.
   */
  clear(): number {
    const had = this.history.clear();
    const offers = [...this.offers.clear(), ...this.imageOffers.clear()];
    for (const id of offers) this.offerGone(id);
    this.restoreGuards.clear();
    this.echo.linkDropped();
    this.imageEcho.linkDropped();
    this.lastRefusedImage = null;
    this.phoneRefusedImage = null;
    // Every non-connected status tick runs this (a late arrival can land after the drop); it speaks
    // only when it removed something, so an outage does not rotate the log's evidence out (PC-only
    // audit F1: one outage wrote 148 × "Cleared 0").
    //
    // The window is told on the same condition (row 3, B13). The pane draws `entries()`, which is the
    // history and the offers and nothing else, so a clear that removed neither leaves it unchanged —
    // and each `clip-changed` cost the pane two IPC round trips and a redraw, on every redial tick.
    if (had > 0 || offers.length > 0) {
      this.onChanged();
      log.info('clipboard', `Cleared ${had} clipboard entries and ${offers.length} offer(s): the link dropped`);
    }
    return had;
  }

  /**
   * **Clear all**, from the pane. The list only — the interlock is deliberately untouched.
   *
   * [clear] above also calls `echo.linkDropped()`, and that is right for a dropped link and wrong
   * here: `linkDropped` forgets what this side last *sent*, so the next watcher poll would read
   * this Mac's unchanged clipboard as new and push it to the phone. Emptying a list is not a copy,
   * and it must not cause a send. The clipboards themselves are not touched either — this button
   * empties a history, and a button that silently also blanked your pasteboard would be the most
   * surprising thing in the app.
   */
  clearHistory(): number {
    const had = this.history.clear();
    for (const id of [...this.offers.clear(), ...this.imageOffers.clear()]) this.offerGone(id);
    this.restoreGuards.clear();
    this.onChanged();
    log.info('clipboard', `Cleared ${had} clipboard entries: asked to by the person using the app`);
    return had;
  }
}
