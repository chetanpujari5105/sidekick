import { randomUUID } from 'node:crypto';
import { tooLarge } from '../shared/clipboardHistory';

/**
 * S7 (defect 185): which arriving phone text this Mac applies, and the pending offers it holds instead.
 *
 * `docs/protocol.md` → *Provenance*. The phone stamps every `clip.push` with `origin`, decided by the code
 * path that built it — `clipboard` for its own focused clipboard read, `selection` for text another
 * app handed to the exported `SendSelectionActivity`. **Only the exact string `clipboard` is applied.**
 * Everything else — `selection`, an absent field (every older phone), a different case, a number — is
 * offered, so a value nobody has thought of fails safe. Electron-free; the clock and ids are injectable.
 */

/** The one value that may write this Mac's clipboard on arrival. Compared exactly. */
export const ORIGIN_CLIPBOARD = 'clipboard';
export const ORIGIN_SELECTION = 'selection';
/** D8: the phone's **Send image to Mac** button (`docs/protocol.md`). Offered like every other non-clipboard origin;
 * named here only so the log can say what arrived (defect 240). */
export const ORIGIN_MANUAL = 'manual';

/** Apply or offer — decided from the payload alone. */
export function arrivalAction(payload: Record<string, unknown>): 'apply' | 'offer' {
  return payload.origin === ORIGIN_CLIPBOARD ? 'apply' : 'offer';
}

/**
 * D9: the whole arrival rule, both kinds. **A phone image is offered, never applied, whatever its
 * `origin`** — `docs/protocol.md`: *"a phone → Mac image is offered, not applied"*. An image claiming
 * `origin: "clipboard"` is a peer bug under that contract, and it fails safe. Text keeps [arrivalAction].
 */
export function clipArrivalAction(payload: Record<string, unknown>): 'apply' | 'offer' {
  return payload.kind === 'image' ? 'offer' : arrivalAction(payload);
}

/**
 * The Activity row's label for an arriving `clip.push`, from what [ClipboardClient.onPush] actually did.
 * An offer is not on the clipboard (S7), and a refused image did not arrive in any useful sense (D4), so
 * neither may read as *"Received from phone"*.
 */
export function clipArrivalActivityLabel(
  outcome: { ok: true } | { ok: false; reason: 'imageTooLarge' | 'imageDamaged' },
  action: 'apply' | 'offer',
): string {
  if (!outcome.ok) {
    return outcome.reason === 'imageTooLarge' ? 'Refused from phone — image over the 8 MB limit' : 'Refused from phone — image arrived damaged';
  }
  return action === 'offer' ? 'Offered from phone — not copied' : 'Received from phone';
}

/** For log lines: which class of origin arrived. Never the value itself when it is not one we know. */
export function originClass(payload: Record<string, unknown>): 'clipboard' | 'selection' | 'manual' | 'absent' | 'unrecognised' {
  if (payload.origin === ORIGIN_CLIPBOARD) return 'clipboard';
  if (payload.origin === ORIGIN_SELECTION) return 'selection';
  if (payload.origin === ORIGIN_MANUAL) return 'manual';
  if (!('origin' in payload) || payload.origin === undefined) return 'absent';
  return 'unrecognised';
}

/** At most this many offers wait at once; the oldest goes first. */
export const OFFERS_MAX = 5;
/** An offer nobody acted on is withdrawn after this long. The clipboard is never touched by it. */
export const OFFER_TTL_MS = 10 * 60 * 1_000;

/**
 * The native notification's fixed copy. **No part of it is derived from the offer** — no text, no
 * preview, no URL, no app name — because macOS keeps delivered notifications in Notification Center,
 * which is a store this app does not control.
 */
export const OFFER_NOTIFICATION = {
  title: 'Text offered from your phone',
  body: 'Open Sidekick to review it. Nothing was copied.',
} as const;

export interface ClipOffer {
  id: string;
  text: string;
  atMs: number;
  appName?: string;
  package?: string;
  /** The control session the offer arrived on. Copy is refused on any other. */
  session: string;
  expiresAtMs: number;
}

export type OfferRefusal = 'unknown' | 'expired' | 'other-session';

