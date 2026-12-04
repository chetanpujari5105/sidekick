import { test } from 'node:test';
import assert from 'node:assert/strict';
// eslint-disable-next-line @typescript-eslint/no-require-imports
const notice = require('./pairReachNotice') as typeof import('./pairReachNotice');

type Status = Parameters<typeof notice.pairReachNotice>[0];
const unpaired = (kind: string | undefined, extra: Partial<NonNullable<Status>> = {}): Status => ({
  paired: false,
  phase: 'reconnecting',
  lastReach: kind === undefined ? undefined : { kind, localNetworkSuspected: false },
  ...extra,
});

test('every round that reached no phone draws the notice — timeouts included, not only fast failures', () => {
  for (const kind of ['silent', 'host-unreachable', 'no-route', 'nothing-to-try', 'bad-address', 'other']) {
    assert.equal(notice.pairReachNotice(unpaired(kind)), notice.NOT_REACHED, kind);
  }
});

test('a round in which something at the address answered keeps its own sentence instead', () => {
  // A refusal is a reply from the network, so macOS was not blocking the send: the Local Network
  // headline would be the wrong first suspect.
  for (const kind of ['refused', 'handshake-stalled', 'answered']) {
    assert.equal(notice.pairReachNotice(unpaired(kind)), null, kind);
  }
});

test('nothing is drawn before a round has failed, while connected, or for a paired Mac', () => {
  assert.equal(notice.pairReachNotice(null), null);
  assert.equal(notice.pairReachNotice(unpaired(undefined)), null);
  assert.equal(notice.pairReachNotice(unpaired('silent', { phase: 'connected' })), null);
  assert.equal(notice.pairReachNotice(unpaired('silent', { paired: true })), null);
  assert.equal(notice.pairReachNotice(unpaired('silent')), notice.NOT_REACHED, 'control: the same status unpaired draws it');
});

test('the notice says what to do, names the measured pane, and lists the other common causes', () => {
  const n = notice.NOT_REACHED;
  assert.equal(n.title, 'Sidekick can’t reach your phone. macOS may be blocking local network access.');
  // Measured on macOS 26.6.1 (2026-12-04): no Settings URL opens Local Network itself; they open
  // Privacy & Security. So the step names where to go from there.
  assert.match(n.step, /Privacy & Security/);
  assert.match(n.step, /Local Network/);
  assert.match(n.step, /Sidekick/);
  assert.equal(n.button, 'Open Privacy & Security');
  assert.deepEqual(n.causes.map((c) => c.split(':')[0]), ['Same Wi-Fi', 'VPN off', 'Firewall']);
});

test('the page loads the rule before renderer.js and carries the standing buttons', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const html = (require('node:fs') as typeof import('node:fs')).readFileSync(require('node:path').join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const rule = html.indexOf('src="../shared/pairReachNotice.js"');
  const renderer = html.indexOf('src="renderer.js"');
  assert.ok(rule > 0 && renderer > rule, 'pairReachNotice.js is a script the page loads before renderer.js');
  assert.match(html, /id="pair-copy-diagnostics"/);
  assert.match(html, /id="pair-local-network"[^>]*>Open Privacy &amp; Security</);
  assert.match(html, /id="pair-reach"/, 'control: the notice box exists');
});
