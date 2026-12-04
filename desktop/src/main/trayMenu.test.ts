import test from 'node:test';
import assert from 'node:assert/strict';

import { buildTrayMenu, trayDrawnLine, trayHeadline, trayLinkState, type TrayFacts, type TrayHandlers } from './trayMenu';

const calls: string[] = [];
const handlers: TrayHandlers = {
  open: () => calls.push('open'),
  stopMirroring: () => calls.push('stopMirroring'),
  setClipboardSync: (on) => calls.push(`clip:${on}`),
  connect: () => calls.push('connect'),
  disconnect: () => calls.push('disconnect'),
  reconnect: () => calls.push('reconnect'),
  quit: () => calls.push('quit'),
};

const CONNECTED: TrayFacts = {
  status: { phase: 'connected', paired: true, deviceName: 'Galaxy S25', address: '192.168.1.20', rttMs: 12 },
  mirroring: false,
  clipboardSync: true,
};
const facts = (over: Partial<TrayFacts> = {}): TrayFacts => ({ ...CONNECTED, ...over });
const status = (phase: string, paired = true, lastError?: string) =>
  ({ phase, paired, lastError }) as TrayFacts['status'];

const ids = (f: TrayFacts) => buildTrayMenu(f, handlers).flatMap((item) => (item.id ? [item.id] : []));
const labels = (f: TrayFacts) => buildTrayMenu(f, handlers).flatMap((item) => (item.label ? [item.label] : []));
const item = (f: TrayFacts, id: string) => buildTrayMenu(f, handlers).find((entry) => entry.id === id);
const click = (f: TrayFacts, id: string) => (item(f, id)!.click as () => void)();

test('every phase lands in exactly one of the three states, or unpaired', () => {
  assert.equal(trayLinkState(status('connected')), 'connected');
  for (const phase of ['searching', 'connecting', 'handshaking', 'reconnecting']) {
    assert.equal(trayLinkState(status(phase)), 'standby', phase);
  }
  for (const phase of ['idle', 'failed']) assert.equal(trayLinkState(status(phase)), 'disconnected', phase);
  assert.equal(trayLinkState(status('idle', false)), 'unpaired');
  // A Mac with no pairing that is showing a code is still not paired, whatever the phase says.
  assert.equal(trayLinkState(status('searching', false)), 'unpaired');
});

test('connected: the phone is named with its address and latency', () => {
  const drawn = labels(facts());
  assert.equal(drawn[0], 'Connected');
  assert.ok(drawn.includes('Galaxy S25'));
  assert.ok(drawn.includes('192.168.1.20'));
  assert.ok(drawn.includes('12 ms'));
});

test('not connected: no phone name, address or latency is left on the menu', () => {
  const stale = { ...CONNECTED.status!, phase: 'reconnecting' as const };
  const drawn = labels(facts({ status: stale }));
  assert.ok(!drawn.includes('Galaxy S25'));
  assert.ok(!drawn.includes('192.168.1.20'));
  assert.ok(!drawn.includes('12 ms'));
});

test('a latency that has not been measured yet is not drawn as a number', () => {
  const unmeasured = { ...CONNECTED.status!, rttMs: undefined };
  assert.ok(!labels(facts({ status: unmeasured })).some((label) => / ms$/.test(label)));
});

test('Stop Mirroring exists only while a session is running', () => {
  assert.ok(!ids(facts()).includes('stop-mirroring'));
  assert.ok(ids(facts({ mirroring: true })).includes('stop-mirroring'));
  click(facts({ mirroring: true }), 'stop-mirroring');
  assert.equal(calls.pop(), 'stopMirroring');
});

test('Clipboard Sync is a checkbox that asks for the opposite of what it shows', () => {
  assert.equal(item(facts(), 'clipboard-sync')!.checked, true);
  click(facts(), 'clipboard-sync');
  assert.equal(calls.pop(), 'clip:false');
  assert.equal(item(facts({ clipboardSync: false }), 'clipboard-sync')!.checked, false);
  click(facts({ clipboardSync: false }), 'clipboard-sync');
  assert.equal(calls.pop(), 'clip:true');
});

test('the link action matches the state', () => {
  assert.deepEqual(ids(facts()).filter((id) => /connect/.test(id)), ['disconnect']);
  assert.deepEqual(
    ids(facts({ status: status('reconnecting') })).filter((id) => /connect/.test(id)),
    ['reconnect', 'disconnect'],
  );
  assert.deepEqual(ids(facts({ status: status('idle') })).filter((id) => /connect/.test(id)), ['connect']);
  assert.deepEqual(ids(facts({ status: status('idle', false) })).filter((id) => /connect/.test(id)), []);
});

test('each link action calls its own handler', () => {
  click(facts(), 'disconnect');
  assert.equal(calls.pop(), 'disconnect');
  click(facts({ status: status('searching') }), 'reconnect');
  assert.equal(calls.pop(), 'reconnect');
  click(facts({ status: status('failed') }), 'connect');
  assert.equal(calls.pop(), 'connect');
});

test('the headline carries the reason only when disconnected', () => {
  assert.equal(trayHeadline({ status: status('failed', true, 'The phone refused this Mac.') }),
    'Disconnected — The phone refused this Mac.');
  assert.equal(trayHeadline({ status: status('idle') }), 'Disconnected');
  assert.equal(trayHeadline({ status: status('idle', false) }), 'Not paired');
  assert.match(trayHeadline({ status: status('reconnecting', true, 'dropped') }), /^Standby/);
  // Before the first status arrives the link is starting, which is standby and never "Disconnected".
  assert.match(trayHeadline({ status: null }), /^Standby/);
});

test('an unpaired Mac is offered pairing, and Open and Quit are always there', () => {
  assert.ok(labels(facts({ status: status('idle', false) })).includes('Pair a Phone…'));
  for (const f of [facts(), facts({ status: status('idle') }), facts({ status: null })]) {
    assert.ok(ids(f).includes('open'));
    assert.ok(ids(f).includes('quit'));
  }
});

test('no two separators are ever adjacent, and none opens or closes the menu', () => {
  const states = [facts(), facts({ mirroring: true }), facts({ status: status('reconnecting') }),
    facts({ status: status('idle') }), facts({ status: status('idle', false) }), facts({ status: null })];
  for (const f of states) {
    const kinds = buildTrayMenu(f, handlers).map((entry) => entry.type === 'separator');
    assert.equal(kinds[0], false);
    assert.equal(kinds[kinds.length - 1], false);
    kinds.forEach((isSeparator, i) => assert.ok(!(isSeparator && kinds[i + 1]), `adjacent separators at ${i}`));
  }
});

// Defect 245's diagnostic: the line `refreshTray` logs, naming the state it drew and the facts it drew
// it from. An unpaired copy drew *Standby* and nothing said whether it had a status at all.
test('245: the drawn-state line names the state, the phase and paired — and says when there is no status', () => {
  assert.equal(
    trayDrawnLine({ status: null }),
    'drew standby — no status yet (headline: Standby — looking for your phone)',
  );
  const unpaired = { phase: 'idle', paired: false } as unknown as TrayFacts['status'];
  assert.equal(
    trayDrawnLine({ status: unpaired }),
    'drew unpaired from phase=idle paired=false (headline: Not paired)',
  );
  const connected = { phase: 'connected', paired: true, deviceName: 'Galaxy', address: '10.0.0.2', rttMs: 9 } as unknown as TrayFacts['status'];
  assert.match(trayDrawnLine({ status: connected }), /^drew connected from phase=connected paired=true /);
});
