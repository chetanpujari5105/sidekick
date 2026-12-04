import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const { pairSteps } = createRequire(import.meta.url)('./pairSteps.ts') as typeof import('./pairSteps');

const states = (over: Parameters<typeof pairSteps>[0]) => pairSteps(over).map((s) => s.state);

test('a fresh code waits on the scan and claims nothing after it', () => {
  assert.deepEqual(states({ sighted: false, paired: false }), ['active', 'waiting', 'waiting', 'waiting']);
});

test('a sighting advances one step, and only one', () => {
  assert.deepEqual(states({ sighted: true, paired: false }), ['done', 'active', 'waiting', 'waiting']);
});

/**
 * Defect 232 (2026-11-11). On a hotspot shared with another device running Sidekick, the Mac dialled
 * that device while its code was up, the device answered *"This phone is not waiting to pair"*, and
 * the column ticked **Found your phone — A phone scanned this code** before anyone had scanned
 * anything. A connection attempt is the Mac dialling an address; it says nothing about who answers.
 * Only facts a stranger cannot produce advance step 2: a sighting (only a phone that scanned this code
 * knows this Mac's fingerprint), a completed connection, or a stored pairing.
 */
test('232 - a connection attempt alone ticks nothing — the device that answered may not be waiting to pair', () => {
  for (const phase of ['connecting', 'handshaking']) {
    assert.deepEqual(
      states({ sighted: false, phase, paired: false }),
      ['active', 'waiting', 'waiting', 'waiting'],
      `a "${phase}" phase claimed a scan`,
    );
  }
});

test('232 - a completed connection still advances the steps a missing sighting stalled', () => {
  // The case the old rule was written for — a router that drops mDNS — is still covered, by the fact
  // that only the paired phone can produce: the link coming up.
  assert.deepEqual(states({ sighted: false, phase: 'connected', paired: false }), ['done', 'done', 'done', 'active']);
});

test('232 - with a sighting, a handshake is the phone being confirmed', () => {
  assert.deepEqual(states({ sighted: true, phase: 'handshaking', paired: false }), ['done', 'done', 'active', 'waiting']);
});

test('paired is the end state, and every step behind it is done', () => {
  assert.deepEqual(states({ sighted: true, phase: 'connected', paired: true }), ['done', 'done', 'done', 'done']);
});

test('no step is ever drawn as failed — a phone that has not paired has not failed', () => {
  for (const input of [
    { sighted: false, paired: false },
    { sighted: true, paired: false },
    { sighted: false, phase: 'connecting', paired: false },
    { sighted: true, phase: 'connected', paired: true },
  ]) {
    for (const step of pairSteps(input)) {
      assert.ok(
        ['done', 'active', 'waiting'].includes(step.state),
        `${step.id} drew "${step.state}", which is not one of the three`,
      );
    }
  }
});

/*
 * Changed deliberately 2026-10-10 (UX batch, section 3), with the string it asserts on. This test used
 * to require the Mac's key under the verify step once the handshake began. QR pairing has no step
 * where a person compares two keys — the phone shows none on this path — so the hex was mechanism on
 * screen. The keys are exchanged and pinned exactly as before; only the printing stopped.
 */
test('the verify step says what it is doing in plain words and never prints a key, in any phase', () => {
  for (const input of [
    { sighted: true, paired: false, fingerprint: 'ABCD1234' },
    { sighted: true, phase: 'connecting', paired: false, fingerprint: 'ABCD1234' },
    { sighted: true, phase: 'connected', paired: true, fingerprint: 'ABCD1234' },
  ]) {
    const verify = pairSteps(input)[2]!;
    assert.equal(verify.id, 'verify', 'control: this is the verify step');
    assert.equal(verify.note, null, `a key was printed (${JSON.stringify(input)})`);
    assert.doesNotMatch(verify.label, /certificate|fingerprint|key|TLS/i);
  }
});

test('the found step names what it knows, and says something when it knows nothing', () => {
  assert.equal(
    pairSteps({ sighted: true, sightedName: 'Galaxy S25', address: '10.0.0.4', paired: false })[1]!.note,
    'Galaxy S25 · 10.0.0.4',
  );
  assert.match(
    pairSteps({ sighted: true, paired: false })[1]!.note ?? '',
    /scanned this code/,
    'a sighting with no name printed nothing at all',
  );
});

/**
 * `34:12152`. With no network the card replaces the code with an explanation, and this column sits
 * two inches from it — *Waiting for a scan* there would be the two-writers failure across two
 * surfaces: each sentence current, the pair contradicting.
 */
test('with nothing to scan, the first step says what it is actually waiting for', () => {
  const blocked = pairSteps({ sighted: false, paired: false, scannable: false });
  assert.equal(blocked[0]!.label, 'Waiting for a network');
  assert.doesNotMatch(blocked[0]!.label, /scan/i);
  assert.match(blocked[0]!.note ?? '', /address/);
  // Still the step that is happening. Nothing has failed, and there is no failed state to reach.
  assert.equal(blocked[0]!.state, 'active');
  assert.deepEqual(
    blocked.map((s) => s.state),
    ['active', 'waiting', 'waiting', 'waiting'],
  );
});

test('control: the same input with a network reads the way it always did', () => {
  const normal = pairSteps({ sighted: false, paired: false, scannable: true });
  assert.equal(normal[0]!.label, 'Waiting for a scan');
  assert.deepEqual(normal, pairSteps({ sighted: false, paired: false }), 'the default changed');
});

/**
 * The module's standing rule, which this fact must not break: a later fact advances the earlier
 * steps and an earlier absence never retracts a later one. A Mac that regained its network between
 * the reachability read and the draw is `found`, and a stale `scannable: false` may not undo that.
 */
test('a later fact still wins over a stale reachability reading', () => {
  const sighted = pairSteps({ sighted: true, paired: false, scannable: false });
  assert.equal(sighted[0]!.state, 'done');
  assert.equal(sighted[0]!.label, 'Waiting for a scan', 'a done step was relabelled by a stale fact');
  assert.equal(pairSteps({ sighted: false, paired: true, scannable: false })[3]!.state, 'done');
});
