/**
 * Mac → phone sends, as one value: which files, where they are going, and what **the phone** has
 * said about each of them.
 *
 * ### Why the phone's numbers and not ours
 *
 * The Mac knows how many bytes it *wrote*. That is bytes queued, not bytes delivered — the
 * push-resume probe reported 12 MB "sent before the cut" when zero had arrived (`CLAUDE.md`, the
 * stimulus rule; defect 56). The phone is the receiver: its `fs.transfer.progress` counts bytes that
 * landed, and its `fs.transfer.done` is the verdict, `verified` included. So an item is `arrived`
 * only on the phone's `done`, and the bar is drawn only from the phone's `bytes`.
 *
 * The Mac's own "finished writing" moves an item to `confirming`, never to `arrived`: the file has
 * left this Mac, and the phone has not yet said what it made of it. **A small file usually emits no
 * progress at all** — only the final event (`docs/protocol.md`, *no progress events is a normal,
 * successful shape*) — so `confirming` with an empty bar is an ordinary state, not a stall.
 *
 * ### Order is not guaranteed, and the reducers do not assume it
 *
 * `fs.transfer.done` arrives on the control channel; the push's own resolution arrives through IPC
 * after the bulk socket closes. Either can be first. `onWriteFinished` therefore never downgrades an
 * item the phone has already answered for.
 *
 * Module-free for the same reason as `filesRoots.ts`: the renderer loads it as a classic script.
 */

/**
 * The pace rules, reached the one way that works in both places this file runs: a `<script>` loaded
 * before this one in the page, a `require` under `node --test`.
 */
const sendPaceRules = (
  typeof module !== 'undefined' ? require('./transferPace') : (globalThis as unknown as Record<string, unknown>)
) as {
  PACE_NONE: TransferPace;
  PACE_WAITING: string;
  paceStalled: (pace: TransferPace, nowMs: number) => boolean;
  paceAfterProgress: (
    previous: TransferPace,
    event: { bytes: number; total: number; bytesPerSecond?: unknown; verifying?: boolean; atMs?: number },
  ) => TransferPace;
  paceSpeedText: (bytesPerSecond: number) => string;
  paceEtaText: (seconds: number) => string;
  reconnectHoldActive: (heldAtMs: number, nowMs: number) => boolean;
};

type SendPhase =
  | 'queued'
  | 'sending'
  /**
   * The connection dropped under this file and the batch is giving it a few seconds to come back
   * ([RECONNECT_HOLD_MS]). Not a failure yet: it becomes `queued` again on a reconnect inside the
   * hold, and `failed` when the hold runs out.
   */
  | 'waiting'
  | 'confirming'
  /**
   * B10, B2: the person paused this file. Out of [sendBatchNext] and not settled; Resume makes it
   * `queued` again. One the phone had agreed keeps its `transferId` while paused, so its row can name
   * the partial the phone kept.
   */
  | 'paused'
  | 'arrived'
  | 'failed'
  | 'cancelled';

interface SendItem {
  /** The local path, and the item's identity within its batch. */
  source: string;
  /** The name as picked on this Mac. */
  name: string;
  /** The name the phone agreed to receive it under — differs only after a collision. */
  sentAs: string | null;
  size: number;
  phase: SendPhase;
  transferId: string | null;
  /** Bytes the **phone** reports as landed. Never the Mac's write count. */
  delivered: number;
  /**
   * Bytes **this Mac** has hashed before sending — every file carries a digest the phone checks.
   * Drawn only before the phone agrees; it is never a count of anything sent.
   */
  checked: number;
  /** The phone's word, from `fs.transfer.done`. `null` until it has spoken. */
  verified: boolean | null;
  reason: string | null;
  code: string | null;
  /** The phone's speed for this file and the time left at it. Never this Mac's write rate. */
  pace: TransferPace;
  /** When this file's reconnect hold began. Set only while `waiting`. */
  heldAtMs: number | null;
  /** This file has already been restarted once after a dropped connection. It is not held twice. */
  retried: boolean;
  /** Where the phone agreed to start writing. Above 0 is a resume from a kept partial. */
  startOffset: number;
  /** The phone's `elapsedMs` from `fs.transfer.done`, for the final average (defect 234). */
  elapsedMs: number | null;
  /**
   * Row 6: the person cancelled this one file. Set when they ask; the phase moves only on the
   * phone's verdict or the write's end, because the phone acks `fs.transfer.cancel` after merely
   * flagging the stream — the ack is not an outcome.
   */
  cancelRequested: boolean;
  /** Row 6: it arrived anyway — every byte had been written before the cancel reached the phone. */
  cancelLate: boolean;
  /**
   * B2: the person paused this file while the phone was receiving it. Like a cancel, the phase moves
   * only on the write's end or the phone's verdict; unlike one, it lands as `paused`.
   */
  pauseRequested: boolean;
  /** B2: it arrived anyway — every byte had been written before the pause reached the phone. */
  pauseLate: boolean;
  /** B2: this attempt is a resume of a file the person paused after the phone agreed it. */
  resumed: boolean;
}

