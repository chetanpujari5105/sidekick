import type { PairingQrPayload } from '../shared/protocol';

/** The three calls the pairing screen makes on the link — nothing that could end a session. */
export interface ArmableLink {
  armPairing(localAddress: string, rotate?: boolean): PairingQrPayload;
  codeWouldBeAsked(): boolean;
  isPairingArmed(): boolean;
  start(): void;
  retryNow(reason: string): void;
}

/**
 * What opening the pairing screen does to the link, in one home so the `pairing-qr` handler and
 * `pairingArm.test.ts` run the same sequence.
 *
 * Arming a code is the user saying "pair now", and the Mac is the only side that dials out:
 * `forget-device` leaves the client stopped, so without `start()` the phone scans a code nothing is
 * dialling for. **None of the three may disturb a phone that is already connected**, and each is
 * safe for its own reason: `start()` returns when the client is running, `retryNow()` returns when
 * connected, and `armPairing(…, false)` keeps the token and only pushes the expiry out. There is
 * deliberately no `stop()` here — the screen can be opened with ⌘K mid-session.
 */
export function armPairingCode(link: ArmableLink, localAddress: string, rotate: boolean): PairingQrPayload | null {
  // Read before arming: a refresh is an arm of the code that is already live, unrotated.
  const refresh = !rotate && link.isPairingArmed();
  const payload = armIfAsked(link, localAddress, rotate);
  link.start();
  // B15: the renderer re-arms every 60 s while unpaired only to push the same code's expiry out. That changes
  // nothing a phone could act on, so it no longer resets the backoff — before, it restarted the 1 s ladder
  // every minute (361 dials an hour against 124). A phone that scans is dialled at once by
  // [onPairIntentSighting] instead. A first code, a rotated code, a code after expiry and the remembered-phone
  // screen (no code) still retry at once, as before.
  if (payload === null || !refresh) link.retryNow('pairing QR armed');
  return payload;
}

/**
 * The pair-intent watch saw a phone publish this Mac's key: dial it now. A hint only — what it may do, and
 * the bounds on it, are [LinkClient.pairIntentSighted]'s.
 */
export function onPairIntentSighting(link: { pairIntentSighted(): unknown }): void {
  link.pairIntentSighted();
}

/**
 * A code, only when this Mac would really ask the phone for it — otherwise null (defect 207).
 *
 * While a phone is stored the hello carries no `pair`, so a code on screen would be answered
 * `TOKEN_MISSING` whichever phone scans it, and calling it armed is a sentence about a handshake that
 * cannot happen. Both places that draw a code — the pairing screen and the fresh code after a refusal —
 * come through here, so neither can draw one the other would not.
 */
export function armIfAsked(link: Pick<ArmableLink, 'armPairing' | 'codeWouldBeAsked'>, localAddress: string, rotate: boolean): PairingQrPayload | null {
  if (!link.codeWouldBeAsked()) return null;
  return link.armPairing(localAddress, rotate);
}
