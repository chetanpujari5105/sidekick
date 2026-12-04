import { test } from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { reconnectGuide, GUIDE_STEP_TITLES } = require('./reconnectGuide') as typeof import('./reconnectGuide');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { classifyLinkError, ORDINARY_REFUSAL } = require('./linkHealth') as typeof import('./linkHealth');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { reachSentence, LOCAL_NETWORK_SUSPECTED } = require('./reachDiagnosis') as typeof import('./reachDiagnosis');
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { pairingLabel } = require('./linkTone') as { pairingLabel: (h: { kind: string }) => string };
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Roadmap row 2 — the guided reconnect. One rule: given the status the Mac already has, which of
 * the four checks (same network → Local Network allowed → Sidekick running on the phone → paired)
 * passed, which one is the problem, and which can only be checked by the person.
 *
 * The inputs are built **from the production classifiers** (`classifyLinkError`, `reachSentence`),
 * not typed by hand, so a test cannot hand the guide a sentence the Mac never produces.
 */

type Reach = { kind: string; localNetworkSuspected: boolean; hosts?: string[]; tried?: number };

/** A paired Mac whose last round ended unreachable with [reach], as `link.ts` would report it. */
function unreachable(reach: Reach, pairing: 'paired' | 'unpaired' = 'paired') {
  const full = { hosts: ['10.0.0.5'], tried: 1, ...reach } as Parameters<typeof reachSentence>[0];
  const failure = classifyLinkError('No phone answered on any known address', { reach: full })!;
  return {
    phase: 'reconnecting',
    pairing,
    lastError: failure.message,
    lastFailureKind: failure.kind,
    lastReach: { kind: full.kind, localNetworkSuspected: full.localNetworkSuspected },
  };
}

const states = (g: ReturnType<typeof reconnectGuide>) => g.steps.map((s) => `${s.id}:${s.state}`);
const problem = (g: ReturnType<typeof reconnectGuide>) => g.steps.filter((s) => s.state === 'problem');

test('row 2: four steps, in the order a person checks them', () => {
  const g = reconnectGuide({ phase: 'connected', pairing: 'paired' });
  assert.deepEqual(g.steps.map((s) => s.id), ['network', 'local-network', 'phone-app', 'pairing']);
  assert.deepEqual(g.steps.map((s) => s.title), GUIDE_STEP_TITLES);
});

test('row 2: connected — every step passed, nothing to fix', () => {
  const g = reconnectGuide({ phase: 'connected', pairing: 'paired' });
  assert.deepEqual(states(g), ['network:ok', 'local-network:ok', 'phone-app:ok', 'pairing:ok']);
  assert.match(g.headline, /Connected/);
});

test('row 2: a device answered but Sidekick is not listening — the phone-app step, in the Mac’s own words', () => {
  const input = unreachable({ kind: 'refused', localNetworkSuspected: false });
  const g = reconnectGuide(input);
  // A refusal is a reply from the local network, so local sends work; it may be another device, so
  // the network is not claimed.
  assert.deepEqual(states(g), ['network:check', 'local-network:ok', 'phone-app:problem', 'pairing:after']);
  assert.equal(problem(g)[0]!.text, input.lastError);
  assert.match(input.lastError, /Sidekick is not listening there/, 'control: the sentence is the refused one');
});

test('row 2: TCP reached the phone and the handshake stalled — network and Local Network passed', () => {
  const input = unreachable({ kind: 'handshake-stalled', localNetworkSuspected: false });
  const g = reconnectGuide(input);
  assert.deepEqual(states(g), ['network:ok', 'local-network:ok', 'phone-app:problem', 'pairing:after']);
  assert.equal(problem(g)[0]!.text, input.lastError);
});

test('row 2: macOS looks like it is blocking the local network — that step, even when the round also timed out', () => {
  const input = unreachable({ kind: 'silent', localNetworkSuspected: true });
  assert.equal(input.lastError, LOCAL_NETWORK_SUSPECTED, 'control: the suspicion outranks the timeout in the sentence too');
  const g = reconnectGuide(input);
  assert.deepEqual(states(g), ['network:check', 'local-network:problem', 'phone-app:after', 'pairing:after']);
  assert.equal(problem(g)[0]!.text, input.lastError);
});