interface SendBatch {
  phoneName: string;
  /** The breadcrumb of the destination, in the words the Files pane already uses. */
  destination: string;
  items: SendItem[];
  /** Set when the person pressed Stop. Nothing queued after it starts. */
  stopped: boolean;
  /**
   * The destination keeps an interrupted file as the platform's hidden pending copy rather than as
   * `name.part` — `Download/ConnectSuite`, a `MediaStore` root (`DownloadsStore.kt`). It decides how a
   * cancelled file's partial is named to the person; nothing else reads it.
   */
  partialsHidden: boolean;
}

function sendBatchCreate(
  files: Array<{ source: string; name: string; size: number }>,
  phoneName: string,
  destination: string,
  partialsHidden = false,
): SendBatch {
  return {
    phoneName,
    destination,
    stopped: false,
    partialsHidden,
    items: files.map((f) => ({
      source: f.source,
      name: f.name,
      sentAs: null,
      size: f.size,
      phase: 'queued',
      transferId: null,
      delivered: 0,
      checked: 0,
      verified: null,
      reason: null,
      code: null,
      pace: sendPaceRules.PACE_NONE,
      heldAtMs: null,
      retried: false,
      startOffset: 0,
      elapsedMs: null,
      cancelRequested: false,
      cancelLate: false,
      pauseRequested: false,
      pauseLate: false,
      resumed: false,
    })),
  };
}

function updateItem(
  batch: SendBatch,
  match: (item: SendItem) => boolean,
  change: (item: SendItem) => SendItem,
): SendBatch {
  let touched = false;
  const items = batch.items.map((item) => {
    if (touched || !match(item)) return item;
    touched = true;
    return change(item);
  });
  return touched ? { ...batch, items } : batch;
}

/**
 * This Mac has begun this file — hashing it and asking the phone — and the phone has not agreed yet.
 * It is `sending` with no `transferId`, which draws as *Starting…*; the point is that [sendBatchNext]
 * never hands the same file out twice while its agreement is in flight.
 */
function sendBatchOnStarted(batch: SendBatch, source: string): SendBatch {
  return updateItem(
    batch,
    (i) => i.source === source && i.phase === 'queued',
    (i) => ({ ...i, phase: 'sending' }),
  );
}

/** This Mac has hashed `hashed` bytes of a file it has begun and not yet had agreed. */
function sendBatchOnChecking(batch: SendBatch, source: string, hashed: number): SendBatch {
  return updateItem(
    batch,
    (i) => i.source === source && i.phase === 'sending' && i.transferId === null,
    (i) => ({ ...i, checked: Math.max(i.checked, Math.min(hashed, i.size)) }),
  );
}

/** The phone agreed a `transferId` for this file, possibly under a suffixed name. */
function sendBatchOnAgreed(
  batch: SendBatch,
  source: string,
  transferId: string,
  sentAs: string,
  /** The phone's agreed `offset`: above 0, it is resuming from a kept partial. */
  offset = 0,
): SendBatch {
  return updateItem(
    batch,
    (i) => i.source === source && (i.phase === 'queued' || (i.phase === 'sending' && i.transferId === null)),
    (i) => ({ ...i, phase: 'sending', transferId, sentAs, startOffset: offset > 0 ? offset : 0 }),
  );
}

/**
 * `fs.transfer.progress` — bytes that landed on the phone, and the phone's speed when the event
 * carries one. Never moves a count backwards.
 */
function sendBatchOnProgress(
  batch: SendBatch,
  transferId: string,
  bytes: number,
  bytesPerSecond?: unknown,
  /** When the event arrived. With it, the speed is measured over recent byte counts (defect 233). */
  atMs?: number,
): SendBatch {
  return updateItem(
    batch,
    (i) => i.transferId === transferId,
    (i) => ({
      ...i,
      delivered: Math.max(i.delivered, Math.min(bytes, i.size)),
      pace: sendPaceRules.paceAfterProgress(i.pace, { bytes, total: i.size, bytesPerSecond, atMs }),
    }),
  );
}

/**
 * The Mac finished its half — the push promise resolved.
 *
 * `ok` moves `sending` to `confirming` and nothing else: an item the phone has already answered for
 * keeps the phone's answer. A refusal before any `transferId` (a `NO_SPACE`, a revoked grant) fails
 * the item with the phone's own sentence and code.
 */
