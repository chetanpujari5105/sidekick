/**
 * Roadmap row 6: **one list of what is moving and what is waiting** — files this Mac is sending to
 * the phone and files it is copying from it — with a Cancel on every row that can be cancelled.
 *
 * This is the projection only. The Files pane holds the facts — the send batch (`sendBatch.ts`), its
 * own copies in flight and the paused block pulls the main process keeps — and draws what this
 * returns. Each row's words come from the pane's existing status lines (`sendItemStatus`,
 * `pullProgressText`, `pausedSentence`), so the list cannot describe a file differently from the
 * card beside it.
 *
 * ### What is on it, and what is not
 *
 *  - Every send not yet settled, and every copy in flight or paused.
 *  - **A file a cancel ended**, with what happened to it — cancelled, or *already finished* when the
 *    cancel came too late. A person who pressed Cancel is owed the answer, and the row would
 *    otherwise vanish the moment it ended. Files that finished without anyone touching them leave
 *    the list: it is a queue, not a history (the Activity pane is the history).
 *  - **Reorder of waiting sends only** (B10, B1). The order shown is the order the batch will run
 *    them in, and a send that has not started can be moved up or down past other waiting sends — never
 *    ahead of one that has started. The rule is the reducer's (`sendBatchCanMove`); this only asks it.
 *  - **Pause and resume for sends** (B10, B2): a send the phone is receiving, or one still waiting,
 *    can be paused, and a paused send resumed. The rule is the reducer's (`sendBatchCanPause`).
 *  - **Pause for a block copy** (`fs.blocks`), the same stop as the detail card's Pause. A paused copy
 *    is listed with the Cancel it already had; it resumes by being copied again, from its own card. An
 *    old-path copy offers no Pause: it cannot resume (defect 151).
 *
 * ### When Cancel is offered
 *
 * Only where a cancel can name its target: a send at any unsettled phase (a queued one is cancelled
 * here, one in flight is cancelled on the phone by its `transferId`, one still being checked has its
 * hash abandoned), a copy **once the phone has agreed it** (before that there is no `transferId` to
 * name), and a paused copy. A row whose cancel has been asked for says so and offers no second one.
 *
 * B10, B3: Photos' Save to Mac and phone→Mac shares are listed too, read-only, each labelled with its
 * pane ([TransferOrigin]); their words come from that pane.
 *
 * Module-free: the renderer loads it as a classic script (defect 94).
 */

type TransferDirection = 'to-phone' | 'to-mac';
type TransferRowState = 'moving' | 'cancelling' | 'held' | 'waiting' | 'paused' | 'ended';
type TransferCancel = 'send' | 'copy' | 'paused';
/** B10, B3: which pane a row belongs to. Only `files` rows can be acted on from this list. */
type TransferOrigin = 'files' | 'photos' | 'share';

interface TransferRow {
  /** Stable across redraws, and distinct across the two directions. */
  key: string;
  direction: TransferDirection;
  origin: TransferOrigin;
  name: string;
  state: TransferRowState;
  text: string;
  tone: string;
  /** The far end's count, when there is one. Never an indeterminate bar. */
  bar: { value: number; max: number } | null;
  cancel: TransferCancel | null;
  /** The Cancel button's accessible name: which file, and what cancelling does to it. */
  cancelLabel: string;
  /** What [cancel] acts on: the send's local path, or the copy's pull key. */
  target: string;
  /**
   * B10, B1: Move up / Move down for a **waiting** send, drawn from the reducer's own
   * `sendBatchCanMove`; null on every other row. `up` / `down` say whether a press would move it.
   */
  move: TransferMove | null;
  /**
   * B10, B2: Pause on a send that can pause (the reducer's `sendBatchCanPause`), Resume on a paused
   * send; null on every other row, and on a send whose pause has been asked and not yet answered.
   */
  pause: { action: 'pause' | 'resume'; label: string } | null;
}

interface TransferMove {
  up: boolean;
  down: boolean;
  upLabel: string;
  downLabel: string;
}