test('row 2: the send failed at once (EHOSTUNREACH) — the Local Network step', () => {
  const input = unreachable({ kind: 'host-unreachable', localNetworkSuspected: false });
  const g = reconnectGuide(input);
  assert.deepEqual(states(g), ['network:check', 'local-network:problem', 'phone-app:after', 'pairing:after']);
});

for (const kind of ['silent', 'no-route', 'nothing-to-try', 'bad-address']) {
  test(`row 2: ${kind} — the network step is the problem and nothing after it is judged`, () => {
    const input = unreachable({ kind, localNetworkSuspected: false });
    const g = reconnectGuide(input);
    assert.deepEqual(states(g), ['network:problem', 'local-network:after', 'phone-app:after', 'pairing:after']);
    assert.equal(problem(g)[0]!.text, input.lastError);
  });
}

test('row 2: the phone refused this Mac’s certificate — it was reached and answered; the pairing is the problem', () => {
  const failure = classifyLinkError('SSL alert number 46')!;
  const g = reconnectGuide({ phase: 'reconnecting', pairing: 'repudiated', lastError: failure.message, lastFailureKind: failure.kind });
  assert.deepEqual(states(g), ['network:ok', 'local-network:ok', 'phone-app:ok', 'pairing:problem']);
  assert.equal(problem(g)[0]!.text, ORDINARY_REFUSAL);
});

test('row 2: not paired and nothing tried — only the pairing is known; the rest are for the person to check', () => {
  const g = reconnectGuide({ phase: 'idle', pairing: 'unpaired' });
  assert.deepEqual(states(g), ['network:check', 'local-network:check', 'phone-app:check', 'pairing:problem']);
  // Two sentences the pairing screen already shows, not a new one.
  assert.equal(problem(g)[0]!.text, 'No phone paired. Scan this code once. After that the Mac reconnects on its own.');
});

test('row 2: not paired, a code scanned, and the phone unreachable — the reach decides steps 1–3, pairing still the problem', () => {
  const g = reconnectGuide(unreachable({ kind: 'silent', localNetworkSuspected: false }, 'unpaired'));
  assert.deepEqual(states(g), ['network:problem', 'local-network:after', 'phone-app:after', 'pairing:problem']);
});

test('row 2: stopped from the menu — no step is claimed either way', () => {
  const g = reconnectGuide({ phase: 'idle', pairing: 'paired' });
  assert.deepEqual(states(g), ['network:check', 'local-network:check', 'phone-app:check', 'pairing:check']);
  assert.match(g.headline, /not trying to connect/);
});

test('row 2: a try in flight with nothing recorded yet — no step is claimed', () => {
  for (const phase of ['searching', 'connecting', 'handshaking']) {
    const g = reconnectGuide({ phase, pairing: 'paired' });
    assert.ok(g.steps.every((s) => s.state === 'check'), phase);
    assert.match(g.headline, /Trying now/);
  }
});

test('row 2: a dropped link, or a failure the Mac cannot place — the Mac’s sentence leads, no step is blamed', () => {
  for (const raw of ['read ECONNRESET', 'protocol error: PROTOCOL_MISMATCH', 'something odd']) {
    const failure = classifyLinkError(raw)!;
    const g = reconnectGuide({ phase: 'reconnecting', pairing: 'paired', lastError: failure.message, lastFailureKind: failure.kind });
    assert.equal(g.headline, failure.message, raw);
    assert.equal(problem(g).length, 0, raw);
    assert.equal(g.steps.filter((s) => s.state === 'ok').length, 0, raw);
  }
});

test('row 2: an unreachable round with no recorded reach (an older status) blames no step', () => {
  const input = { ...unreachable({ kind: 'refused', localNetworkSuspected: false }), lastReach: undefined };
  const g = reconnectGuide(input);
  assert.equal(problem(g).length, 0);
  assert.equal(g.headline, input.lastError);
});

