/**
 * A transfer's speed and time left, and the 5-second hold after a dropped connection.
 *
 * ### Where the speed comes from
 *
 * The phone's byte counts. `fs.transfer.progress` carries `bytes` from the end counting real bytes
 * in both directions — the receiver of a send and the reader of a copy. When the event's arrival
 * time is known (`atMs`), the speed is those counts over the last [PACE_WINDOW_MS] (defect 233): the
 * phone's own `bytesPerSecond` is an average since its push began, and after a resume that average
 * includes reading back the kept partial, so it read 15 MB/s on an 86 MB/s link and the time left
 * jumped to 49 s. Without `atMs`, the phone's figure is used as before.
 *
 * ### A stall says so
 *
 * No byte moving for [PACE_STALL_MS], or a link that is not up, reads [PACE_WAITING] — never the last
 * speed, which froze at *86 MB/s · about 3 s left* for 19 s on hardware.
 *
 * ### Small files get no figure, and the screen says so
 *
 * Progress is throttled to one event every 250 ms plus a final one, so a file that finishes inside
 * one window emits only the final event. There is no intermediate reading to take a speed from, and
 * `0 B/s` would be a number about nothing. A speed is taken **only from an intermediate event**
 * (some bytes still to come) with a rate above zero; a transfer that ends without ever producing
 * one is described in words ([PACE_TOO_QUICK]).
 *
 * Script-safe: no `export`. The renderer loads this as a classic `<script>`.
 */

/** What is known about a transfer's speed right now. */
interface TransferPace {
  /** The latest speed, in bytes per second. Null when there is none to show at this moment. */
  bytesPerSecond: number | null;
  /** Whole seconds left at that speed. Null whenever the speed is. */
  etaSeconds: number | null;
  /** A speed was read at least once in this transfer. Decides what a finished transfer says. */
  everMeasured: boolean;
  /** Recent `(time, bytes)` readings, newest last, inside [PACE_WINDOW_MS]. Only with `atMs`. */
  samples?: ReadonlyArray<{ atMs: number; bytes: number }>;
  /** When the byte count last went up. Only with `atMs`. */
  movedAtMs?: number | null;
}

const PACE_NONE: TransferPace = { bytesPerSecond: null, etaSeconds: null, everMeasured: false };

/** Said of a finished transfer that never produced a speed reading. */
const PACE_TOO_QUICK = 'Finished too quickly to measure a speed';

/** Said in place of a speed while no byte is moving or the link is not up (defect 233). */
const PACE_WAITING = 'Waiting…';

/** No byte moving for this long is a stall, and the speed line says [PACE_WAITING]. */
const PACE_STALL_MS = 3_000;

/** The speed is measured over the phone's byte counts from this far back. */
const PACE_WINDOW_MS = 3_000;

/** And only once the readings span this long — one 250 ms step is too short to call a speed. */
const PACE_MIN_SPAN_MS = 1_000;

/** How long an interrupted transfer waits for the connection before it is marked interrupted. */
const RECONNECT_HOLD_MS = 5_000;

/**
 * The pace after one `fs.transfer.progress` event.
 *
 * - `verifying` is the phone re-reading what already arrived, not moving bytes: no speed.
 * - The final event (`bytes` ≥ `total`) ends the reading: nothing is left, so no speed and no time.
 * - A rate that is absent, zero, negative or not finite is no reading, never a drawn zero.
 */
function paceAfterProgress(
  previous: TransferPace,
  event: { bytes: number; total: number; bytesPerSecond?: unknown; verifying?: boolean; atMs?: number },
): TransferPace {
  const none: TransferPace = { bytesPerSecond: null, etaSeconds: null, everMeasured: previous.everMeasured };
  if (event.verifying) return none;
  if (!(event.total > 0) || event.bytes >= event.total) return none;
  if (typeof event.atMs === 'number' && Number.isFinite(event.atMs)) return paceFromWindow(previous, event, event.atMs);
  const rate = event.bytesPerSecond;
  if (typeof rate !== 'number' || !Number.isFinite(rate) || rate <= 0) return none;
  return {
    bytesPerSecond: rate,
    etaSeconds: Math.max(1, Math.ceil((event.total - event.bytes) / rate)),
    everMeasured: true,
  };
}

/**
 * The speed from the phone's byte counts over the last [PACE_WINDOW_MS] (defect 233). Readings older
 * than the window, or above the count now (a restart), are dropped, so a resume after a hold starts a
 * fresh window and says nothing until it spans [PACE_MIN_SPAN_MS].
 */
function paceFromWindow(
  previous: TransferPace,
  event: { bytes: number; total: number },
  atMs: number,
): TransferPace {
  const kept = (previous.samples ?? []).filter((x) => x.atMs >= atMs - PACE_WINDOW_MS && x.atMs < atMs && x.bytes <= event.bytes);
  const samples = [...kept, { atMs, bytes: event.bytes }];
  const last = (previous.samples ?? [])[(previous.samples ?? []).length - 1];
  const moved = last === undefined || event.bytes > last.bytes;
  const movedAtMs = moved ? atMs : (previous.movedAtMs ?? atMs);
  const first = samples[0]!;
  const span = atMs - first.atMs;
  const gained = event.bytes - first.bytes;
  if (span < PACE_MIN_SPAN_MS || gained <= 0) {
    return { bytesPerSecond: null, etaSeconds: null, everMeasured: previous.everMeasured, samples, movedAtMs };
  }
  const rate = (gained * 1000) / span;
  return {
    bytesPerSecond: rate,
    etaSeconds: Math.max(1, Math.ceil((event.total - event.bytes) / rate)),
    everMeasured: true,
    samples,
    movedAtMs,
  };
}

