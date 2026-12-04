import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';
import { randomBytes } from 'node:crypto';
import { log } from './logger';

/**
 * Bring up macOS's Local Network alert while the pairing code is on screen (2.1.2), by Apple's own method
 * (TN3179, "Trigger the local network alert"): connect a UDP socket to random link-local IPv6 hosts on each
 * broadcast-capable interface, port 9. A UDP connect sends nothing; it is enough for the system to ask.
 *
 * Best effort, as Apple says of the same code: there is no API to raise the alert or to read the answer.
 * The link's own dialling is a local network operation too; this makes the question come while the person
 * is looking at the pairing screen, before a round has failed.
 */

interface InterfaceAddress {
  address: string;
  family: string | number;
  internal: boolean;
}

/** `fe80::r:r:r:r%iface`, twice per `en*` interface that has a link-local IPv6 address (TN3179's selection). */
export function localNetworkProbeTargets(
  interfaces: Record<string, InterfaceAddress[] | undefined>,
  random: () => Buffer = () => randomBytes(8),
): string[] {
  const targets: string[] = [];
  for (const [name, addresses] of Object.entries(interfaces)) {
    // `en*` is Wi-Fi, Ethernet and USB on a Mac: the broadcast-capable interfaces a phone can be on.
    if (!/^en\d+$/.test(name)) continue;
    const linkLocal = (addresses ?? []).some(
      (a) => !a.internal && (a.family === 'IPv6' || a.family === 6) && a.address.toLowerCase().startsWith('fe80:'),
    );
    if (!linkLocal) continue;
    for (let i = 0; i < 2; i++) {
      const hex = random().toString('hex');
      targets.push(`fe80::${hex.match(/.{4}/g)!.join(':')}%${name}`);
    }
  }
  return targets;
}

/** Connects (never sends on) a UDP socket to [host]:9. True when the connect succeeded. */
export function connectUdp(host: string): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createSocket('udp6');
    const done = (ok: boolean) => {
      try { socket.close(); } catch { /* already closed */ }
      resolve(ok);
    };
    socket.on('error', () => done(false));
    try {
      socket.connect(9, host, () => done(true));
    } catch {
      done(false);
    }
  });
}

export async function triggerLocalNetworkPrompt(): Promise<void> {
  const targets = localNetworkProbeTargets(networkInterfaces());
  const results = await Promise.all(targets.map(connectUdp));
  const connected = results.filter(Boolean).length;
  // Successes beside failures. A refused connect here is the expected answer while the alert is up or denied.
  log.info('pairing', `Local Network alert trigger (TN3179): ${connected} of ${targets.length} UDP connects succeeded`);
}
