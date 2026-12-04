/**
 * What the Mac says when the phone is not offering `notifications` or `remote` (UI polish plan M2).
 *
 * Both are gated on the one grant, Android's notification access, and the phone's reason for either
 * is about that switch: *"missing Notification access"*, or *"granted in Settings, but Android has not
 * started the service…"* (`Capabilities.kt`). The reason is the phone's and is kept word for word —
 * only made a sentence (capital, full stop), never parsed or paraphrased (`protocol.ts`,
 * `UnavailableCapability`). The Mac adds the one thing true in every case: the screen of Sidekick on
 * the phone that holds the switch. Its Setup row opens Android's notification-access settings
 * directly, which is also where the "turn it off and on again" case is fixed.
 *
 * The two screen names are the phone's own labels, and `notificationAccess.test.ts` reads them from
 * the phone's source so they cannot drift.
 *
 * Plain script, the `selection.ts` shape: no `export`, the bindings at the foot.
 */

const NOTIFICATION_ACCESS_SCREENS = ['Set up Sidekick', 'Show notifications on your Mac'] as const;

function asSentence(text: string): string {
  const trimmed = text.trim();
  const capital = trimmed.charAt(0).toUpperCase() + trimmed.slice(1);
  return /[.!?…]$/.test(capital) ? capital : `${capital}.`;
}

function notificationAccessCopy(reason: string | null): { headline: string; body: string[] } {
  const said = reason && reason.trim() ? asSentence(reason) : 'Notification access is off for Sidekick on the phone.';
  return {
    headline: 'Your phone isn’t sharing its notifications',
    body: [
      said,
      `To turn it on, open Sidekick on your phone and go to ${NOTIFICATION_ACCESS_SCREENS[0]} → ${NOTIFICATION_ACCESS_SCREENS[1]}.`,
    ],
  };
}

{
  const g = globalThis as Record<string, unknown>;
  g.notificationAccessCopy = notificationAccessCopy;
  g.NOTIFICATION_ACCESS_SCREENS = NOTIFICATION_ACCESS_SCREENS;
}

if (typeof module !== 'undefined') {
  module.exports = { notificationAccessCopy, NOTIFICATION_ACCESS_SCREENS };
}
