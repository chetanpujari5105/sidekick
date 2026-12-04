import { test } from 'node:test';
import assert from 'node:assert/strict';
const { mirrorSessionAfter, mirrorButtons, mirrorNote } = require('./mirrorSession.ts');

/*
 * The defect: `renderer.ts` enabled Start *and* Stop from one fact — whether the phone advertises
 * `mirror` — so the inspector offered both at full weight while nothing was running. The tests walk
 * the **transitions** a real session goes through, rather than handing `mirrorButtons` a
 * hand-built session: what went wrong was never the decision, it was that no state existed to decide
 * from.
 */

test('idle offers Start and not Stop', () => {
  const b = mirrorButtons(true, 'idle');
  assert.deepEqual(b, { startShown: true, startEnabled: true, stopShown: false });
});

test('a start request offers Stop immediately, before the phone answers', () => {
  // The consent tap can take as long as the person takes to reach their phone. Stop is the way out.
  const session = mirrorSessionAfter('idle', 'start-requested');
  assert.equal(session, 'starting');
  assert.deepEqual(mirrorButtons(true, session), { startShown: false, startEnabled: false, stopShown: true });
});

test('a running phase makes the session active', () => {
  const session = mirrorSessionAfter(mirrorSessionAfter('idle', 'start-requested'), 'phone-running');
  assert.equal(session, 'active');
  assert.equal(mirrorButtons(true, session).stopShown, true);
  assert.equal(mirrorButtons(true, session).startShown, false);
});

test('a refused start returns to idle', () => {
  const session = mirrorSessionAfter(mirrorSessionAfter('idle', 'start-requested'), 'start-failed');
  assert.equal(session, 'idle');
  assert.equal(mirrorButtons(true, session).startShown, true);
});

test('a session-ending stop from the phone returns to idle; a transient one does not', () => {
  const active = 'active';
  assert.equal(mirrorSessionAfter(active, 'stopped'), 'idle');
  // SECURE_SURFACE leaves the session running (defect 23). Offering Start there would offer a
  // second session on top of a live one.
  assert.equal(mirrorSessionAfter(active, 'stopped-transient'), 'active');
});

test('a stop the Mac asked for returns to idle', () => {
  assert.equal(mirrorSessionAfter('active', 'stop-requested'), 'idle');
  assert.equal(mirrorSessionAfter('starting', 'stop-requested'), 'idle');
});

test('a phone that stops advertising mirror still lets a live session be stopped', () => {
  // The capability can drop mid-session. Removing Stop then would strand a running capture.
  assert.deepEqual(mirrorButtons(false, 'active'), { startShown: false, startEnabled: false, stopShown: true });
  assert.deepEqual(mirrorButtons(false, 'idle'), { startShown: true, startEnabled: false, stopShown: false });
});

test('never both at once, in any reachable state', () => {
  const events = ['start-requested', 'phone-running', 'start-failed', 'stopped', 'stopped-transient', 'stop-requested'];
  const seen = new Set<string>(['idle']);
  let frontier = ['idle'];
  while (frontier.length) {
    const next: string[] = [];
    for (const s of frontier) for (const e of events) {
      const t = mirrorSessionAfter(s, e);
      if (!seen.has(t)) { seen.add(t); next.push(t); }
    }
    frontier = next;
  }
  assert.deepEqual([...seen].sort(), ['active', 'idle', 'starting']);
  for (const s of seen) for (const can of [true, false]) {
    const b = mirrorButtons(can, s);
    assert.notEqual(b.startShown, b.stopShown, `${s}/${can}: exactly one of Start and Stop is on screen`);
  }
});

test('the waiting sentence asks for the approval by the name the phone uses', () => {
  // "Approve screen sharing" is the phone notification's own action label (Feature F).
  assert.equal(mirrorNote(true, 'starting'), 'Waiting for the phone. Approve screen sharing on your phone.');
  assert.match(mirrorNote(true, 'idle'), /Approve screen sharing on your phone/);
});

test('no mirror sentence quotes a button of Android\'s prompt', () => {
  const quoted = /["“][A-Z][^"”]{1,30}["”]/;
  // Control: the pattern sees the sentence this app once shipped.
  assert.ok(quoted.test('Tap "Start now" on the phone.'));
  let checked = 0;
  for (const can of [true, false]) {
    for (const session of ['idle', 'starting', 'active']) {
      const note = mirrorNote(can, session);
      assert.ok(!quoted.test(note), note);
      assert.ok(!/start now/i.test(note), note);
      checked++;
    }
  }
  assert.equal(checked, 6);
});

/*
 * Defect 243: after Stop Mirroring from the menu bar (and after the phone stopped it), the Mirror
 * pane went on reading "Capturing 1080×2340 · cap 1080 on the short edge". The readout drew from the
 * last `capture` the decoder held, and only the Mac's own Stop button cleared it. The sessions here
 * come from `mirrorSessionAfter`, walking the real events, so a rule keyed on a session a stop does
 * not produce cannot pass.
 */
test('243: no capture is claimed once a session has stopped, however it stopped', () => {
  const { mirrorCaptureText } = require('./mirrorSession.ts');
  const last = { width: 1080, height: 2340, maxResolution: 1080 };
  const running = mirrorSessionAfter(mirrorSessionAfter('idle', 'start-requested'), 'phone-running');
  for (const ended of ['stopped', 'stop-requested'] as const) {
    const session = mirrorSessionAfter(running, ended);
    assert.equal(mirrorCaptureText(session, last), 'Not capturing.', `after ${ended}`);
  }
  // Controls: a running session, and a transient stop (a secure screen — the session goes on), still say what is captured.
  assert.equal(mirrorCaptureText(running, last), 'Capturing 1080×2340 · cap 1080 on the short edge');
  assert.equal(mirrorCaptureText(mirrorSessionAfter(running, 'stopped-transient'), last), 'Capturing 1080×2340 · cap 1080 on the short edge');
  assert.equal(mirrorCaptureText(running, null), 'Not capturing.');
});

test('247: the texts painted on a session change include the capture line, from that session', () => {
  const { mirrorSessionTexts, mirrorSessionAfter: after } = require('./mirrorSession.ts');
  const last = { width: 1080, height: 2340, maxResolution: 1080 };
  // The capture line used to be written only by the 1 s HUD timer, which a hidden page throttles to
  // about once a minute — so a stop drew *Capturing…* for up to 75 s. The session painter must write it.
  const running = after(after('idle', 'start-requested'), 'phone-running');
  assert.equal(mirrorSessionTexts(true, running, last)['mirror-actual'], 'Capturing 1080×2340 · cap 1080 on the short edge');
  for (const ended of ['stopped', 'stop-requested'] as const) {
    const idle = after(running, ended);
    const texts = mirrorSessionTexts(true, idle, last);
    assert.equal(texts['mirror-actual'], 'Not capturing.', `after ${ended}, with the last capture still held`);
    assert.equal(texts['mirror-session-note'], require('./mirrorSession.ts').mirrorNote(true, idle));
    assert.equal(texts['hero-mirror-label'], 'Start mirroring');
  }
  assert.equal(mirrorSessionTexts(true, running, last)['hero-mirror-label'], 'Open mirror');
  assert.deepEqual(Object.keys(mirrorSessionTexts(false, 'idle', null)).sort(), ['hero-mirror-label', 'mirror-actual', 'mirror-session-note']);
});
