/**
 * The pairing screen's notice when a round of addresses reached no phone (2.1.2).
 *
 * Users on the phone's own hotspot were stuck on the phone's "No connection from your Mac has reached
 * this phone yet". On that path the Mac dials its gateway, which *is* the phone, so the likeliest block is
 * macOS withholding Local Network access from Sidekick. Which errno a denial produces is not known (a
 * denial may well be a timeout), so this fires on **every** outcome in which nothing answered, rather
 * than on the one fast failure `reachDiagnosis.localNetworkSuspected` keys on.
 *
 * A round where something at the address replied (`refused`, `handshake-stalled`, `answered`) proves
 * local sends work, so it keeps its own, more specific sentence and this returns null.
 *
 * Loaded by the page as a classic script: no `export` (CLAUDE.md, defect 94).
 */

interface PairReachNoticeStatus {
  paired?: boolean;
  phase?: string;
  lastReach?: { kind: string; localNetworkSuspected: boolean };
}

interface PairReachNoticeCopy {
  title: string;
  step: string;
  button: string;
  causes: string[];
}

/** Outcomes in which the phone was reached at some level; anything else is "nothing answered". */
const PAIR_REACH_ANSWERED = ['answered', 'handshake-stalled', 'refused'];

/**
 * Measured on macOS 26.6.1 (2026-12-04): none of six Settings URLs for Local Network opens that pane;
 * each opens Privacy & Security (control: the Camera anchor does open Camera). So the button is named for
 * where it lands, and the step says where to go from there.
 */
const PAIR_NOT_REACHED: PairReachNoticeCopy = {
  title: 'Sidekick can’t reach your phone. macOS may be blocking local network access.',
  step:
    'Open System Settings › Privacy & Security, scroll down to Local Network, and turn on Sidekick. ' +
    'If Sidekick is already on, turn it off and on again, then quit and reopen Sidekick.',
  button: 'Open Privacy & Security',
  causes: [
    'Same Wi-Fi: the Mac and the phone must be on the same Wi-Fi, or the Mac joined to the phone’s hotspot.',
    'VPN off: turn off any VPN on the Mac and on the phone.',
    'Firewall: if you use a firewall app such as Little Snitch or LuLu, allow Sidekick.',
  ],
};

function pairReachNotice(status: PairReachNoticeStatus | null): PairReachNoticeCopy | null {
  if (!status || status.paired || status.phase === 'connected' || !status.lastReach) return null;
  return PAIR_REACH_ANSWERED.includes(status.lastReach.kind) ? null : PAIR_NOT_REACHED;
}

if (typeof globalThis !== 'undefined') {
  (globalThis as unknown as Record<string, unknown>).pairReachNotice = pairReachNotice;
}

if (typeof module !== 'undefined') {
  module.exports = { pairReachNotice, NOT_REACHED: PAIR_NOT_REACHED };
}