function sendBatchOnWriteFinished(
  batch: SendBatch,
  source: string,
  outcome: {
    ok: boolean;
    reason?: string;
    code?: string;
    /**
     * The write failed because the connection went, not because of anything about the file. With
     * `atMs`, the file is held for a reconnect instead of failed — once ([SendItem.retried]).
     */
    interrupted?: boolean;
    atMs?: number;
  },
): SendBatch {
  return updateItem(
    batch,
    (i) => i.source === source && (i.phase === 'queued' || i.phase === 'sending'),
    (i) => {
      if (outcome.ok) return { ...i, phase: 'confirming' };
      // Cancelled by the person: the write ending — the phone closing its socket, or the hash being
      // abandoned — is the end of it. Never held for a reconnect, which would send it again.
      if (i.cancelRequested) return { ...i, phase: 'cancelled', heldAtMs: null, reason: null };
      // B2: paused by the person. Checked before the reconnect hold, which would send it again.
      if (i.pauseRequested && !batch.stopped) return { ...i, phase: 'paused', pauseRequested: false, heldAtMs: null, reason: null };
      if (outcome.interrupted && outcome.atMs !== undefined && !batch.stopped && !i.retried) {
        return {
          ...i,
          phase: 'waiting',
          heldAtMs: outcome.atMs,
          reason: outcome.reason ?? null,
          pace: { ...i.pace, bytesPerSecond: null, etaSeconds: null },
        };
      }
      return {
        ...i,
        phase: batch.stopped ? 'cancelled' : 'failed',
        reason: outcome.reason ?? 'The phone did not accept it.',
        code: outcome.code ?? null,
      };
    },
  );
}

/** `fs.transfer.done` — the phone's verdict, which is the only thing that makes an item `arrived`. */
function sendBatchOnDone(
  batch: SendBatch,
  done: {
    transferId: string;
    ok: boolean;
    bytes?: number;
    elapsedMs?: number;
    verified?: boolean;
    message?: string;
    code?: string;
  },
): SendBatch {
  return updateItem(
    batch,
    (i) => i.transferId === done.transferId,
    (i) =>
      // B2: the verdict for a file already paused (the write ended first). It stays paused, with the
      // phone's own count of what it kept — never failed.
      i.phase === 'paused' && !done.ok
        ? { ...i, delivered: typeof done.bytes === 'number' ? Math.min(done.bytes, i.size) : i.delivered }
        : done.ok
        ? {
            ...i,
            phase: 'arrived',
            delivered: typeof done.bytes === 'number' ? Math.min(done.bytes, i.size) : i.size,
            verified: done.verified === true,
            elapsedMs: typeof done.elapsedMs === 'number' ? done.elapsedMs : null,
            // Arrived after the person cancelled it: every byte was written before the cancel was read.
            cancelLate: i.cancelRequested,
            // The same for a pause (B2).
            pauseLate: i.pauseRequested,
            pauseRequested: false,
          }
        : i.cancelRequested
        ? {
            ...i,
            phase: 'cancelled',
            heldAtMs: null,
            reason: null,
            // The phone's own count of what it kept, when it says.
            delivered: typeof done.bytes === 'number' ? Math.min(done.bytes, i.size) : i.delivered,
          }
        : i.pauseRequested && !batch.stopped
        ? {
            ...i,
            phase: 'paused',
            pauseRequested: false,
            heldAtMs: null,
            reason: null,
            delivered: typeof done.bytes === 'number' ? Math.min(done.bytes, i.size) : i.delivered,
          }
        : {
            ...i,
            phase: batch.stopped ? 'cancelled' : 'failed',
            reason: done.message ?? i.reason ?? 'The phone reported the transfer as failed.',
            code: done.code ?? i.code,
          },
  );
}

/**
 * The person pressed Stop: every queued item is cancelled; the one in flight is left to report. A
 * file held for a reconnect is not in flight — nothing is writing it — so it stops here too.
 */
function sendBatchStop(batch: SendBatch): SendBatch {
  return {
    ...batch,
    stopped: true,
    items: batch.items.map((i) => {
      if (i.phase === 'queued') return { ...i, phase: 'cancelled', reason: 'Not sent — stopped before it started.' };
      // B2: a paused file is settled by Stop, or the batch could never be Done. One the phone had
      // agreed is drawn with the cancelled text, which names what the phone kept.
      if (i.phase === 'paused') {
        return i.transferId === null
          ? { ...i, phase: 'cancelled', reason: 'Not sent — stopped before it started.' }
          : { ...i, phase: 'cancelled', cancelRequested: true, reason: null };
      }
      if (i.phase === 'waiting') {
        return { ...i, phase: 'cancelled', heldAtMs: null, reason: 'Stopped while the connection was down.' };
      }
      return i;
    }),
  };
}