interface TransferQueueInput {
  /** The send batch's items, in the order the batch runs them; empty with no batch. */
  sends: ReadonlyArray<{
    source: string;
    name: string;
    size: number;
    phase: string;
    delivered: number;
    cancelRequested?: boolean;
    /** B2. */
    transferId?: string | null;
    pauseRequested?: boolean;
    pauseLate?: boolean;
  }>;
  /** The pane's own status line for a send item. */
  sendStatus: (item: never) => { text: string; tone: string };
  copies: ReadonlyArray<{
    key: string;
    name: string;
    transferId: string | null;
    cancelRequested: boolean;
    text: string;
    bar: { value: number; max: number } | null;
    /** B2: a block pull (`fs.blocks`), which keeps what arrived and can resume; the old path cannot. */
    pausable?: boolean;
    /** B2: Pause was pressed and the pull has not ended yet. */
    pauseRequested?: boolean;
  }>;
  paused: ReadonlyArray<{ key: string; name: string; text: string }>;
  /** Copies a cancel from this list ended, oldest first, with their outcome. */
  ended: ReadonlyArray<{ key: string; name: string; text: string; tone: string }>;
  /** B1: the send batch's `sendBatchCanMove`, bound to the current batch. Absent → no row moves. */
  canMove?: (source: string, delta: -1 | 1) => boolean;
  /** B2: the send batch's `sendBatchCanPause`, bound to the current batch. Absent → no row offers Pause. */
  canPause?: (source: string) => boolean;
  /**
   * B10, B3: transfers other panes run — Photos' Save to Mac and phone→Mac shares — as read-only rows.
   * Their words are their own pane's; `waiting` is a share still waiting for a decision or its turn.
   */
  others?: ReadonlyArray<{
    key: string;
    origin: 'photos' | 'share';
    name: string;
    waiting: boolean;
    text: string;
    tone: string;
    bar: { value: number; max: number } | null;
  }>;
}

const TRANSFERS_EMPTY = 'Nothing is being sent or copied.';

const TRANSFER_STATE_ORDER: Record<TransferRowState, number> = {
  moving: 0,
  cancelling: 0,
  held: 1,
  waiting: 2,
  paused: 3,
  ended: 4,
};

