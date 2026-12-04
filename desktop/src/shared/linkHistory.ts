/**
 * Roadmap row 1, as ruled in B7: **a session-only history of the link** — latency, drops and
 * reconnects over the last 30 minutes. Held by the main process in memory, so it lives exactly as
 * long as the app does and is gone on quit. Nothing here touches a file, a log or the wire.
 *
 * ### What it holds, and why that is all
 *
 * **Counts and timings only.** An event is a kind from a closed set and an instant; a reading is a
 * number of milliseconds and an instant. No address, no device name, no error sentence: the ruling
 * says counts and timings, and a history that kept `lastError` would be a second, slower copy of
 * the Activity pane with prose in it. `linkHistory.test.ts` walks a snapshot and fails on any
 * string that is not an event kind.
 *
 * ### What each line claims, and only what the Mac can read
 *
 *  - **connected** — the link reached `connected` and the session before it (if any) was ended by
 *    this Mac, or there was none.
 *  - **dropped** — a session ended **without this Mac asking**. That is the whole claim: it does not
 *    say why, because the why is prose and this holds none.
 *  - **reconnected** — `connected` again after a drop, with how long it was down.
 *  - **disconnected** — the person pressed Disconnect (`StopCause` `'user'`).
 *
 * A quit (`'quit'`) writes nothing: the history goes with the process a moment later.
 *
 * ### Where the transition is decided
 *
 * Here, not in main. Main forwards every status and this object notices the edge itself, so a test
 * drives the same call main makes — the lesson of defect 67, where a correct decision sat behind a
 * wrong write that no test could reach.
 *
 * Imported by main only (an ordinary module); the renderer draws a snapshot it receives over IPC.
 */

export const LINK_HISTORY_WINDOW_MS = 30 * 60_000;
export const LINK_HISTORY_BUCKET_MS = 60_000;
/**
 * Memory bounds. A reading arrives every 5 s while connected (`PING_INTERVAL_MS`), so 30 minutes is
 * 360 readings; twice that is headroom. Events are bounded by the retry cadence and never come close
 * in practice — the bound exists so a flapping link cannot grow this without limit, and when it bites
 * the snapshot says how many it dropped rather than silently looking calmer.
 */
export const LINK_HISTORY_MAX_SAMPLES = 720;
export const LINK_HISTORY_MAX_EVENTS = 500;
/**
 * How old the newest reading may be and still be called *now*: the heartbeat's own dead interval
 * (`PING_INTERVAL_MS` × `MISSED_PONGS_BEFORE_DEAD`, 5 s × 3). Older than that, or with the link not
 * connected, it is the *last* reading and is drawn with its age.
 */
export const LINK_HISTORY_FRESH_MS = 15_000;

export type LinkHistoryEventKind = 'connected' | 'dropped' | 'reconnected' | 'disconnected';

export interface LinkHistoryEvent {
  kind: LinkHistoryEventKind;
  atMs: number;
  /** Reconnected only: how long the link was down, from the drop to this connect. */
  downMs?: number;
}

export interface LinkHistoryBucket {
  startMs: number;
  /** Readings in this minute. */
  count: number;
  medianMs: number | null;
  maxMs: number | null;
  /** The whole minute is before the app opened: outside the window, not a minute with no reading. */
  beforeOpen: boolean;
}

export interface LinkHistorySnapshot {
  nowMs: number;
  /** The later of 30 minutes ago and when the app opened. */
  windowStartMs: number;
  openedAtMs: number;
  /** Newest first. */
  events: LinkHistoryEvent[];
  drops: number;
  reconnects: number;
  /** Oldest first, 30 one-minute buckets ending now. */
  buckets: LinkHistoryBucket[];
  samples: number;
  latestMs: number | null;
  /** When the newest reading was taken. */
  latestAtMs: number | null;
  /** True only while connected and within [LINK_HISTORY_FRESH_MS] of the newest reading. */
  latestCurrent: boolean;
  medianMs: number | null;
  maxMs: number | null;
  /** How many the memory bounds discarded inside the window. Zero unless something flapped. */
  eventsCapped: number;
  samplesCapped: number;
}

type Phase = string;
type Cause = 'user' | 'quit' | null;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2);
}

export class LinkHistory {
  private events: LinkHistoryEvent[] = [];
  private samples: Array<{ atMs: number; ms: number }> = [];
  private eventsCapped: Array<number> = [];
  private samplesCapped: Array<number> = [];
  private lastPhase: Phase | null = null;
  /** When the current outage began, if the last session ended in a drop; null otherwise. */
  private droppedAtMs: number | null = null;