/** Row 6: what a file cancelled before any byte left this Mac says. True of a queued file and of one still being checked. */
const SEND_CANCELLED_UNSTARTED = 'Cancelled before it started. Nothing was sent to the phone.';

/**
 * Row 6: the person cancelled **one** file. Nothing else in the batch moves, and the batch is not
 * stopped.
 *
 * - **Queued:** cancelled at once — nothing of it has left this Mac.
 * - **Held for a reconnect:** cancelled at once — nothing is writing it; what reached the phone stays
 *   there as a partial, which [sendCancelledText] names.
 * - **In flight** (being checked, written, or waiting for the phone's verdict): only marked. Its
 *   phase moves on the write's end or the phone's `done`, because a file whose bytes were all
 *   written can still commit after the cancel is read, and then it *arrived*.
 * - **Settled:** nothing to cancel; the same batch comes back.
 */
function sendBatchCancelItem(batch: SendBatch, source: string): SendBatch {
  return updateItem(
    batch,
    (i) => i.source === source && !(i.phase === 'arrived' || i.phase === 'failed' || i.phase === 'cancelled') && !i.cancelRequested,
    (i) => {
      if (i.phase === 'queued') return { ...i, phase: 'cancelled', cancelRequested: true, reason: SEND_CANCELLED_UNSTARTED };
      // B2: nothing is writing a paused file, so a cancel ends it at once.
      if (i.phase === 'paused') {
        return { ...i, phase: 'cancelled', cancelRequested: true, pauseRequested: false, reason: i.transferId === null ? SEND_CANCELLED_UNSTARTED : null };
      }
      if (i.phase === 'waiting') return { ...i, phase: 'cancelled', cancelRequested: true, heldAtMs: null, reason: null };
      return { ...i, cancelRequested: true };
    },
  );
}

/**
 * B10, Module B1: where a waiting file can move. Only a `queued` file moves, only in a batch that is not
 * stopped, and only past another `queued` file — never ahead of a file that has started (being checked,
 * written, confirmed, held for a reconnect) or settled; those keep their places in the batch. Never
 * past a waiting file with its [sendNameKey] either: that pair's order decides which gets the plain name.
 * Returns the index of the waiting file it would swap with, or -1.
 */
function sendBatchMoveTarget(batch: SendBatch, source: string, delta: -1 | 1): number {
  if (batch.stopped) return -1;
  const from = batch.items.findIndex((i) => i.source === source);
  if (from < 0) return -1;
  const waits = (i: SendItem) => i.phase === 'queued' && !i.cancelRequested;
  if (!waits(batch.items[from]!)) return -1;
  for (let at = from + delta; at >= 0 && at < batch.items.length; at += delta) {
    if (!waits(batch.items[at]!)) continue;
    // Two files that could land on one name keep their order ([sendBatchNext]'s name rule): swapping
    // them would decide which one the phone gives the plain name and which gets `name (2)`.
    if (sendNameKey(batch.items[at]!.name) === sendNameKey(batch.items[from]!.name)) return -1;
    return at;
  }
  return -1;
}

/** B1: whether [sendBatchMoveQueued] would move this file — what the list's Move buttons are drawn from. */
function sendBatchCanMove(batch: SendBatch, source: string, delta: -1 | 1): boolean {
  return sendBatchMoveTarget(batch, source, delta) >= 0;
}

/**
 * B1: move one waiting file a place earlier (`-1`) or later (`1`) among the waiting files. The batch's
 * array order is the order [sendBatchNext] starts files in, so this is the whole of reordering; nothing
 * else about any item changes. A move that cannot happen returns the same batch.
 */
function sendBatchMoveQueued(batch: SendBatch, source: string, delta: -1 | 1): SendBatch {
  const to = sendBatchMoveTarget(batch, source, delta);
  if (to < 0) return batch;
  const from = batch.items.findIndex((i) => i.source === source);
  const items = batch.items.slice();
  [items[from], items[to]] = [items[to]!, items[from]!];
  return { ...batch, items };
}

/**
 * B10, B2: whether one send can be paused now. A waiting file (nothing of it has left this Mac), or a
 * file the phone has agreed and is receiving. Not while it is being checked (no `transferId` to stop),
 * once every byte is written (`confirming`: only the verdict is left), while held for a reconnect, in a
 * stopped batch, or once a cancel or a pause has been asked for.
 */
function sendBatchCanPause(batch: SendBatch, source: string): boolean {
  if (batch.stopped) return false;
  const i = batch.items.find((x) => x.source === source);
  if (!i || i.cancelRequested || i.pauseRequested) return false;
  return i.phase === 'queued' || (i.phase === 'sending' && i.transferId !== null);
}

