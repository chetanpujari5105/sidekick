import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { connectUdp, localNetworkProbeTargets } from './localNetworkPrompt';

const fixed = (byte: number) => () => Buffer.alloc(8, byte);

test('TN3179: two random link-local IPv6 hosts per Wi-Fi/Ethernet interface, scoped to it, port 9', () => {
  const targets = localNetworkProbeTargets(
    {
      en0: [
        { address: '192.168.1.5', family: 'IPv4', internal: false },
        { address: 'fe80::1c2:3ff:fe44:5566', family: 'IPv6', internal: false },
      ],
      en7: [{ address: 'fe80::aa', family: 6, internal: false }],
      lo0: [{ address: 'fe80::1', family: 'IPv6', internal: true }],
      utun3: [{ address: 'fe80::bb', family: 'IPv6', internal: false }],
      en1: [{ address: '2001:db8::5', family: 'IPv6', internal: false }],
    },
    fixed(0xab),
  );
  assert.deepEqual(targets, [
    'fe80::abab:abab:abab:abab%en0',
    'fe80::abab:abab:abab:abab%en0',
    'fe80::abab:abab:abab:abab%en7',
    'fe80::abab:abab:abab:abab%en7',
  ]);
});

test('no link-local interface, no targets — and nothing throws', () => {
  assert.deepEqual(localNetworkProbeTargets({ en0: [{ address: '10.0.0.2', family: 'IPv4', internal: false }] }, fixed(1)), []);
});

test('connectUdp really connects a UDP socket (loopback) and settles, without throwing, on a scoped link-local target', async () => {
  assert.equal(await connectUdp('::1'), true, 'control: a connect that can succeed does');
  // A UDP connect sends nothing, so most targets "succeed"; what matters is that it settles and never throws.
  assert.equal(typeof (await connectUdp('fe80::abab:abab:abab:abab%en0')), 'boolean');
});

test('the pairing screen fires the trigger when it arms a code', () => {
  const main = readFileSync(join(__dirname, 'main.ts'), 'utf8');
  const handler = main.slice(main.indexOf("ipc.handle('pairing-qr'"), main.indexOf("ipc.handle('connect'"));
  assert.ok(handler.length > 0, 'control: the handler was found');
  const armed = handler.indexOf('if (!armed)');
  const trigger = handler.indexOf('triggerLocalNetworkPrompt(');
  assert.ok(trigger > armed && armed > 0, 'triggered only once a code is armed, i.e. for an unpaired Mac');
});
