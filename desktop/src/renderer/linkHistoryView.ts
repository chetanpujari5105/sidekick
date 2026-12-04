/**
 * Roadmap row 1: draws the session link history in Settings → Connection. The history itself is
 * `shared/linkHistory.ts`, held by the main process; this receives its snapshot over IPC and turns
 * it into elements. Every string the block shows is composed here, from numbers and a closed set of
 * kinds — the snapshot carries no prose.
 *
 * Three things it refuses to draw:
 *  - **a reading that does not exist.** A minute with no round trip has no bar at all
 *    (`data-state="none"`), and a minute before the app opened is marked apart from both
 *    (`before-open`) — neither is a 0 ms bar, which would read as a perfect link;
 *  - **a reason for a drop.** A drop is a session that ended without this Mac asking, and that is
 *    the whole line;
 *  - **a calmer history than the real one.** When a memory bound discarded lines or readings inside
 *    the window, a note says how many.
 *
 * Plain script, no `export` — the page loads this with a `<script>` tag (defect 94).
 */

interface LinkHistoryViewSnapshot {
  nowMs: number;
  windowStartMs: number;
  openedAtMs: number;
  events: Array<{ kind: string; atMs: number; downMs?: number }>;
  drops: number;
  reconnects: number;
  buckets: Array<{ startMs: number; count: number; medianMs: number | null; maxMs: number | null; beforeOpen: boolean }>;
  samples: number;
  latestMs: number | null;
  latestAtMs?: number | null;
  latestCurrent?: boolean;
  medianMs: number | null;
  maxMs: number | null;
  eventsCapped: number;
  samplesCapped: number;
}

const LINK_HISTORY_KEPT =
  'Kept only while Sidekick is open on this Mac. Nothing is saved, and it is cleared when you quit.';
const LINK_HISTORY_NO_EVENTS = 'No drops or reconnects in this window.';
const LINK_HISTORY_NO_READINGS =
  'No round-trip readings in this window. One is taken every 5 seconds while the phone is connected.';
const LINK_HISTORY_WINDOW_MINUTES = 30;

function linkHistoryDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds} s`;
  const minutes = Math.floor(seconds / 60);
  const rest = seconds % 60;
  return rest === 0 ? `${minutes} min` : `${minutes} min ${rest} s`;
}

function linkHistoryWhat(event: { kind: string; downMs?: number }): string {
  switch (event.kind) {
    case 'dropped':
      return 'The link dropped';
    case 'reconnected':
      return event.downMs === undefined ? 'Reconnected' : `Reconnected after ${linkHistoryDuration(event.downMs)}`;
    case 'disconnected':
      return 'You disconnected';
    default:
      return 'Connected';
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

function drawLinkHistory(host: HTMLElement, snap: LinkHistoryViewSnapshot | null, nowMs: number): void {
  if (!snap) {
    host.replaceChildren();
    return;
  }
  const line = (className: string, text: string): HTMLElement => {
    const p = document.createElement('p');
    p.className = className;
    p.textContent = text;
    return p;
  };

  const kept = line('link-history-kept', LINK_HISTORY_KEPT);

  const fullWindowStart = nowMs - LINK_HISTORY_WINDOW_MINUTES * 60_000;
  const openMinutes = Math.floor((nowMs - snap.openedAtMs) / 60_000);
  const windowText =
    snap.windowStartMs > fullWindowStart
      ? `Since Sidekick opened ${openMinutes < 1 ? 'less than a minute' : `${openMinutes} min`} ago.`
      : `The last ${LINK_HISTORY_WINDOW_MINUTES} minutes.`;
  const windowLine = line('link-history-window', windowText);

  // "Now" only when main says the newest reading is current: connected, and younger than the
  // heartbeat's dead interval. After a drop the same number is the *last* reading, with its age.
  const head =
    snap.latestCurrent === true
      ? `Round trip now ${snap.latestMs} ms`
      : `Last round trip ${snap.latestMs} ms, ${linkHistoryDuration(nowMs - (snap.latestAtMs ?? nowMs))} ago`;
  const latencyText =
    snap.samples > 0 ? `${head} · typical ${snap.medianMs} ms · highest ${snap.maxMs} ms` : LINK_HISTORY_NO_READINGS;
  const latency = line('link-history-latency', latencyText);

  const trend = document.createElement('div');
  trend.className = 'link-history-trend';
  trend.setAttribute('role', 'img');
  trend.setAttribute('aria-label', `Round trip per minute. ${latencyText}`);
  const top = snap.maxMs ?? 0;
  for (const bucket of snap.buckets) {
    const bar = document.createElement('span');
    bar.className = 'link-history-bar';
    if (bucket.beforeOpen) {
      bar.dataset.state = 'before-open';
    } else if (bucket.medianMs === null || top <= 0) {
      bar.dataset.state = 'none';
    } else {
      bar.dataset.state = 'reading';
      bar.style.height = `${Math.max(4, Math.round((bucket.medianMs / top) * 100))}%`;
      bar.title = `${plural(bucket.count, 'reading', 'readings')}: typical ${bucket.medianMs} ms, highest ${bucket.maxMs} ms`;
    }
    trend.appendChild(bar);
  }

  const counts = line(
    'link-history-counts',
    `${plural(snap.drops, 'drop', 'drops')} · ${plural(snap.reconnects, 'reconnect', 'reconnects')}`,
  );

  const parts: HTMLElement[] = [kept, windowLine, latency, trend, counts];

  if (snap.events.length === 0) {
    parts.push(line('link-history-empty', LINK_HISTORY_NO_EVENTS));
  } else {
    const list = document.createElement('ol');
    list.className = 'link-history-events';
    for (const event of snap.events) {
      const item = document.createElement('li');
      item.className = 'link-history-event';
      item.dataset.kind = event.kind;
      const when = document.createElement('time');
      when.className = 'link-history-when mono';
      when.setAttribute('datetime', new Date(event.atMs).toISOString());
      when.textContent = new Date(event.atMs).toLocaleTimeString([], {
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
      const what = document.createElement('span');
      what.className = 'link-history-what';
      what.textContent = linkHistoryWhat(event);
      item.append(when, what);
      list.appendChild(item);
    }
    parts.push(list);
  }

  const capped: string[] = [];
  if (snap.eventsCapped > 0) capped.push(`${plural(snap.eventsCapped, 'older line', 'older lines')} in this window were not kept.`);
  if (snap.samplesCapped > 0) {
    capped.push(`${plural(snap.samplesCapped, 'older reading', 'older readings')} in this window were not kept.`);
  }
  if (capped.length > 0) parts.push(line('link-history-capped', capped.join(' ')));

  host.replaceChildren(...parts);
}

if (typeof globalThis !== 'undefined') {
  const g = globalThis as unknown as Record<string, unknown>;
  g.drawLinkHistory = drawLinkHistory;
  g.LINK_HISTORY_KEPT = LINK_HISTORY_KEPT;
  g.LINK_HISTORY_NO_EVENTS = LINK_HISTORY_NO_EVENTS;
}