/**
 * B2: pause one send. A waiting file is paused at once. One the phone is receiving is only *asked*:
 * the caller stops it on the phone (`fs.transfer.cancel`, unchanged — the phone keeps a cancelled
 * push's partial and record, read from code), and the item lands as `paused` on the write's end or the
 * phone's verdict, or as `arrived` if every byte got there first.
 */
function sendBatchPauseItem(batch: SendBatch, source: string): SendBatch {
  if (!sendBatchCanPause(batch, source)) return batch;
  return updateItem(
    batch,
    (i) => i.source === source,
    (i) => (i.phase === 'queued' ? { ...i, phase: 'paused' } : { ...i, pauseRequested: true }),
  );
}

/**
 * B2: put a paused file back in the queue, in its own place in the order. It is a new attempt: the
 * phone agrees a new `transferId`, and its agreed `offset` says whether it resumed from the partial it
 * kept or started again ([sendResumeNote]). The count restarts from what the phone reports.
 */
function sendBatchResumeItem(batch: SendBatch, source: string): SendBatch {
  if (batch.stopped) return batch;
  return updateItem(
    batch,
    (i) => i.source === source && i.phase === 'paused',
    (i) => ({
      ...i,
      phase: 'queued',
      resumed: i.transferId !== null,
      transferId: null,
      sentAs: null,
      checked: 0,
      delivered: 0,
      startOffset: 0,
      reason: null,
      code: null,
      heldAtMs: null,
      pace: sendPaceRules.PACE_NONE,
    }),
  );
}

/**
 * B2: what a paused file says. It names what the phone kept and where, in the phone's own count, and
 * promises nothing about how long it lasts: the phone may start the file over on resume
 * (`FsPartials.resumeFrom` has several reasons to), and whether Android expires a hidden pending copy
 * in `Download/ConnectSuite` is unverified.
 */
function sendPausedText(
  item: SendItem,
  batch: { destination: string; partialsHidden: boolean },
  bytes: (n: number) => string,
): string {
  if (item.pauseRequested) return 'Pausing — waiting for the phone to say whether it stopped';
  if (item.transferId === null) return 'Paused before it started. Nothing has been sent to the phone; Resume puts it back in the queue.';
  const name = item.sentAs ?? item.name;
  const where = batch.partialsHidden ? `a hidden, unfinished copy of “${name}”` : `“${name}.part”`;
  const what =
    item.delivered > 0
      ? `${bytes(item.delivered)} of ${bytes(item.size)} reached the phone and is kept there as ${where} in ${batch.destination}.`
      : `Anything that reached the phone is kept there as ${where} in ${batch.destination}.`;
  return `Paused. ${what} Resume continues from it if the phone still has it, or starts the file again.`;
}

/** B2: after a resume, whether the phone picked up from its partial or started again — from its agreed `offset`. */
function sendResumeNote(item: SendItem, bytes: (n: number) => string): string | null {
  if (!item.resumed || item.transferId === null) return null;
  return item.startOffset > 0
    ? `Resumed from ${bytes(item.startOffset)}`
    : 'Started again from the beginning — the phone did not resume from what it kept';
}

/**
 * Row 6: what a file the person cancelled says, and where its half lives.
 *
 * A file never agreed with the phone sent nothing. One that was agreed may have left a partial on the
 * phone, and the partial is **named** — never "some bytes were kept": as `name.part` in a shared
 * folder, or as the platform's hidden pending copy in `Download/ConnectSuite` — under the name the
 * phone agreed (`sentAs`), with the phone's own count of it. The phone resumes from it when the same
 * file is sent again (`docs/protocol.md`, *`fs.transfer.cancel`*).
 */
function sendCancelledText(
  item: SendItem,
  batch: { destination: string; partialsHidden: boolean },
  bytes: (n: number) => string,
): string {
  if (item.transferId === null) return item.reason ?? SEND_CANCELLED_UNSTARTED;
  const name = item.sentAs ?? item.name;
  const what =
    item.delivered > 0 ? `${bytes(item.delivered)} of ${bytes(item.size)} reached the phone and is` : 'Anything that reached the phone is';
  const where = batch.partialsHidden ? `a hidden, unfinished copy of “${name}”` : `“${name}.part”`;
  return `Cancelled. ${what} kept there as ${where} in ${batch.destination}; sending the same file again resumes it.`;
}

/** What a held file says when its hold runs out. The phone keeps what reached it. */
const SEND_HOLD_EXPIRED =
  'The connection dropped and did not come back within 5 seconds. What reached the phone is kept; send it again to continue.';