test('row 2: the guide never writes a reason of its own — every problem says exactly what the status says', () => {
  const inputs = [
    unreachable({ kind: 'refused', localNetworkSuspected: false }),
    unreachable({ kind: 'handshake-stalled', localNetworkSuspected: false }),
    unreachable({ kind: 'host-unreachable', localNetworkSuspected: false }),
    unreachable({ kind: 'silent', localNetworkSuspected: true }),
    unreachable({ kind: 'no-route', localNetworkSuspected: false }),
  ];
  let checked = 0;
  for (const input of inputs) {
    for (const step of problem(reconnectGuide(input))) {
      assert.equal(step.text, input.lastError, `${input.lastReach.kind} → ${step.id}`);
      checked += 1;
    }
  }
  assert.equal(checked, inputs.length, 'control: each input produced exactly one problem step');
});

test('row 2: a step is passed only on evidence — never while nothing has answered', () => {
  const noEvidence = [
    { phase: 'idle', pairing: 'paired' as const },
    { phase: 'searching', pairing: 'paired' as const },
    unreachable({ kind: 'silent', localNetworkSuspected: false }),
    unreachable({ kind: 'no-route', localNetworkSuspected: false }),
    unreachable({ kind: 'silent', localNetworkSuspected: true }),
  ];
  for (const input of noEvidence) {
    assert.deepEqual(reconnectGuide(input).steps.filter((s) => s.state === 'ok').map((s) => s.id), [], JSON.stringify(input));
  }
});

test('row 2: the unpaired sentence is the pairing screen’s two, from their homes — not a third wording', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { GUIDE_UNPAIRED } = require('./reconnectGuide') as { GUIDE_UNPAIRED: string };
  const label = pairingLabel({ kind: 'unpaired' });
  const nav = readFileSync(join(__dirname, '..', 'renderer', 'navModel.ts'), 'utf8');
  const subtitle = 'Scan this code once. After that the Mac reconnects on its own.';
  assert.ok(nav.includes(`subtitle: '${subtitle}'`), 'control: the pairing screen’s subtitle is still this sentence');
  assert.equal(GUIDE_UNPAIRED, `${label}. ${subtitle}`);
});

test('row 2: unpaired, with the certificate refusal an unpaired Mac always gets — still the pairing screen’s sentence', () => {
  const failure = classifyLinkError('SSL alert number 46')!;
  const g = reconnectGuide({ phase: 'reconnecting', pairing: 'unpaired', lastError: failure.message, lastFailureKind: failure.kind });
  assert.equal(g.steps[3]!.text, 'No phone paired. Scan this code once. After that the Mac reconnects on its own.');
  assert.doesNotMatch(g.steps[3]!.text, /no longer recognises/);
});

test('row 2 (found on hardware): an unpaired Mac that a phone refused knows a phone answered — not that it was yours', () => {
  // Read 2026-11-15 on a throwaway profile: the gateway's Sidekick refused the unknown Mac with alert 46,
  // and the guide said "This Mac reached the phone" / "Sidekick on the phone answered". Unpaired, this
  // Mac has nothing to identify the phone by, so "the phone" was a claim it cannot make.
  const failure = classifyLinkError('SSL alert number 46')!;
  const g = reconnectGuide({ phase: 'reconnecting', pairing: 'unpaired', lastError: failure.message, lastFailureKind: failure.kind });
  assert.deepEqual(states(g), ['network:ok', 'local-network:ok', 'phone-app:ok', 'pairing:problem'], 'control: the reply is still evidence');
  for (const step of g.steps.filter((s) => s.state === 'ok')) {
    assert.doesNotMatch(step.text, /\bthe phone\b/, `${step.id}: "${step.text}"`);
  }
  assert.match(g.steps[2]!.text, /cannot tell which phone/);
  // Paired, the same refusal comes from the phone this Mac pinned, and the guide may say so.
  const paired = reconnectGuide({ phase: 'reconnecting', pairing: 'repudiated', lastError: failure.message, lastFailureKind: failure.kind });
  assert.equal(paired.steps[2]!.text, 'Sidekick on the phone answered.');
});
