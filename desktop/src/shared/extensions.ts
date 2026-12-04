/**
 * `ext` on `hello` / `hello.ack` — docs/protocol.md → Extensions, rules 1–4. The phone's
 * `Extensions.kt` implements the same rules, and both are tested against one fixture,
 * `docs/fixtures/ext-negotiation.json`, so the two parsers cannot drift apart unnoticed.
 */

export const SHARE_FILE = 'share.file';

/**
 * The production promise, separate from the wire version (docs/protocol.md → Extensions → the
 * `share.ask` extension). On `hello`: every ordinary version-2 offer is held for a person's Accept,
 * into a checked receive folder this build can clean up. **Not in [MAC_EXT]**: no build advertises it
 * until `shareAskActivation` opens, and nothing opens it yet.
 */
export const SHARE_ASK = 'share.ask';

/**
 * `share.wait` — how many **minutes** a waiting offer may live (docs/protocol.md → Extensions →
 * `share.wait`, PROPOSED). Both sides advertise their limit; the agreed wait is the lower. Absent on
 * either side, an offer waits 10 minutes — exactly as before the key existed.
 */
export const SHARE_WAIT = 'share.wait';
export const SHARE_WAIT_MINUTES = 30;

/**
 * `fs.blocks` — block-verified, resumable Files pulls above 64 MiB (docs/protocol.md → Block-verified,
 * resumable pulls). Approved by the owner 2026-09-29 for **development builds only**: an unpackaged Mac
 * advertises it, a packaged one only once [FS_BLOCKS_RELEASE] is flipped. The phone's twin is
 * `Extensions.FS_BLOCKS_RELEASE`; both are `false`.
 */
export const FS_BLOCKS = 'fs.blocks';
export const FS_BLOCKS_RELEASE = false;

/** What this Mac advertises for Files, merged beside the share keys. */
export function filesExt(packaged: boolean, release: boolean = FS_BLOCKS_RELEASE): Readonly<Record<string, number>> {
  return !packaged || release ? { [FS_BLOCKS]: 1 } : {};
}

/**
 * Whether the phone may make an **ordinary** share offer on a session with these negotiated
 * extensions: `share.file` ≥ 2 **and** `share.ask` ≥ 1. The phone's `ShareIntake.ordinarySend` is the
 * rule that acts; this is the Mac's statement of it, and both are held to
 * `docs/fixtures/share-ordinary-send.json`. `null` is no live session.
 */
export function ordinarySendNegotiated(negotiated: Readonly<Record<string, number>> | null): boolean {
  if (negotiated === null) return false;
  return (negotiated[SHARE_FILE] ?? 0) >= 2 && (negotiated[SHARE_ASK] ?? 0) >= 1;
}

/**
 * `clip.image` — images on the clipboard (docs/protocol.md → *Images — the `clip.image` extension*,
 * Phase D, D3). Its own key, so its version is never read from `webcam` or `fs.blocks`.
 *
 * **Advertised by every Mac build from D3**, development and packaged alike, and not gated: this Mac
 * already keeps an arriving image safely (D2 — kept, muted, never applied), so advertising it promises
 * nothing this build cannot do. It is not in [MAC_EXT], which four tests pin to the share keys alone;
 * [macAdvertisement] adds it.
 */
export const CLIP_IMAGE = 'clip.image';
export const CLIP_IMAGE_EXT: Readonly<Record<string, number>> = Object.freeze({ [CLIP_IMAGE]: 1 });

/** Whether this session may carry `kind: "image"`: `clip.image` ≥ 1 negotiated. `null` is no live session. */
export function clipImageNegotiated(negotiated: Readonly<Record<string, number>> | null): boolean {
  if (negotiated === null) return false;
  return (negotiated[CLIP_IMAGE] ?? 0) >= 1;
}

/**
 * Everything this Mac advertises in `hello.ext`, composed in one place: the share keys, the Files keys
 * and the webcam keys as their own planners decide them, and [CLIP_IMAGE_EXT]. `main.ts` calls this, so
 * the composition is reachable by a test rather than living in an untestable closure.
 */
export function macAdvertisement(...parts: ReadonlyArray<Readonly<Record<string, number>>>): Readonly<Record<string, number>> {
  return Object.freeze(Object.assign({}, ...parts, CLIP_IMAGE_EXT));
}

/** What this Mac build implements: it can receive and answer a one-file share offer, version 1. */
export const MAC_EXT: Readonly<Record<string, number>> = Object.freeze({ [SHARE_FILE]: 1 });

/** Rules 1–3: anything but a plain object is `{}`; a value that is not an integer ≥ 1 drops that key only. */
export function parseExt(raw: unknown): Record<string, number> {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const out: Record<string, number> = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 2_147_483_647) {
      out[key] = value;
    }
  }
  return out;
}

/** Rule 4: negotiated only when both sides advertise it, at the lower version; otherwise null. */
export function negotiate(
  mine: Readonly<Record<string, number>>,
  theirs: Readonly<Record<string, number>>,
  name: string,
): number | null {
  const a = mine[name];
  const b = theirs[name];
  if (a === undefined || b === undefined) return null;
  return Math.min(a, b);
}

/** Every extension both sides advertised, at its negotiated version. */
export function negotiateAll(
  mine: Readonly<Record<string, number>>,
  theirs: Readonly<Record<string, number>>,
): Record<string, number> {
  const out: Record<string, number> = {};
  for (const name of Object.keys(mine)) {
    const v = negotiate(mine, theirs, name);
    if (v !== null) out[name] = v;
  }
  return out;
}