/** What a file still queued says when the hold ahead of it ran out. */
const SEND_NOT_STARTED_AFTER_DROP = 'Not sent — the connection dropped before it started.';

/**
 * Move every held file on, given the connection and the clock.
 *
 * - The hold has run out ([RECONNECT_HOLD_MS], measured from when the file was held): `failed`,
 *   with [SEND_HOLD_EXPIRED]. Checked first, so a connection that returns late does not revive it.
 *   Files still queued behind it fail too if the phone is still away, and carry on if it is back.
 * - The phone is connected again inside the hold: `queued`, to start again from whatever the phone
 *   kept — its resume path. Marked `retried`, so one file is never held twice.
 * - Otherwise it keeps waiting.
 */
function sendBatchAfterHold(batch: SendBatch, connected: boolean, nowMs: number): SendBatch {
  if (!batch.items.some((i) => i.phase === 'waiting')) return batch;
  const expired = (i: SendItem): boolean =>
    i.phase === 'waiting' && i.heldAtMs !== null && !sendPaceRules.reconnectHoldActive(i.heldAtMs, nowMs);
  // The connection did not come back for one file and is still away, so it is not there for the
  // files behind it either: they are failed with it rather than each started, held and timed out in
  // turn. If it is back by now, they simply carry on.
  const gaveUp = !connected && batch.items.some(expired);
  let changed = false;
  const items = batch.items.map((i) => {
    if (i.phase === 'queued' && gaveUp) {
      changed = true;
      return { ...i, phase: 'failed' as const, reason: SEND_NOT_STARTED_AFTER_DROP, code: 'INTERRUPTED' };
    }
    if (i.phase !== 'waiting' || i.heldAtMs === null) return i;
    if (expired(i)) {
      changed = true;
      return { ...i, phase: 'failed' as const, heldAtMs: null, reason: SEND_HOLD_EXPIRED, code: 'INTERRUPTED' };
    }
    if (!connected) return i;
    changed = true;
    return {
      ...i,
      phase: 'queued' as const,
      heldAtMs: null,
      retried: true,
      transferId: null,
      sentAs: null,
      checked: 0,
      reason: null,
    };
  });
  return changed ? { ...batch, items } : batch;
}

/** A file is held for a reconnect: the batch needs its clock ticking. */
function sendBatchHolding(batch: SendBatch): boolean {
  return batch.items.some((i) => i.phase === 'waiting');
}

/** B2: nothing is moving and nothing will start: every file not settled is paused. */
function sendBatchOnlyPaused(batch: SendBatch): boolean {
  return (
    batch.items.some((i) => i.phase === 'paused') &&
    batch.items.every((i) => i.phase === 'paused' || i.phase === 'arrived' || i.phase === 'failed' || i.phase === 'cancelled')
  );
}

/** Nothing left that can still change. */
function sendBatchSettled(batch: SendBatch): boolean {
  return batch.items.every(
    (i) => i.phase === 'arrived' || i.phase === 'failed' || i.phase === 'cancelled',
  );
}

/**
 * How many files of one batch this Mac writes at once. Each keeps its own `transferId`, its own
 * progress from the phone, its own digest and its own verdict; the phone serves every bulk socket on
 * its own coroutine.
 *
 * **Measured** (2026-09-29, SM-S938B on its own hotspot, `scripts/transfer-speed-probe.mjs`): eight
 * 1 MiB files one after another took 1,571 ms to the last verdict, against 574 ms for the same 8 MiB as
 * one file. The phone's log places the per-file cost: ≈ 30 ms to authorise the bulk socket, ≈ 50 ms of
 * bytes, then **≈ 165 ms after the last byte** to hash, publish into MediaStore (`IS_PENDING` 0) and
 * record it — ≈ 80 ms each when three commit together. A first version counted files awaiting that
 * verdict against this window, which made the fourth file wait for three commits and measured **no
 * gain** (4 × 1 MiB, 813–843 ms before, 829–842 ms after). So a finished write frees a writing slot, and
 * the phone's commits overlap the next file's bytes, bounded by [SEND_AWAITING_MAX].
 */
const SEND_WINDOW = 3;

/**
 * How many written files may wait for the phone's verdict at once. A bound, so a batch of hundreds
 * of small files cannot leave hundreds of pending items unanswered on the phone; not a tuned value.
 */
const SEND_AWAITING_MAX = 8;

/**
 * The name a file could land under on the phone, reduced to what can collide there: case folded
 * (the phone's shared storage is case-insensitive) and a `stem (n).ext` retry suffix removed (a
 * `TARGET_STALE` is answered by [suffixedName]). Two items with one key could reach one name.
 */
function sendNameKey(name: string): string {
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  return (stem.replace(/ \(\d+\)$/, '') + extension).toLowerCase();
}