  constructor(private readonly openedAtMs: number) {}

  /** Called with every status. Writes a line only on an edge into or out of `connected`. */
  observe(phase: Phase, nowMs: number, cause: Cause): void {
    const before = this.lastPhase;
    this.lastPhase = phase;
    if (phase === before) return;
    if (phase === 'connected') {
      if (this.droppedAtMs !== null) {
        this.push({ kind: 'reconnected', atMs: nowMs, downMs: nowMs - this.droppedAtMs });
      } else {
        this.push({ kind: 'connected', atMs: nowMs });
      }
      this.droppedAtMs = null;
    } else if (before === 'connected') {
      if (cause === 'quit') return;
      if (cause === 'user') {
        this.push({ kind: 'disconnected', atMs: nowMs });
        this.droppedAtMs = null;
      } else {
        this.push({ kind: 'dropped', atMs: nowMs });
        this.droppedAtMs = nowMs;
      }
    }
  }

  /** One heartbeat round trip, in milliseconds. */
  latency(ms: number, nowMs: number): void {
    // Pruned on write as well as on read: the pane is closed most of the time, and a history that
    // only forgets when somebody looks grows until the cap — which then stamped each discard with
    // the time of the push, reporting hour-old readings as lost from this window.
    this.prune(nowMs - LINK_HISTORY_WINDOW_MS);
    this.samples.push({ atMs: nowMs, ms });
    if (this.samples.length > LINK_HISTORY_MAX_SAMPLES) {
      const discarded = this.samples.shift()!;
      this.samplesCapped.push(discarded.atMs);
    }
  }

  snapshot(nowMs: number): LinkHistorySnapshot {
    const cutoff = nowMs - LINK_HISTORY_WINDOW_MS;
    this.prune(cutoff);
    const windowStartMs = Math.max(cutoff, this.openedAtMs);

    const buckets: LinkHistoryBucket[] = [];
    const count = LINK_HISTORY_WINDOW_MS / LINK_HISTORY_BUCKET_MS;
    for (let i = 0; i < count; i += 1) {
      const startMs = nowMs - (count - i) * LINK_HISTORY_BUCKET_MS;
      const endMs = startMs + LINK_HISTORY_BUCKET_MS;
      const inside = this.samples.filter((s) => s.atMs >= startMs && s.atMs < endMs).map((s) => s.ms);
      buckets.push({
        startMs,
        count: inside.length,
        medianMs: median(inside),
        maxMs: inside.length ? Math.max(...inside) : null,
        beforeOpen: endMs <= this.openedAtMs,
      });
    }

    const all = this.samples.map((s) => s.ms);
    const latestAtMs = this.samples.length ? this.samples[this.samples.length - 1]!.atMs : null;
    const events = [...this.events].reverse().map((e) => ({ ...e }));
    return {
      nowMs,
      windowStartMs,
      openedAtMs: this.openedAtMs,
      events,
      drops: events.filter((e) => e.kind === 'dropped').length,
      reconnects: events.filter((e) => e.kind === 'reconnected').length,
      buckets,
      samples: all.length,
      latestMs: all.length ? all[all.length - 1]! : null,
      latestAtMs,
      latestCurrent:
        this.lastPhase === 'connected' && latestAtMs !== null && nowMs - latestAtMs <= LINK_HISTORY_FRESH_MS,
      medianMs: median(all),
      maxMs: all.length ? Math.max(...all) : null,
      eventsCapped: this.eventsCapped.length,
      samplesCapped: this.samplesCapped.length,
    };
  }

  private push(event: LinkHistoryEvent): void {
    this.prune(event.atMs - LINK_HISTORY_WINDOW_MS);
    this.events.push(event);
    if (this.events.length > LINK_HISTORY_MAX_EVENTS) {
      const discarded = this.events.shift()!;
      this.eventsCapped.push(discarded.atMs);
    }
  }

  private prune(cutoff: number): void {
    this.events = this.events.filter((e) => e.atMs >= cutoff);
    this.samples = this.samples.filter((s) => s.atMs >= cutoff);
    this.eventsCapped = this.eventsCapped.filter((t) => t >= cutoff);
    this.samplesCapped = this.samplesCapped.filter((t) => t >= cutoff);
  }
}