/** Whether no byte has moved for [PACE_STALL_MS] at [nowMs]. False when that was never recorded. */
function paceStalled(pace: TransferPace, nowMs: number): boolean {
  return typeof pace.movedAtMs === 'number' && nowMs - pace.movedAtMs >= PACE_STALL_MS;
}

/** `12 MB/s`, `850 KB/s`, `640 B/s` — the units and rounding the Files pane uses for sizes. */
function paceSpeedText(bytesPerSecond: number): string {
  if (bytesPerSecond < 1024) return `${Math.round(bytesPerSecond)} B/s`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytesPerSecond / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}/s`;
}

/** `about 40 s left`, `about 3 min left`, `about 1 h 5 min left`. Always "about": it is an estimate. */
function paceEtaText(seconds: number): string {
  const s = Math.max(1, Math.ceil(seconds));
  if (s < 60) return `about ${s} s left`;
  // Rounded to the minute once, then split, so 59 min 40 s is "1 h" and never "60 min".
  const totalMinutes = Math.round(s / 60);
  if (totalMinutes < 60) return `about ${totalMinutes} min left`;
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return minutes === 0 ? `about ${hours} h left` : `about ${hours} h ${minutes} min left`;
}

/**
 * The words for a transfer's pace, or null when there is nothing true to say.
 *
 * In flight: the speed and the time left, when there is a reading; otherwise nothing — the bar
 * stands alone. Finished: [PACE_TOO_QUICK] if no reading was ever taken; otherwise nothing, since
 * the speed of a transfer that is over is no longer a current fact.
 */
function paceText(pace: TransferPace, finished: boolean, nowMs?: number, linkUp = true): string | null {
  if (finished) return pace.everMeasured ? null : PACE_TOO_QUICK;
  // A stall or a link that is down is said as one, never as the last speed (defect 233).
  if (!linkUp || (nowMs !== undefined && paceStalled(pace, nowMs))) return PACE_WAITING;
  if (pace.bytesPerSecond === null || pace.etaSeconds === null) return null;
  return `${paceSpeedText(pace.bytesPerSecond)} · ${paceEtaText(pace.etaSeconds)}`;
}

/** Under this, a finished transfer says [PACE_TOO_QUICK] rather than an average (defect 234). */
const PACE_AVERAGE_MIN_MS = 1_000;

/**
 * What a finished transfer says about its speed, from the phone's own `fs.transfer.done` (defect 234).
 *
 * - Under [PACE_AVERAGE_MIN_MS]: [PACE_TOO_QUICK] — a figure over a fraction of a second is noise.
 * - Otherwise `averaged X MB/s`, the file's bytes over the phone's elapsed time.
 * - A push that resumed from a kept partial (`startOffset` > 0) says nothing: the phone's `bytes`
 *   count the whole file and its `elapsedMs` only this attempt, so the figure would be inflated.
 * - With no `elapsedMs`, the rule before 234: [PACE_TOO_QUICK] if no reading was ever taken.
 */
function paceFinishedText(
  pace: TransferPace,
  finished?: { bytes: number; elapsedMs: number | null; startOffset: number },
): string | null {
  const elapsed = finished?.elapsedMs;
  if (!finished || typeof elapsed !== 'number' || !Number.isFinite(elapsed) || elapsed < 0) {
    return pace.everMeasured ? null : PACE_TOO_QUICK;
  }
  if (finished.startOffset > 0) return null;
  if (elapsed < PACE_AVERAGE_MIN_MS) return PACE_TOO_QUICK;
  if (!(finished.bytes > 0)) return null;
  return `averaged ${paceSpeedText((finished.bytes * 1000) / elapsed)}`;
}

/** Whether a transfer interrupted at `heldAtMs` is still inside its reconnect hold at `nowMs`. */
function reconnectHoldActive(heldAtMs: number, nowMs: number): boolean {
  return nowMs - heldAtMs < RECONNECT_HOLD_MS;
}

{
  const g = globalThis as Record<string, unknown>;
  g.PACE_NONE = PACE_NONE;
  g.PACE_TOO_QUICK = PACE_TOO_QUICK;
  g.PACE_WAITING = PACE_WAITING;
  g.PACE_STALL_MS = PACE_STALL_MS;
  g.paceStalled = paceStalled;
  g.RECONNECT_HOLD_MS = RECONNECT_HOLD_MS;
  g.paceAfterProgress = paceAfterProgress;
  g.paceSpeedText = paceSpeedText;
  g.paceEtaText = paceEtaText;
  g.paceText = paceText;
  g.paceFinishedText = paceFinishedText;
  g.reconnectHoldActive = reconnectHoldActive;
}

if (typeof module !== 'undefined') {
  module.exports = {
    PACE_NONE,
    PACE_TOO_QUICK,
    PACE_WAITING,
    PACE_STALL_MS,
    paceStalled,
    RECONNECT_HOLD_MS,
    paceAfterProgress,
    paceSpeedText,
    paceEtaText,
    paceText,
    paceFinishedText,
    reconnectHoldActive,
  };
}
