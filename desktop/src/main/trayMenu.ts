import type { MenuItemConstructorOptions } from 'electron';
import type { ConnectionStatus } from '../shared/protocol';

/**
 * The menu-bar extra's menu, as a pure function of what main already knows.
 *
 * `main.ts` owns the `Tray` and is reached by no test, so the decisions live here: which of the
 * three states the link is in, which rows exist, and which are enabled. `main.ts` supplies the
 * facts and the handlers and draws what comes back.
 *
 * ### Three states, and what "Standby" means here
 *
 * - **Connected** — a live session.
 * - **Standby** — paired, no session, and the link is still trying by itself (searching,
 *   connecting, handshaking, reconnecting). Nothing is needed from the person.
 * - **Disconnected** — paired and not trying: stopped by the person, or failed.
 *
 * A Mac with no pairing is none of the three and says *Not paired*.
 *
 * ### What is not here
 *
 * - **Mute Audio.** No audio reaches this Mac from the phone: mirroring carries none
 *   (`docs/protocol.md` → Mirroring) and `mic.*` is specified with no implementation. A mute row
 *   would be a control over nothing.
 * - **Pause Mirroring.** The wire has `mirror.stop` and no pause, and a stopped session needs a
 *   fresh consent tap on the phone to start again (Android 14+). So the row says **Stop**, and it
 *   exists only while a session is running.
 */

export type TrayLinkState = 'connected' | 'standby' | 'disconnected' | 'unpaired';

const TRYING: ReadonlySet<string> = new Set(['searching', 'connecting', 'handshaking', 'reconnecting']);

export function trayLinkState(status: Pick<ConnectionStatus, 'phase' | 'paired'> | null): TrayLinkState {
  if (!status) return 'standby';
  if (status.phase === 'connected') return 'connected';
  if (!status.paired) return 'unpaired';
  return TRYING.has(status.phase) ? 'standby' : 'disconnected';
}

const STATE_LABEL: Record<TrayLinkState, string> = {
  connected: 'Connected',
  standby: 'Standby',
  disconnected: 'Disconnected',
  unpaired: 'Not paired',
};

export interface TrayFacts {
  status: Pick<ConnectionStatus, 'phase' | 'paired' | 'deviceName' | 'address' | 'rttMs' | 'lastError'> | null;
  /** A mirror session is running — the video socket is open. */
  mirroring: boolean;
  /** The Mac's clipboard watcher is on (the `watchClipboard` preference). */
  clipboardSync: boolean;
}

export interface TrayHandlers {
  open: () => void;
  stopMirroring: () => void;
  setClipboardSync: (on: boolean) => void;
  connect: () => void;
  disconnect: () => void;
  reconnect: () => void;
  quit: () => void;
}

/** The one-line summary: the tooltip, and the menu's first row. */
export function trayHeadline(facts: Pick<TrayFacts, 'status'>): string {
  const state = trayLinkState(facts.status);
  const label = STATE_LABEL[state];
  if (state === 'standby') return `${label} — looking for your phone`;
  if (state === 'disconnected' && facts.status?.lastError) return `${label} — ${facts.status.lastError}`;
  return label;
}

/**
 * The line `refreshTray` logs when what it draws changes: the state, the phase and `paired` it was
 * drawn from, and the headline. Defect 245 — an unpaired copy drew *Standby* and nothing in the log
 * could say whether the tray had been handed a status at all. `null` is named as "no status yet"
 * rather than drawn as a phase, because that absence is the question.
 */
export function trayDrawnLine(facts: Pick<TrayFacts, 'status'>): string {
  const state = trayLinkState(facts.status);
  const from = facts.status ? `from phase=${facts.status.phase} paired=${facts.status.paired}` : '— no status yet';
  return `drew ${state} ${from} (headline: ${trayHeadline(facts)})`;
}

export function buildTrayMenu(facts: TrayFacts, handlers: TrayHandlers): MenuItemConstructorOptions[] {
  const { status } = facts;
  const state = trayLinkState(status);
  const connected = state === 'connected';
  const info = (label: string): MenuItemConstructorOptions => ({ label, enabled: false });

  const items: MenuItemConstructorOptions[] = [info(trayHeadline(facts))];

  // The phone, only while there is one on the other end: a name and address kept after the session
  // ended would describe a link that is not there.
  if (connected) {
    items.push(info(status?.deviceName ?? 'Phone'));
    if (status?.address) items.push(info(status.address));
    if (status?.rttMs !== undefined) items.push(info(`${status.rttMs} ms`));
  }

  items.push({ type: 'separator' });

  if (facts.mirroring) {
    items.push({ id: 'stop-mirroring', label: 'Stop Mirroring', click: handlers.stopMirroring });
  }
  items.push({
    id: 'clipboard-sync',
    label: 'Clipboard Sync',
    type: 'checkbox',
    checked: facts.clipboardSync,
    click: () => handlers.setClipboardSync(!facts.clipboardSync),
  });

  // Unpaired: there is nothing to connect to, so no link row and no separator for one.
  if (state !== 'unpaired') items.push({ type: 'separator' });

  if (connected) {
    items.push({ id: 'disconnect', label: 'Disconnect', click: handlers.disconnect });
  } else if (state === 'standby') {
    items.push({ id: 'reconnect', label: 'Try Again Now', click: handlers.reconnect });
    items.push({ id: 'disconnect', label: 'Stop Looking', click: handlers.disconnect });
  } else if (state === 'disconnected') {
    items.push({ id: 'connect', label: 'Connect', click: handlers.connect });
  }

  items.push({ type: 'separator' });
  items.push({ id: 'open', label: state === 'unpaired' ? 'Pair a Phone…' : 'Open Sidekick', click: handlers.open });
  items.push({ id: 'quit', label: 'Quit Sidekick', click: handlers.quit });
  return items;
}