/**
 * The next file that should start, or null.
 *
 * - At most [SEND_WINDOW] files are `sending` (being written by this Mac) at once, and at most
 *   [SEND_AWAITING_MAX] are `sending` or `confirming` (written, not yet answered by the phone).
 * - **A file waits while any other file with its [sendNameKey] is in flight, or queued ahead of it.**
 *   The phone's Received files reuses a pending item with the same name (its resume path), so two
 *   such files in flight together could share one partial. The earlier one must have the phone's
 *   verdict first — after which a clash is an ordinary `TARGET_STALE` and a renamed retry. This also
 *   holds with a window of one: the Mac finishing its write is long before the phone has the bytes.
 */
function sendBatchNext(batch: SendBatch): SendItem | null {
  if (batch.stopped) return null;
  // The connection is down while a file is held for it: starting another would only fail it too.
  if (sendBatchHolding(batch)) return null;
  const inFlight = (i: SendItem) => i.phase === 'sending' || i.phase === 'confirming';
  if (batch.items.filter((i) => i.phase === 'sending').length >= SEND_WINDOW) return null;
  if (batch.items.filter(inFlight).length >= SEND_AWAITING_MAX) return null;
  for (const [index, item] of batch.items.entries()) {
    if (item.phase !== 'queued') continue;
    const key = sendNameKey(item.name);
    const blocked = batch.items.some(
      (other, at) =>
        other !== item &&
        (sendNameKey(other.name) === key || (other.sentAs !== null && sendNameKey(other.sentAs) === key)) &&
        (inFlight(other) ||
          (other.phase === 'queued' && at < index) ||
          // B2: a paused file the phone agreed holds a partial the phone finds by folder and name
          // alone, so a same-name file anywhere in the batch would land on it. One paused before it
          // started holds no partial and keeps only its place in the order.
          (other.phase === 'paused' && (other.transferId !== null || at < index))),
    );
    if (!blocked) return item;
  }
  return null;
}

/**
 * The batch's headline and bar, from the phone's numbers only.
 *
 * `fraction` is delivered bytes over total bytes — a batch of one 2 GB video and nine photos is 99%
 * the video, and a count-based bar would sit at 90% while almost nothing had moved.
 */
function sendBatchSummary(batch: SendBatch, nowMs?: number, linkUp = true): {
  headline: string;
  /** The speed and time left, or the reconnect hold, or null when there is no reading. */
  pace: string | null;
  detail: string;
  fraction: number;
  arrived: number;
  failed: number;
  cancelled: number;
  total: number;
} {
  const total = batch.items.length;
  const arrived = batch.items.filter((i) => i.phase === 'arrived').length;
  const failed = batch.items.filter((i) => i.phase === 'failed').length;
  const cancelled = batch.items.filter((i) => i.phase === 'cancelled').length;
  const paused = batch.items.filter((i) => i.phase === 'paused').length;
  const bytesTotal = batch.items.reduce((s, i) => s + i.size, 0);
  const bytesDone = batch.items.reduce((s, i) => s + i.delivered, 0);
  const fraction = bytesTotal > 0 ? bytesDone / bytesTotal : arrived === total ? 1 : 0;
  const noun = (n: number) => `${n} file${n === 1 ? '' : 's'}`;

  let headline: string;
  if (sendBatchOnlyPaused(batch)) {
    // B2: nothing is moving and nothing will start until the person resumes something.
    headline = `Paused — ${arrived} of ${noun(total)} arrived`;
  } else if (!sendBatchSettled(batch)) {
    headline = `Sending ${noun(total)} to ${batch.phoneName}`;
  } else if (arrived === total) {
    headline = `${noun(total)} arrived on ${batch.phoneName}`;
  } else if (arrived === 0 && failed === 0) {
    // "Nothing arrived", never "nothing was sent": a Stop mid-file leaves real bytes on the phone as
    // a resumable partial (measured: 29.6 MB kept, and the next send resumed from exactly there).
    headline = 'Stopped — nothing arrived';
  } else {
    headline = `${arrived} of ${noun(total)} arrived`;
  }

  // The denominator every time, so "2 arrived" is never read as "2 left".
  const parts = [`${arrived} of ${total} arrived`];
  if (failed) parts.push(`${failed} failed`);
  if (cancelled) parts.push(`${cancelled} stopped`);
  if (paused) parts.push(`${paused} paused`);

  // The batch's pace: the phone's speed summed over the files it is receiving now, and the time
  // left for everything not yet delivered at that speed. No reading, no figure — never a zero.
  let pace: string | null = null;
  const inFlight = batch.items.filter((i) => i.phase === 'sending' || i.phase === 'confirming');
  // A file that has stalled contributes no speed (defect 233); its last figure is not a current fact.
  const moving = inFlight.filter((i) => nowMs === undefined || !sendPaceRules.paceStalled(i.pace, nowMs));
  const speed = moving.reduce((sum, i) => sum + (i.pace.bytesPerSecond ? i.pace.bytesPerSecond : 0), 0);
  const stalled = inFlight.some((i) => i.delivered > 0) && moving.length === 0;
  if (sendBatchHolding(batch)) {
    pace = 'Connection dropped — trying again for a few seconds';
  } else if (!sendBatchSettled(batch) && inFlight.length > 0 && (!linkUp || stalled)) {
    pace = sendPaceRules.PACE_WAITING;
  } else if (!sendBatchSettled(batch) && speed > 0) {
    const owed = batch.items.reduce(
      (sum, i) => sum + (i.phase === 'queued' || i.phase === 'sending' || i.phase === 'confirming' ? i.size - i.delivered : 0),
      0,
    );
    pace = owed > 0
      ? `${sendPaceRules.paceSpeedText(speed)} · ${sendPaceRules.paceEtaText(owed / speed)}`
      : sendPaceRules.paceSpeedText(speed);
  }
  return {
    headline,
    pace,
    detail: `${parts.join(' · ')} · to ${batch.destination}`,
    fraction: Math.max(0, Math.min(1, fraction)),
    arrived,
    failed,
    cancelled,
    total,
  };
}

