/**
 * Whether a mirror session exists, and which of Start / Stop that puts on screen.
 *
 * Until 2026-09-17 nothing in the renderer held this fact. `renderer.ts` enabled both buttons from
 * one input — does the phone advertise `mirror` — so the Mirror inspector drew a full-weight
 * *Stop mirroring* above a full-weight *Start mirroring* while nothing was running, and the same the
 * other way round mid-session. The decision was never wrong; there was nothing to decide from.
 *
 * The transitions live here rather than in `MirrorView` for the reason `CLAUDE.md` gives about
 * `LinkState.afterSessionEnded`: when a defect is about *when* something becomes true, the test has
 * to reach the write. `MirrorView` needs a canvas, a decoder and a bridge; this needs nothing.
 *
 * No `export`: the page loads this as a classic script (defect 94).
 */

type MirrorSession = 'idle' | 'starting' | 'active';

type MirrorSessionEvent =
  /** The Mac asked the phone to start. Stop is offered from this moment — consent can take a while. */
  | 'start-requested'
  /** The phone rejected the start (denied, locked, no projection). */
  | 'start-failed'
  /** `mirror.state` arrived as `running`. */
  | 'phone-running'
  /** `mirror-stopped` that ends the session. */
  | 'stopped'
  /** `mirror-stopped` with `transient` — SECURE_SURFACE; the session is still running. */
  | 'stopped-transient'
  /** The Mac asked the phone to stop. */
  | 'stop-requested';

interface MirrorButtons {
  startShown: boolean;
  startEnabled: boolean;
  stopShown: boolean;
}

function mirrorSessionAfter(session: MirrorSession, event: MirrorSessionEvent): MirrorSession {
  switch (event) {
    case 'start-requested':
      return session === 'active' ? 'active' : 'starting';
    case 'phone-running':
      return 'active';
    case 'start-failed':
      return session === 'starting' ? 'idle' : session;
    case 'stopped':
    case 'stop-requested':
      return 'idle';
    case 'stopped-transient':
      return session;
  }
}

/**
 * Exactly one of the two is on screen. Start is *shown* whenever idle and *enabled* only while the
 * phone advertises mirroring; Stop never depends on the capability, because a capability that drops
 * mid-session must not strand the session it was running.
 */
function mirrorButtons(canMirror: boolean, session: MirrorSession): MirrorButtons {
  const idle = session === 'idle';
  return { startShown: idle, startEnabled: idle && canMirror, stopShown: !idle };
}

/**
 * The sentence under the one button: what pressing it will do, in the phone's terms.
 *
 * MediaProjection consent cannot be cached, so every start is an approval on the phone — said
 * before, not after. **It names the approval, never a button:** Android and the phone's maker word
 * the prompt, and it differs — the SM-S938B shows *Next* or *Share screen*, never the "Start now"
 * this app used to quote. "Approve screen sharing" is also the name of the phone's own
 * notification action, so the Mac's words and the phone's match.
 */
function mirrorNote(canMirror: boolean, session: MirrorSession): string {
  const b = mirrorButtons(canMirror, session);
  if (!b.startShown) {
    return session === 'starting'
      ? 'Waiting for the phone. Approve screen sharing on your phone.'
      : 'Mirroring. Stop ends capture on the phone.';
  }
  return canMirror
    ? 'Every start asks the phone for permission. Approve screen sharing on your phone when it asks.'
    : 'Mirroring needs the phone connected and offering screen capture.';
}

/**
 * The Mirror pane's "what the phone is capturing" line. The decoder keeps the last `capture` it was
 * told about, and only the Mac's own Stop button cleared it, so a stop from the menu bar or the phone
 * left "Capturing 1080×2340" on screen with nothing running (defect 243). A session that is idle
 * captures nothing, whatever was last reported.
 */
function mirrorCaptureText(
  session: MirrorSession,
  capture: { width?: number; height?: number; maxResolution?: number } | null | undefined,
): string {
  if (session === 'idle' || !capture?.width) return 'Not capturing.';
  return `Capturing ${capture.width}×${capture.height} · cap ${capture.maxResolution} on the short edge`;
}

/**
 * Every text the Mirror pane's session painter writes, keyed by element id — the capture line included.
 *
 * The capture line was written only by the 1 s HUD timer, and Chromium throttles a long-hidden page's
 * timers to about once a minute, so a stop left *Capturing…* on screen for up to 75 s while the
 * session itself had already ended (defect 247). The session arrives on time, so the line is drawn
 * where the session changes; the renderer writes every entry of this record, from the session painter
 * and from the timer tick alike, so there is one writer with two triggers rather than two writers.
 */
function mirrorSessionTexts(
  canMirror: boolean,
  session: MirrorSession,
  capture: { width?: number; height?: number; maxResolution?: number } | null | undefined,
): Record<'mirror-session-note' | 'mirror-actual' | 'hero-mirror-label', string> {
  return {
    'mirror-session-note': mirrorNote(canMirror, session),
    'mirror-actual': mirrorCaptureText(session, capture),
    'hero-mirror-label': mirrorButtons(canMirror, session).stopShown ? 'Open mirror' : 'Start mirroring',
  };
}

{
  const g = globalThis as Record<string, unknown>;
  g.mirrorSessionTexts = mirrorSessionTexts;
  g.mirrorSessionAfter = mirrorSessionAfter;
  g.mirrorButtons = mirrorButtons;
  g.mirrorNote = mirrorNote;
  g.mirrorCaptureText = mirrorCaptureText;
}
if (typeof module !== 'undefined') {
  module.exports = { mirrorSessionAfter, mirrorButtons, mirrorNote, mirrorCaptureText, mirrorSessionTexts };
}