export class ClipOffers {
  private readonly offers = new Map<string, ClipOffer>();

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly newId: () => string = randomUUID,
    private readonly max = OFFERS_MAX,
    private readonly ttlMs = OFFER_TTL_MS,
  ) {}

  /**
   * Holds [text] as a pending offer. Returns the offer, plus any offers it pushed out (to withdraw their
   * notifications) — or null when the text is over the namespace cap and is not kept at all.
   */
  create(entry: { text: string; atMs: number; appName?: string; package?: string; session: string }): {
    offer: ClipOffer;
    evicted: string[];
  } | null {
    if (tooLarge(entry.text)) return null;
    const evicted = this.sweep();
    const offer: ClipOffer = { ...entry, id: this.newId(), expiresAtMs: this.now() + this.ttlMs };
    this.offers.set(offer.id, offer);
    while (this.offers.size > this.max) {
      const oldest = this.offers.keys().next().value as string;
      this.offers.delete(oldest);
      evicted.push(oldest);
    }
    return { offer, evicted };
  }

  /**
   * Consumes offer [id] for a Copy on [session]. Single use: whatever the answer, the offer cannot be
   * copied twice. A refusal from another session leaves it pending for its own.
   */
  take(id: string, session: string | null): { ok: true; offer: ClipOffer } | { ok: false; refusal: OfferRefusal } {
    const offer = this.offers.get(id);
    if (!offer) return { ok: false, refusal: 'unknown' };
    if (this.now() > offer.expiresAtMs) {
      this.offers.delete(id);
      return { ok: false, refusal: 'expired' };
    }
    if (session === null || session !== offer.session) return { ok: false, refusal: 'other-session' };
    this.offers.delete(id);
    return { ok: true, offer };
  }

  dismiss(id: string): boolean {
    return this.offers.delete(id);
  }

  has(id: string): boolean {
    const offer = this.offers.get(id);
    return offer !== undefined && this.now() <= offer.expiresAtMs;
  }

  /** Removes expired offers; returns their ids. */
  sweep(): string[] {
    const gone: string[] = [];
    for (const [id, offer] of this.offers) {
      if (this.now() > offer.expiresAtMs) {
        this.offers.delete(id);
        gone.push(id);
      }
    }
    return gone;
  }

  /** Every pending offer's id — on disconnect, all of them go. */
  clear(): string[] {
    const ids = [...this.offers.keys()];
    this.offers.clear();
    return ids;
  }

  get size(): number {
    return this.offers.size;
  }
}

export function offerRefusalText(refusal: OfferRefusal): string {
  switch (refusal) {
    case 'unknown':
      return 'That offer is no longer waiting — it was copied, dismissed or replaced. Nothing was copied now.';
    case 'expired':
      return 'That offer expired after 10 minutes. Nothing was copied.';
    case 'other-session':
      return 'That offer came over an earlier connection to your phone. Nothing was copied.';
  }
}

/**
 * D9: the notification for an **image** offer. Fixed copy, like [OFFER_NOTIFICATION] and for the same
 * reason — no thumbnail, size or app name reaches Notification Center. *"Text offered"* was true of a
 * selection and false of a picture.
 */
export const IMAGE_OFFER_NOTIFICATION = {
  title: 'Image offered from your phone',
  body: 'Open Sidekick to review it. Nothing was copied.',
} as const;

export interface ClipImageOffer {
  id: string;
  /** The verified bytes — the ones `verifyArrivingImage` checked, never decoded a second time. */
  data: Buffer;
  mime: 'image/png' | 'image/jpeg';
  /** The verified digest — the copied row's dedupe key, which retires the offer's own row. */
  sha256: string;
  width?: number;
  height?: number;
  atMs: number;
  session: string;
  expiresAtMs: number;
}

/**
 * D9 (`docs/protocol.md` → *Phone → Mac: manual send only*): **one** pending image offer at a time, a
 * newer one replacing it, 10 minutes, bound to the session it arrived on. A slot of its own, apart from
 * [ClipOffers]: text offers are capped at five and sized against the 64 KB text cap, and an image must
 * neither evict one of them nor be evicted by one.
 */
export class ClipImageOfferSlot {
  private held: ClipImageOffer | null = null;

  constructor(
    private readonly now: () => number = () => Date.now(),
    private readonly newId: () => string = randomUUID,
    private readonly ttlMs = OFFER_TTL_MS,
  ) {}

  /** Holds the image; returns its offer and the id of the one it replaced (or that had expired), if any. */
  put(entry: Omit<ClipImageOffer, 'id' | 'expiresAtMs'>): { offer: ClipImageOffer; replaced: string | null } {
    const replaced = this.held?.id ?? null;
    this.held = { ...entry, id: this.newId(), expiresAtMs: this.now() + this.ttlMs };
    return { offer: this.held, replaced };
  }

  /** Single use, like [ClipOffers.take]: a refusal from another session leaves it for its own. */
  take(id: string, session: string | null): { ok: true; offer: ClipImageOffer } | { ok: false; refusal: OfferRefusal } {
    const offer = this.held;
    if (!offer || offer.id !== id) return { ok: false, refusal: 'unknown' };
    if (this.now() > offer.expiresAtMs) {
      this.held = null;
      return { ok: false, refusal: 'expired' };
    }
    if (session === null || session !== offer.session) return { ok: false, refusal: 'other-session' };
    this.held = null;
    return { ok: true, offer };
  }

  owns(id: string): boolean {
    return this.held?.id === id;
  }

  has(id: string): boolean {
    return this.held !== null && this.held.id === id && this.now() <= this.held.expiresAtMs;
  }

  dismiss(id: string): boolean {
    if (this.held?.id !== id) return false;
    this.held = null;
    return true;
  }

  /** The expired offer's id, released; or nothing. */
  sweep(): string[] {
    if (this.held && this.now() > this.held.expiresAtMs) {
      const id = this.held.id;
      this.held = null;
      return [id];
    }
    return [];
  }

  /** On disconnect and Clear all: the bytes are let go with it. */
  clear(): string[] {
    const id = this.held?.id;
    this.held = null;
    return id ? [id] : [];
  }

  get size(): number {
    return this.held ? 1 : 0;
  }
}