/**
 * `name`, `name (2)`, `name (3)` — the same rule `freeName` uses for a pull into a Mac folder, so a
 * collision is resolved the same way in both directions. `n` is 1-based; 1 is the name itself.
 */
function suffixedName(name: string, n: number): string {
  if (n <= 1) return name;
  const dot = name.lastIndexOf('.');
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  return `${stem} (${n})${extension}`;
}

{
  const g = globalThis as Record<string, unknown>;
  g.sendBatchCreate = sendBatchCreate;
  g.sendBatchOnAgreed = sendBatchOnAgreed;
  g.sendBatchOnChecking = sendBatchOnChecking;
  g.sendBatchOnProgress = sendBatchOnProgress;
  g.sendBatchOnWriteFinished = sendBatchOnWriteFinished;
  g.sendBatchOnDone = sendBatchOnDone;
  g.sendBatchStop = sendBatchStop;
  g.sendBatchCancelItem = sendBatchCancelItem;
  g.sendCancelledText = sendCancelledText;
  g.SEND_CANCELLED_UNSTARTED = SEND_CANCELLED_UNSTARTED;
  g.sendBatchAfterHold = sendBatchAfterHold;
  g.sendBatchHolding = sendBatchHolding;
  g.sendBatchSettled = sendBatchSettled;
  g.sendBatchNext = sendBatchNext;
  g.sendBatchSummary = sendBatchSummary;
  g.suffixedName = suffixedName;
  g.sendBatchOnStarted = sendBatchOnStarted;
  g.sendNameKey = sendNameKey;
  g.SEND_WINDOW = SEND_WINDOW;
  g.SEND_AWAITING_MAX = SEND_AWAITING_MAX;
  g.sendBatchMoveQueued = sendBatchMoveQueued;
  g.sendBatchCanMove = sendBatchCanMove;
  g.sendBatchCanPause = sendBatchCanPause;
  g.sendBatchPauseItem = sendBatchPauseItem;
  g.sendBatchResumeItem = sendBatchResumeItem;
  g.sendPausedText = sendPausedText;
  g.sendResumeNote = sendResumeNote;
  g.sendBatchOnlyPaused = sendBatchOnlyPaused;
}

if (typeof module !== 'undefined') {
  module.exports = {
    sendBatchCreate,
    sendBatchOnAgreed,
    sendBatchOnChecking,
    sendBatchOnProgress,
    sendBatchOnWriteFinished,
    sendBatchOnDone,
    sendBatchStop,
    sendBatchCancelItem,
    sendCancelledText,
    SEND_CANCELLED_UNSTARTED,
    sendBatchAfterHold,
    sendBatchHolding,
    SEND_HOLD_EXPIRED,
    SEND_NOT_STARTED_AFTER_DROP,
    sendBatchSettled,
    sendBatchNext,
    sendBatchSummary,
    suffixedName,
    sendBatchOnStarted,
    sendNameKey,
    SEND_WINDOW,
    SEND_AWAITING_MAX,
    sendBatchMoveQueued,
    sendBatchCanMove,
    sendBatchCanPause,
    sendBatchPauseItem,
    sendBatchResumeItem,
    sendPausedText,
    sendResumeNote,
    sendBatchOnlyPaused,
  };
}