function transferQueueRows(input: TransferQueueInput): { rows: TransferRow[]; empty: string | null; endedCount: number } {
  const rows: TransferRow[] = [];

  for (const item of input.sends) {
    const settled = item.phase === 'arrived' || item.phase === 'failed' || item.phase === 'cancelled';
    // A settled file stays only if the person cancelled it — or paused it too late (B2): its outcome
    // is the answer they are owed.
    if (settled && !item.cancelRequested && !item.pauseLate) continue;
    const state: TransferRowState = settled
      ? 'ended'
      : item.cancelRequested
      ? 'cancelling'
      : item.phase === 'paused'
      ? 'paused'
      : item.phase === 'queued'
      ? 'waiting'
      : item.phase === 'waiting'
      ? 'held'
      : 'moving';
    const status = input.sendStatus(item as never);
    rows.push({
      key: `send:${item.source}`,
      direction: 'to-phone',
      origin: 'files',
      name: item.name,
      state,
      text: status.text,
      tone: status.tone,
      bar:
        (item.phase === 'sending' || item.phase === 'confirming') && item.size > 0
          ? { value: Math.min(item.delivered, item.size), max: item.size }
          : null,
      cancel: state === 'ended' || state === 'cancelling' ? null : 'send',
      cancelLabel:
        state === 'waiting' || (state === 'paused' && !item.transferId)
          ? `Cancel sending ${item.name}; it has not started, so nothing reaches the phone`
          : state === 'paused'
          ? `Cancel sending ${item.name}; what reached the phone stays there as an unfinished copy`
          : `Cancel sending ${item.name}; what already reached the phone is kept there as an unfinished copy`,
      target: item.source,
      move:
        state === 'waiting' && input.canMove
          ? {
              up: input.canMove(item.source, -1),
              down: input.canMove(item.source, 1),
              upLabel: `Move ${item.name} up; it will be sent sooner`,
              downLabel: `Move ${item.name} down; it will be sent later`,
            }
          : null,
      pause:
        state === 'paused'
          ? {
              action: 'resume',
              label: item.transferId
                ? `Resume sending ${item.name}; it continues from what the phone kept, if it still has it`
                : `Resume ${item.name}; it goes back in the queue`,
            }
          : (state === 'moving' || state === 'waiting') && input.canPause?.(item.source)
          ? {
              action: 'pause',
              label:
                state === 'waiting'
                  ? `Pause ${item.name}; it will not start until you resume it`
                  : `Pause sending ${item.name}; what has reached the phone is kept there`,
            }
          : null,
    });
  }

  for (const copy of input.copies) {
    rows.push({
      key: `copy:${copy.key}`,
      direction: 'to-mac',
      origin: 'files',
      name: copy.name,
      state: copy.cancelRequested ? 'cancelling' : 'moving',
      text: copy.cancelRequested ? 'Cancelling…' : copy.pauseRequested ? 'Pausing…' : copy.text,
      tone: 'live',
      bar: copy.bar,
      cancel: copy.transferId !== null && !copy.cancelRequested ? 'copy' : null,
      cancelLabel: `Cancel copying ${copy.name}; the part received on this Mac is deleted`,
      target: copy.key,
      move: null,
      pause:
        copy.pausable && copy.transferId !== null && !copy.cancelRequested && !copy.pauseRequested
          ? { action: 'pause', label: `Pause copying ${copy.name}; what has arrived is kept, and copying it again resumes it` }
          : null,
    });
  }

  for (const paused of input.paused) {
    rows.push({
      key: `copy:${paused.key}`,
      direction: 'to-mac',
      origin: 'files',
      name: paused.name,
      state: 'paused',
      text: paused.text,
      tone: 'neutral',
      bar: null,
      cancel: 'paused',
      cancelLabel: `Cancel the paused copy of ${paused.name}; the part received on this Mac is deleted`,
      target: paused.key,
      move: null,
      pause: null,
    });
  }

  for (const ended of input.ended) {
    rows.push({
      key: `ended:${ended.key}`,
      direction: 'to-mac',
      origin: 'files',
      name: ended.name,
      state: 'ended',
      text: ended.text,
      tone: ended.tone,
      bar: null,
      cancel: null,
      cancelLabel: '',
      target: ended.key,
      move: null,
      pause: null,
    });
  }

  // B3: read-only. A Photos save has no cancel at all, and a share's lives in the receive window — the
  // one surface allowed to decide about an offer — so nothing here could act on either.
  for (const other of input.others ?? []) {
    rows.push({
      key: `${other.origin}:${other.key}`,
      direction: 'to-mac',
      origin: other.origin,
      name: other.name,
      state: other.waiting ? 'waiting' : 'moving',
      text: other.text,
      tone: other.tone,
      bar: other.bar,
      cancel: null,
      cancelLabel: '',
      target: other.key,
      move: null,
      pause: null,
    });
  }

  // Stable: within a state, the batch's own order, then copies, then paused, then ended.
  const ordered = rows
    .map((row, index) => ({ row, index }))
    .sort((a, b) => TRANSFER_STATE_ORDER[a.row.state] - TRANSFER_STATE_ORDER[b.row.state] || a.index - b.index)
    .map((x) => x.row);
  return {
    rows: ordered,
    empty: ordered.length === 0 ? TRANSFERS_EMPTY : null,
    endedCount: ordered.filter((r) => r.state === 'ended').length,
  };
}

{
  const g = globalThis as Record<string, unknown>;
  g.transferQueueRows = transferQueueRows;
  g.TRANSFERS_EMPTY = TRANSFERS_EMPTY;
}

if (typeof module !== 'undefined') {
  module.exports = { transferQueueRows, TRANSFERS_EMPTY };
}
