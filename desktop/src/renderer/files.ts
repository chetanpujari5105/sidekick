/**
 * The Files pane: the folders the phone has shared, and what is inside them.
 *
 * Built against the design canvas — a left rail of roots, a name/date/size table, and a 320px
 * detail card — with three of its elements deliberately absent because the wire cannot serve them.
 * Those are `docs/design-departures.md` rows **F1–F7**; read them before adding anything the
 * mockup shows and this does not.
 *
 * ### The state this pane exists to get right
 *
 * A pane showing no folders and a pane whose request failed are the same picture. Everything that
 * keeps them apart lives in `src/shared/filesRoots.ts` — a tagged union so they cannot both be true,
 * and four independent differences so no single mistake collapses them. This file **renders** that
 * decision and does not re-take it: there is no `if (roots.length === 0)` here, and there must not
 * be one, or the rule would have two homes and they would disagree.
 *
 * ### Sending to the phone is gated on the phone's own answer
 *
 * The drop tile and **Send to phone…** exist only while the roots ack says `push: true` —
 * `uploadAffordance(pushAvailable)` is the one condition — and only over a writable folder. Both
 * routes end on the same confirmation card, and the batch it starts is drawn from **the phone's**
 * `fs.transfer.progress` and `fs.transfer.done`, never from this Mac's write count
 * (`shared/sendBatch.ts`).
 *
 * Module-free like the other panes: the page is CSP-locked and loads plain scripts, so the pure
 * half hangs on `globalThis` and `filesRoots.test.ts` runs against it.
 */

interface FilesBridgeResult<T> {
  ok: boolean;
  data?: T;
  reason?: string;
  fixHint?: string;
  code?: string;
}

/** What a pull ends with, as the main process reports it (`FilesClient.pull`). */
type PullResult = {
    ok: boolean;
    path?: string;
    bytes?: number;
    /** Row 9: the main process's own clock over the bulk transfer, which the finished line averages over. */
    elapsedMs?: number;
    verified?: boolean;
    verifiedBy?: 'prehash' | 'blocks';
    reason?: string;
    fixHint?: string;
    paused?: boolean;
    noSpace?: boolean;
    cancelled?: boolean;
    sourceChanged?: boolean;
    resumedFrom?: number;
    stoppedBy?: 'person' | 'interruption' | 'no-space';
    restarted?: { why: string };
  };

interface FilesBridge {
  fsRoots(): Promise<
    FilesBridgeResult<{ roots: FsRootRow[]; grantHint: string | null; push?: boolean }>
  >;
  fsList(options: {
    rootId: string;
    path?: string;
    limit?: number;
    afterName?: string;
    afterId?: string;
  }): Promise<FilesBridgeResult<{ entries: FsEntryRow[]; hasMore: boolean }>>;
  /**
   * One file to the phone, collision-safe: a name already there is offered again as `name (2)`, and
   * `sentAs` is the name the phone took. Nothing on this Mac asks the phone to overwrite.
   */
  fsSend(options: {
    rootId: string;
    path: string;
    source: string;
  }): Promise<{ ok: boolean; reason?: string; code?: string; fixHint?: string; sentAs?: string; interrupted?: boolean }>;
  /** **Send to phone…**'s picker. Optional so a double without a picker still constructs. */
  fsPickSend?(): Promise<
    | { ok: true; data: { files: Array<{ source: string; name: string; size: number }>; skipped: number } }
    | { ok: false; reason?: string }
  >;
  fsCancel?(options: { transferId: string }): Promise<{ ok: boolean; reason?: string }>;
  /** Stop a file this Mac is still hashing before its first byte. Optional for doubles. */
  fsSendAbort?(options: { source: string }): Promise<{ aborted: boolean }>;
  /** Defect 132 — the supported way to get a dropped file's path. */
  pathForFile?(file: File): string;
  /**
   * S4: a drop is confirmed in the main process's **native** sheet, which names every file; only its
   * **Send** lets `fsSend` read them. Optional for doubles — without it a drop sends nothing.
   */
  fsConfirmDrop?(paths: string[]): Promise<
    | { ok: true; data: { files: Array<{ source: string; name: string; size: number }>; skipped: number } }
    | { ok: false; reason?: string }
  >;
  fsPull(options: {
    rootId: string;
    id: string;
    name: string;
    size: number;
  }): Promise<PullResult>;
  fsPullStop?(options: { transferId: string; how: 'pause' | 'cancel' }): Promise<{ stopped: boolean }>;
  fsPausedPulls?(): Promise<Array<{ rootId: string; id: string; name: string; size: number; verifiedBytes: number; updatedAtMs: number }>>;
  /** Defect 249: for each remembered copy, whether a regular file of the phone file's size is still at its path. */
  fsLocalPresent?(copies: Array<{ path: string; size: number }>): Promise<boolean[]>;
  fsCancelPaused?(options: { rootId: string; id: string }): Promise<{ removed: boolean; partial?: string }>;
  /** Synchronous by necessity — see the preload comment. Nothing may be awaited before it. */
  fsDrag(paths: string[]): void;

  /**
   * Thumbnails for `fs.*` ids, batched in the main process at the phone's cap of 32.
   *
   * Separate from the photo browser's because `fs.*` and `media.*` are disjoint id spaces: asking
   * `media.thumb` for a SAF document id answers `ok: true` with zero entries. That is the whole
   * reason `fs.thumb` exists.
   */
  fsThumbs(options: {
    rootId: string;
    ids: string[];
    maxEdge?: number;
  }): Promise<{ ok: boolean; entries?: [string, string][]; reason?: string; code?: string }>;
}

/** One page. The phone caps at 500; 200 is its own default and fills the table several times. */
const FILES_PAGE = 200;

class FilesView {
  private fetch: FilesFetch = { kind: 'idle' };
  private roots: FsRootRow[] = [];
  private grantHint: string | null = null;
  private selectedRoot: string | null = null;

  private path = '';
  private entries: FsEntryRow[] = [];
  private hasMore = false;
  private loading = false;
  private listFailure: { reason: string; code: string | null } | null = null;

  /**
   * The row the detail card describes — the last one clicked, and the anchor a shift-click extends
   * from. Never a directory's stand-in: it is whatever was clicked, and the card reads it directly.
   */
  private selected: FsEntryRow | null = null;

  /**
   * Every selected row's id, `selected` included.
   *
   * A `Set` rather than an array because the only questions asked of it are membership and size,
   * and because a row appearing twice in a multi-file drag would hand Finder a duplicate.
   */
  private selectedIds = new Set<string>();

  /** Where a shift-click measures from. Moves on a plain or ⌘ click, not on a shift-click. */
  private selectionAnchorId: string | null = null;

  /** True when the phone advertises `files`. False draws M5 with the phone's own sentence. */
  private advertised = false;
  private unavailableReason: string | null = null;

  /**
   * Whether the phone will receive files — **the phone's own answer, from the roots ack.**
   *
   * Not a constant and not a guess. A phone built before push shipped omits the field, and an
   * absent field is read as `false`: the drop target must never appear over a phone that would
   * answer `FEATURE_UNAVAILABLE`. This is the one condition; the tile, the banner and the
   * `uploadAffordance` check all read it.
   */
  private pushAvailable = false;

  /**
   * `pushAvailable` as a three-way answer for Overview's **Send files**: `null` until a roots ack
   * has said anything, so a pane that has never been opened is not read as a phone that said no.
   */
  private pushAnswered: boolean | null = null;

  /** Told whether this pane can take a send now, for Overview's **Send files**. Called on change. */
  onSendStateChanged: ((state: { push: boolean | null; sending: boolean }) => void) | null = null;
  private lastSendState = '';

  /** A root kind the next [refresh] opens instead of its usual first pick — set by [sendToReceivedFiles]. */
  private preferKind: string | null = null;

  /**
   * Files chosen and not yet confirmed. **Nothing moves until Send is pressed** — the card names the
   * phone, the folder, the count and the total first, for a drop and for the picker alike.
   */
  private pendingSend: Array<{ source: string; name: string; size: number }> | null = null;

  /** Files that could not be offered at all (no path on disk, unreadable), counted for the card. */
  private pendingSkipped = 0;

  /**
   * The batch in flight, or the last one until it is dismissed. Its numbers are **the phone's** —
   * `fs.transfer.progress` bytes and the `fs.transfer.done` verdict — see `shared/sendBatch.ts`.
   */
  private batch: SendBatch | null = null;

  /** Where the batch is going, captured at Send, so navigating mid-batch cannot re-aim it. */
  private batchTarget: { rootId: string; path: string } | null = null;

  /** The phone's name, from the connection status, for the confirmation and the headline. */
  private phoneName = 'your phone';

  /*
   * Feature D: how the loaded entries are shown. `visibleEntries` (shared/filesListing.ts) owns the
   * rule; these are its inputs. View and sort persist per viewer; the filter belongs to one folder
   * and is cleared when the folder changes.
   */
  private viewMode: FilesViewMode = readPref('sidekick.files.view', ['list', 'grid'], 'list');
  private sortKey: FilesSortKey = readPref('sidekick.files.sort', ['name', 'date', 'size', 'type'], 'name');
  private sortDir: FilesSortDir = readPref('sidekick.files.dir', ['asc', 'desc'], 'asc');
  private query = '';
  private queryTimer: ReturnType<typeof setTimeout> | null = null;
  private toolbar: {
    search: HTMLInputElement;
    sort: HTMLSelectElement;
    dir: HTMLButtonElement;
    list: HTMLButtonElement;
    grid: HTMLButtonElement;
    send: HTMLButtonElement;
    group: HTMLElement;
  } | null = null;

  /** The entries as drawn: filtered and sorted. Never reorders [entries], which is the pager's. */
  private displayed(): FsEntryRow[] {
    return visibleEntries(this.entries, { query: this.query, sort: this.sortKey, dir: this.sortDir });
  }

  /**
   * Entry id → where that file now sits on this Mac.
   *
   * **Finder will not take a promise of a file, only a file.** `webContents.startDrag` needs a path
   * that exists at the instant the drag begins, and a `dragstart` handler cannot await a copy over
   * the network — the gesture is over long before the bytes are. So a row becomes draggable *after*
   * it has been copied, and a drag of an uncopied row starts the copy and says so.
   *
   * That is the platform's ordering rather than a limitation of this pane, and it is stated to the
   * user in one sentence instead of being hidden behind a spinner that cannot finish in time.
   */
  /**
   * Local copies and pulls in flight, both by [pullKey] — root **and** id (defect 164). An id is only
   * meaningful inside its root, and keying by id alone let a pull in one folder mark a same-id file in
   * another as copying, and a pull finishing after navigation clear the wrong key.
   */
  private localCopies = new Map<string, string>();

  /** Ids currently being copied, so a second drag on the same row does not start a second transfer. */
  private copying = new Set<string>();

  /**
   * The names of the files this Mac is pushing right now — up to `SEND_WINDOW` of one batch, each its
   * own `transferId` and its own bulk connection. Empty when none.
   */
  private pushing = new Map<string, string>();

  /**
   * Told what this pane is doing, so the status island can say it while it is happening.
   *
   * A transfer is the one thing on this Mac that is *in flight* rather than instantaneous, which is
   * what qualifies it for the island under the current-state rule. Reported from the same two
   * places that already track it — [copying] and [pushing] — rather than from a third count, so the
   * island cannot claim a transfer the pane is not running.
   */
  onWorkChanged: ((work: { verb: string; subject: string } | null) => void) | null = null;

  /**
   * The one place that turns the two in-flight sets into a sentence, called from every edge of
   * both. A pull and a push cannot overlap in practice — a drop and a drag are two gestures — but
   * if they ever do, the count is honest rather than the pane picking a favourite.
   */
  private reportWork(): void {
    const total = this.copying.size + this.pushing.size;
    if (total === 0) {
      this.onWorkChanged?.(null);
      return;
    }
    if (total > 1) {
      this.onWorkChanged?.({ verb: 'Transferring', subject: `${total} files` });
      return;
    }
    if (this.pushing.size > 0) {
      this.onWorkChanged?.({ verb: 'Sending', subject: [...this.pushing.values()][0]! });
      return;
    }
    this.onWorkChanged?.({ verb: 'Copying', subject: this.copyingName ?? 'a file' });
  }

  /** The name behind the single id in [copying], kept so [reportWork] has something to say. */
  private copyingName: string | null = null;

  /**
   * Row 6: every copy this pane knows is in flight, by [pullKey] → its name — a copy this pane started
   * and one the main process resumed by itself after a reconnect (announced by `fs-pull-agreed`).
   */
  private readonly copyNames = new Map<string, string>();
  /** Row 6: copies the person cancelled from the transfer list whose outcome has not arrived yet. */
  private readonly copyCancels = new Set<string>();
  /**
   * B10, B3: transfers other panes run, by pane — Photos' Save to Mac, phone→Mac shares — as the
   * read-only rows each pane publishes ([setOtherTransfers]).
   */
  private readonly otherTransfers = new Map<'photos' | 'share', NonNullable<Parameters<typeof transferQueueRows>[0]['others']>>();
  /** B10, B2: block copies the person paused from the transfer list whose pull has not ended yet. */
  private readonly copyPauses = new Set<string>();
  /** Row 6: copies a cancel from the list ended, by [pullKey] → what happened, until Clear. */
  private readonly copyEnded = new Map<string, { name: string; text: string; tone: string }>();
  /** Row 6: cancelled sends the person cleared from the list; they stay on the batch card until Done. */
  private readonly clearedSends = new Set<string>();

  /** What the last copy said. The pull's own sentence, including the phone's refusal. */
  /** [localPath]: the copy a success put on this Mac, so a check that finds it gone retires its sentence (249). */
  private lastPull: { ok: boolean; text: string; localPath?: string } | null = null;

  constructor(
    private readonly bridge: FilesBridge,
    private readonly banner: HTMLElement,
    private readonly rail: HTMLElement,
    private readonly hintEl: HTMLElement,
    private readonly wallEl: HTMLElement,
    private readonly crumbs: HTMLElement,
    private readonly stateEl: HTMLElement,
    private readonly table: HTMLElement,
    private readonly footer: HTMLElement,
    private readonly drop: HTMLElement,
    private readonly detail: HTMLElement,
    /** The listing's toolbar. Optional so the view test's eleven-element mount still constructs. */
    private readonly tools: HTMLElement | null = null,
    /** Row 6: the transfer list in the rail. Optional for the same reason. */
    private readonly transfersEl: HTMLElement | null = null,
  ) {
    // The drop target. Registered once and *shown* conditionally, rather than wired up when push
    // appears: a listener added later is a listener that can be added twice, and this pane already
    // learned what two callers do to one state machine.
    for (const type of ['dragover', 'dragenter'] as const) {
      this.drop.addEventListener(type, (event) => {
        if (!this.pushAvailable) return;
        event.preventDefault();
        this.drop.classList.add('is-over');
      });
    }
    this.drop.addEventListener('dragleave', () => this.drop.classList.remove('is-over'));
    this.drop.addEventListener('drop', (event) => {
      event.preventDefault();
      this.drop.classList.remove('is-over');
      if (!this.pushAvailable) return;
      const files = Array.from((event as DragEvent).dataTransfer?.files ?? []);
      void this.offerDropped(files);
    });

    this.table.addEventListener('scroll', () => {
      // The third condition is the one whose absence made the Photos grid load forever: a table
      // shorter than its own viewport satisfies "near the bottom" permanently.
      if (!this.hasMore || this.loading) return;
      if (this.table.scrollHeight <= this.table.clientHeight) return;
      if (this.table.scrollTop + this.table.clientHeight >= this.table.scrollHeight - 300) {
        void this.loadMore();
      }
    });
  }

  /** Called whenever the phone's capability set changes. Redraws; never refetches on its own. */
  setAdvertised(advertised: boolean, reason: string | null): void {
    if (this.advertised === advertised && this.unavailableReason === reason) return;
    this.advertised = advertised;
    this.unavailableReason = reason;
    if (!advertised) {
      this.fetch = {
        kind: 'unavailable',
        // The phone's sentence, verbatim. It knows which grant is missing; this side does not.
        reason: reason ?? 'This phone is not offering the Files feature right now.',
      };
    } else if (this.fetch.kind === 'unavailable') {
      this.fetch = { kind: 'idle' };
      void this.refresh();
      return;
    }
    this.render();
  }

  /**
   * Loads the roots, then opens the first one. Safe to call again; this is what Retry calls.
   *
   * ### Serialised, because two things legitimately ask for it at once
   *
   * The route opening and the capability arriving are both correct reasons to refresh, and on a
   * cold start they happen within a frame of each other. The first version let both run: one
   * fetched the roots and listed 28 entries, the second reset the listing underneath it and its own
   * `fs.list` then timed out, and **the pane settled on an empty table with no error** — the exact
   * confusion this pane exists to prevent, arriving through the back door. Concurrency, not copy.
   *
   * A second caller joins the run in flight rather than starting another.
   */
  private inFlight: Promise<void> | null = null;

  async refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.runRefresh().finally(() => {
      this.inFlight = null;
    });
    return this.inFlight;
  }

  private async runRefresh(): Promise<void> {
    if (!this.advertised) {
      this.render();
      return;
    }
    this.fetch = { kind: 'loading' };
    this.render();
    const result = await this.bridge.fsRoots();
    if (!result.ok) {
      this.fetch = {
        kind: 'failed',
        reason: result.reason ?? 'The phone did not answer.',
        code: result.code ?? null,
        ...(result.fixHint ? { fixHint: result.fixHint } : {}),
      };
      this.roots = [];
      this.render();
      return;
    }
    this.roots = result.data?.roots ?? [];
    this.grantHint = result.data?.grantHint ?? null;
    this.pushAvailable = pushOffered(result.data?.push);
    this.pushAnswered = this.pushAvailable;
    this.fetch = { kind: 'ready', roots: this.roots, grantHint: this.grantHint };
    const preferred = this.preferKind === null ? undefined : this.roots.find((r) => r.kind === this.preferKind);
    this.preferKind = null;
    if (preferred) {
      // Asked for by name (Overview's Send files): the one folder that is wanted is the only one listed.
      this.selectedRoot = preferred.rootId;
    } else if (this.selectedRoot === null || !this.roots.some((r) => r.rootId === this.selectedRoot)) {
      // Prefer a granted tree over the app-private root: `ConnectSuite`'s own folder is always
      // present and is almost never what someone opened this pane to look at.
      this.selectedRoot = (this.roots.find((r) => r.kind === 'tree') ?? this.roots[0])?.rootId
        ?? null;
    }
    this.render();
    await this.openPath('');
  }

  private lastAskedAtMs: number | null = null;
  private revalidating: Promise<void> | null = null;

  /**
   * The pane was returned to — routed to, the window refocused or shown, or the link came back.
   *
   * Before 2026-10-10 a return ran [refresh], which reopened the **top of the root** and emptied the
   * table first: someone three folders deep came back to the top, and a big folder cost its whole
   * listing again (DCIM/Camera: 11.4 s on the phone when its snapshot had expired). Now a return
   * keeps the folder on screen and asks the phone for its first page, merged on top of what is
   * shown (`shared/returnRefresh.ts`). The first visit, and any state that is not a loaded listing,
   * is still a full [refresh].
   */
  async onReturn(trigger: ReturnTrigger, nowMs = Date.now()): Promise<void> {
    const inFlight = this.inFlight !== null || this.revalidating !== null || this.loading;
    if (!shouldRefreshOnReturn({ trigger, nowMs, lastAskedAtMs: this.lastAskedAtMs, inFlight })) return;
    this.lastAskedAtMs = nowMs;
    if (!this.advertised || this.fetch.kind !== 'ready' || this.selectedRoot === null || this.listFailure) {
      await this.refresh();
      return;
    }
    this.revalidating = this.revalidate().finally(() => {
      this.revalidating = null;
    });
    await this.revalidating;
  }

  private async revalidate(): Promise<void> {
    const gen = this.listGen;
    const rootId = this.selectedRoot;
    const path = this.path;
    if (rootId === null) return;
    const roots = await this.bridge.fsRoots();
    if (gen !== this.listGen) return;
    if (!roots.ok) return; // a background check that failed leaves the screen alone
    this.roots = roots.data?.roots ?? [];
    this.grantHint = roots.data?.grantHint ?? null;
    this.pushAvailable = pushOffered(roots.data?.push);
    this.pushAnswered = this.pushAvailable;
    this.fetch = { kind: 'ready', roots: this.roots, grantHint: this.grantHint };
    if (!this.roots.some((r) => r.rootId === rootId)) {
      // The folder's root is gone (a grant removed on the phone): the full path picks another.
      this.selectedRoot = null;
      await this.refresh();
      return;
    }
    this.render();
    await this.revalidateListing(gen, rootId, path);
  }

  /** The listing half of a return: this folder's first page, merged into what is shown. */
  private async revalidateListing(gen: number, rootId: string, path: string): Promise<void> {
    const listed = await this.bridge.fsList({ rootId, path, limit: FILES_PAGE });
    if (gen !== this.listGen) return;
    if (!listed.ok) {
      if (listed.code === 'NOT_FOUND') {
        if (this.openedKey !== null) this.folderCache.delete(this.openedKey);
        this.listFailure = { reason: listed.reason ?? 'That folder is no longer on the phone.', code: listed.code };
        this.render();
      }
      return;
    }
    const page = listed.data ?? { entries: [], hasMore: false };
    const merge = mergeFirstPage(this.entries, page.entries, page.hasMore, (e) => e.id);
    if (merge.reset) {
      // Forgotten first, or the reopen would draw this same remembered copy and come back here.
      if (this.openedKey !== null) this.folderCache.delete(this.openedKey);
      await this.openPath(path);
      return;
    }
    if (merge.added === 0 && merge.removed === 0) {
      this.remember();
      return;
    }
    this.entries = merge.items;
    if (!page.hasMore) this.hasMore = false;
    this.remember();
    const present = new Set(this.entries.map((e) => e.id));
    if (this.selected && !present.has(this.selected.id)) this.selected = null;
    for (const id of [...this.selectedIds]) if (!present.has(id)) this.selectedIds.delete(id);
    this.render();
  }

  /**
   * The one row or tile that carries `tabindex=0` — the listing's single tab stop (a roving
   * tabindex), so Tab reaches the list once rather than stopping on every file. Follows the last
   * clicked or keyed entry; the first drawn entry when there is none.
   */
  private focusId: string | null = null;

  /** The folder last opened, as root + path — the filter belongs to exactly this. */
  private openedKey: string | null = null;

  private async openPath(path: string): Promise<void> {
    // The filter is for the folder on screen; carrying it into another would hide that folder's
    // files behind a word typed about a different one. Keyed by root **and** path: every root's top
    // level is path '', so a path-only check kept "multi" typed in Received files as the filter over
    // Documents (found in the D review, live).
    const key = `${this.selectedRoot ?? ''}\u0000${path}`;
    if (key !== this.openedKey) this.query = '';
    this.openedKey = key;
    this.path = path;
    // Defect 208: a new folder supersedes any listing still in flight — its page is dropped when it
    // lands, and this folder's own listing starts now rather than waiting behind it.
    this.listGen += 1;
    this.loading = false;
    this.entries = [];
    this.hasMore = false;
    this.listFailure = null;
    this.selected = null;
    this.selectedIds.clear();
    this.selectionAnchorId = null;
    // Both caches are per-folder: ids are only meaningful inside a root, and holding them across a
    // navigation is how a stale picture ends up beside a new name.
    this.thumbCache.clear();
    this.thumbAsked.clear();
    const remembered = this.selectedRoot !== null ? this.folderCache.get(key) : undefined;
    if (remembered && this.selectedRoot !== null) {
      // Drawn at once, then asked again behind it: re-opening DCIM/Camera after the phone's own
      // 30 s snapshot has expired costs the phone 11.4 s (measured 2026-10-10), and the person has
      // already seen this folder — showing it while the phone re-reads is the honest middle.
      this.entries = remembered.entries.slice();
      this.hasMore = remembered.hasMore;
      this.render();
      await this.revalidateListing(this.listGen, this.selectedRoot, path);
      return;
    }
    await this.loadMore();
  }

  /**
   * Listings this pane has shown, by root + path, most recent last. Six: a person browsing moves
   * between a handful of folders, and each holds at most the pages they scrolled through.
   */
  private readonly folderCache = new Map<string, { entries: FsEntryRow[]; hasMore: boolean }>();
  private static readonly FOLDER_CACHE_MAX = 6;

  /** Keeps the listing on screen as the remembered copy of its folder. */
  private remember(): void {
    if (this.openedKey === null || this.listFailure) return;
    this.folderCache.delete(this.openedKey);
    this.folderCache.set(this.openedKey, { entries: this.entries.slice(), hasMore: this.hasMore });
    while (this.folderCache.size > FilesView.FOLDER_CACHE_MAX) {
      this.folderCache.delete(this.folderCache.keys().next().value!);
    }
  }

  /**
   * Which listing is current. Bumped by every `openPath`; a page that lands for an older value belongs
   * to a folder no longer on screen (defect 208: appended to the new root's list, it made the grid ask
   * the new root about the old root's ids, and the new root was never listed).
   */
  private listGen = 0;

  private async loadMore(): Promise<void> {
    if (this.loading || this.selectedRoot === null) return;
    if (this.entries.length > 0 && !this.hasMore) return;
    const gen = this.listGen;
    this.loading = true;
    this.render();
    // The cursor is the last entry received, echoed back untouched — never rebuilt from a name we
    // formatted, which is how a boundary starts skipping a tie group.
    const last = this.entries[this.entries.length - 1];
    try {
      const result = await this.bridge.fsList({
        rootId: this.selectedRoot,
        path: this.path,
        limit: FILES_PAGE,
        ...(last ? { afterName: last.name, afterId: last.id } : {}),
      });
      if (gen !== this.listGen) return;
      if (!result.ok) {
        this.listFailure = {
          reason: result.reason ?? 'The phone did not answer.',
          code: result.code ?? null,
        };
        return;
      }
      const page = result.data ?? { entries: [], hasMore: false };
      const known = new Set(this.entries.map((e) => e.id));
      this.entries = this.entries.concat(page.entries.filter((e) => !known.has(e.id)));
      this.hasMore = page.hasMore;
      this.remember();
    } finally {
      // A superseded listing leaves the flag and the screen to the one that replaced it.
      if (gen === this.listGen) {
        this.loading = false;
        this.render();
      }
    }
  }

  /** Called by the renderer whenever the connection status names the phone. */
  setPhoneName(name: string | null | undefined): void {
    const next = name && name.trim() ? name.trim() : 'your phone';
    if (next === this.phoneName) return;
    this.phoneName = next;
    // A (re)connected phone is when a paused pull may have become resumable, or been resumed for us.
    void this.refreshPaused();
    this.render();
  }

  /** `fs.blocks` pulls in flight on this pane, by [pullKey] → the `transferId` Pause and Cancel name. */
  private readonly pullIds = new Map<string, string>();
  /** Every pull in flight, block or not, by [pullKey] → its `transferId`: what its progress events carry. */
  private readonly pullTransfer = new Map<string, string>();
  /** The phone's latest `fs.transfer.progress` for a pull in flight, by [pullKey]. */
  private readonly pullProgress = new Map<string, PullProgress>();
  /** Paused block pulls this Mac keeps for the paired phone, by [pullKey]. */
  private paused = new Map<string, { name: string; size: number; verifiedBytes: number }>();

  /** A block pull was agreed (main's `fs-pull-agreed`): Pause and Cancel can now name it. */
  onPullAgreed(info: { transferId: string; rootId: string; id: string; name: string; resumedFrom: number; blocks: boolean }): void {
    const key = pullKey(info.rootId, info.id);
    // Every pull's progress is shown; only a block pull can be paused or cancelled from here.
    this.pullTransfer.set(key, info.transferId);
    this.copyNames.set(key, info.name);
    if (info.blocks) this.pullIds.set(key, info.transferId);
    this.render();
  }

  /** A pull the Mac resumed by itself after a reconnect has ended. */
  onPullFinished(info: { rootId: string; id: string; name: string; result: PullResult }): void {
    // Read before it is forgotten: whether this pull ever produced a speed decides what a finished
    // one says about it.
    const pace = this.pullProgress.get(pullKey(info.rootId, info.id))?.pace;
    this.noteCopyEnded(pullKey(info.rootId, info.id), info.name, info.result);
    this.forgetPull(pullKey(info.rootId, info.id));
    this.applyPullResult(info.rootId, info.id, info.name, info.result, pace);
    void this.refreshPaused();
    this.render();
  }

  private forgetPull(key: string): void {
    this.copyNames.delete(key);
    this.copyCancels.delete(key);
    this.copyPauses.delete(key);
    this.pullIds.delete(key);
    this.pullTransfer.delete(key);
    this.pullProgress.delete(key);
  }

  /** A progress event for a pull in flight: kept, and the detail redrawn if it shows that pull. */
  private onPullProgress(payload: Record<string, unknown>): boolean {
    const transferId = payload.transferId;
    const key = [...this.pullTransfer].find(([, id]) => id === transferId)?.[0];
    if (key === undefined) return false;
    if (typeof payload.bytes !== 'number' || typeof payload.total !== 'number') return true;
    const verifying = payload.phase === 'verifying';
    this.pullProgress.set(key, {
      bytes: payload.bytes,
      total: payload.total,
      verifying,
      // The phone's own speed, when this event carries one: it is the end reading the file.
      pace: paceAfterProgress(this.pullProgress.get(key)?.pace ?? PACE_NONE, {
        bytes: payload.bytes,
        total: payload.total,
        bytesPerSecond: payload.bytesPerSecond,
        verifying,
        // The arrival time, so a stall is measured by the same rule a send's is (defect 250).
        atMs: this.clock(),
      }),
    });
    // A tick redraws the detail only — the same budget as a send's progress (see [onTransferEvent]).
    if (this.selectedRoot !== null && key.startsWith(`${this.selectedRoot}\u0000`)) this.renderDetail();
    return true;
  }

  private async refreshPaused(): Promise<void> {
    if (!this.bridge.fsPausedPulls) return;
    const list = await this.bridge.fsPausedPulls().catch(() => null);
    if (!list) return;
    this.paused = new Map(list.map((p) => [pullKey(p.rootId, p.id), { name: p.name, size: p.size, verifiedBytes: p.verifiedBytes }]));
    this.render();
  }

  /** The key of [id] in the folder on screen; entries drawn are always the selected root's. */
  private keyFor(id: string): string | null {
    return this.selectedRoot === null ? null : pullKey(this.selectedRoot, id);
  }

  private localOf(id: string): string | undefined {
    const key = this.keyFor(id);
    // Not claimed while its path is being checked: *On this Mac* is drawn only after the check (defect 249).
    return key === null || this.localChecking.has(key) ? undefined : this.localCopies.get(key);
  }

  /** Remembered copies whose paths are being checked right now (defect 249). */
  private readonly localChecking = new Set<string>();

  /**
   * Defect 249: before a remembered copy is drawn as *On this Mac* or lets the prefetch skip it, its
   * path is checked — a regular file, of the phone file's size. One that is gone is forgotten here,
   * and the prefetch is asked again, so selecting it copies it as it would any file not on this Mac.
   * Until the answer, a prefetch that fires is refused by [copyToMac]'s own guard: the copy is still
   * remembered, so `localCopies.has` holds — the one place that decides it.
   * The memory is **not** cleared on reconnect: the file can be moved with the link up throughout.
   */
  private checkLocalCopies(entries: FsEntryRow[]): void {
    const check = this.bridge.fsLocalPresent;
    if (!check || this.selectedRoot === null) return;
    const rootId = this.selectedRoot;
    const asked = entries
      .map((e) => ({ key: pullKey(rootId, e.id), path: this.localCopies.get(pullKey(rootId, e.id)), size: e.size }))
      .filter((a): a is { key: string; path: string; size: number } => a.path !== undefined && !this.localChecking.has(a.key));
    if (asked.length === 0) return;
    for (const a of asked) this.localChecking.add(a.key);
    // Every caller drew the selection a moment ago, with the copy claimed; redrawn in the same task, so
    // the claim is never painted.
    this.render();
    void check
      .call(this.bridge, asked.map(({ path, size }) => ({ path, size })))
      // A check that could not run cannot establish the copy is here, so the pane claims less.
      .catch(() => asked.map(() => false))
      .then((present) => {
        let gone = 0;
        asked.forEach((a, i) => {
          this.localChecking.delete(a.key);
          if (present[i] === true || this.localCopies.get(a.key) !== a.path) return;
          this.localCopies.delete(a.key);
          if (this.lastPull?.localPath === a.path) this.lastPull = null;
          gone += 1;
        });
        this.render();
        if (gone > 0) this.prefetchSelection();
      });
  }

  private isCopying(id: string): boolean {
    const key = this.keyFor(id);
    return key !== null && this.copying.has(key);
  }

  /** One place a pull's outcome becomes the pane's state: the local copy, and the sentence. */
  private applyPullResult(
    rootId: string,
    id: string,
    name: string,
    result: PullResult,
    pace: TransferPace | undefined = this.pullProgress.get(pullKey(rootId, id))?.pace,
  ): void {
    // Only a success changes the local copy: a Copy again that fails, pauses or is cancelled leaves the
    // earlier, valid copy where it was (defect 163).
    if (result.ok && result.path) this.localCopies.set(pullKey(rootId, id), result.path);
    const ok = result.ok || result.paused === true || result.cancelled === true;
    const heldAtMs = this.clock();
    const text = (): string => pullOutcomeTextAt(name, result, this.clock() - heldAtMs, pace ?? PACE_NONE);
    const outcome = { ok, text: text(), localPath: result.ok ? result.path : undefined };
    this.lastPull = outcome;
    if (pullHoldApplies(result)) {
      // The hold's sentence is true for five seconds. When they are up, the same outcome is worded
      // as the interruption it has become — unless something newer has replaced it by then.
      this.schedule(() => {
        if (this.lastPull !== outcome) return;
        this.lastPull = { ok, text: text() };
        this.renderDetail();
      }, RECONNECT_HOLD_MS);
    }
  }

  /** The clock and the timer, as fields so `filesHold.test.ts` can drive both. */
  clock: () => number = () => Date.now();
  schedule: (run: () => void, afterMs: number) => unknown = (run, afterMs) => setTimeout(run, afterMs);

  /** The send batch's reconnect hold: one ticker while any file is held, none otherwise. */
  private holdTicking = false;
  private tickHold(): void {
    if (!this.batch || !sendBatchHolding(this.batch)) {
      this.holdTicking = false;
      return;
    }
    const next = sendBatchAfterHold(this.batch, this.advertised, this.clock());
    if (next !== this.batch) {
      this.batch = next;
      // A file put back in the queue starts again here; one that ran out of time has its verdict.
      this.pumpSend();
    }
    if (this.batch && sendBatchHolding(this.batch)) this.schedule(() => this.tickHold(), HOLD_TICK_MS);
    else this.holdTicking = false;
  }
  /**
   * While a batch is unsettled or a pull is being counted, the detail is redrawn once a second so a
   * stall reads as one (defects 233 and 250): a stall sends no events, so nothing else would redraw it.
   */
  private paceTicking = false;
  private watchPace(): void {
    if (this.paceTicking) return;
    this.paceTicking = true;
    const timer = this.schedule(() => {
      this.paceTicking = false;
      if ((this.batch && !sendBatchSettled(this.batch)) || this.pullProgress.size > 0) this.renderDetail();
    }, PACE_TICK_MS);
    // A redraw is never a reason to keep a process alive: Node's timer has `unref`, a page's does not.
    (timer as { unref?: () => void } | null)?.unref?.();
  }

  private watchHold(): void {
    if (this.holdTicking || !this.batch || !sendBatchHolding(this.batch)) return;
    this.holdTicking = true;
    this.schedule(() => this.tickHold(), HOLD_TICK_MS);
  }

  /** **Send to phone…** — the picker, then the same confirmation a drop gets. */
  async pickAndOffer(): Promise<void> {
    if (!this.bridge.fsPickSend || !this.canSendHere()) return;
    const picked = await this.bridge.fsPickSend();
    if (!picked.ok) return; // cancelled, or nothing chosen: nothing changes, nothing to say
    this.offer(picked.data.files, picked.data.skipped);
  }

  /**
   * Overview's **Send files** (2026-10-11): this pane's own [pickAndOffer] — the picker the person
   * chooses in (S4), the same confirmation card, the same batch, progress, cancel, resume and
   * verdict — aimed at **Received files** (`Download/ConnectSuite`), the destination that needs no
   * grant and is writable on every phone, because a button outside this pane has no open folder to
   * mean. The card names it before anything moves.
   *
   * A pane never opened is loaded with that root as its pick, so the picker is not held behind a
   * listing of some other folder. If the pane cannot send (failed, not offered, push refused),
   * [pickAndOffer] does nothing and the pane on screen says why.
   */
  async sendToReceivedFiles(): Promise<void> {
    if (this.fetch.kind !== 'ready') {
      this.preferKind = 'downloads';
      await this.refresh();
      this.preferKind = null;
    }
    const received = this.roots.find((r) => r.kind === 'downloads');
    if (received && (this.selectedRoot !== received.rootId || this.path !== '')) {
      this.selectedRoot = received.rootId;
      void this.openPath('');
    }
    await this.pickAndOffer();
  }

  /**
   * A drop becomes an offer, not a send.
   *
   * **Defect 132:** `file.path` does not exist in Electron ≥ 32, so every drop used to end in
   * *"could not be read from this drop"*. The path now comes from `webUtils` through the bridge. A
   * file with no path on disk — a drag out of a browser — is counted as skipped and named on the card
   * rather than sent as zero bytes.
   */
  private async offerDropped(files: File[]): Promise<void> {
    if (!files.length) return;
    const paths: string[] = [];
    let skipped = 0;
    for (const file of files) {
      const source = this.bridge.pathForFile?.(file) ?? '';
      if (!source) {
        skipped += 1;
        continue;
      }
      paths.push(source);
    }
    if (paths.length === 0) {
      this.offer([], skipped);
      return;
    }
    // S4: this page cannot vouch for a drop — the main process asks in a native sheet naming every
    // file, and that sheet is the confirmation. Cancel there: nothing changes and nothing is said.
    if (!this.bridge.fsConfirmDrop) return;
    const confirmed = await this.bridge.fsConfirmDrop(paths).catch(() => null);
    if (!confirmed) return;
    if (!confirmed.ok) {
      if (confirmed.reason && confirmed.reason !== 'cancelled' && confirmed.reason !== 'busy') {
        this.lastPull = { ok: false, text: confirmed.reason };
        this.render();
      }
      return;
    }
    this.offer(confirmed.data.files, skipped + confirmed.data.skipped);
    if (this.pendingSend && this.pendingSend.length > 0) await this.confirmSend();
  }

  private offer(files: Array<{ source: string; name: string; size: number }>, skipped: number): void {
    // One entry per path: the same file dropped twice is one send, never two copies on the phone.
    const unique = [...new Map(files.map((f) => [f.source, f])).values()];
    if (unique.length === 0 && skipped === 0) return;
    this.pendingSend = unique;
    this.pendingSkipped = skipped;
    this.render();
  }

  /** Tells Overview whether a send can start — on change only, since this runs on every render. */
  private reportSendState(): void {
    // Defect 267: a batch holding only paused files is not a send running — nothing moves until Resume.
    const sending = this.batch !== null && !sendBatchSettled(this.batch) && !sendBatchOnlyPaused(this.batch);
    const state = { push: this.pushAnswered, sending };
    const key = `${state.push}|${state.sending}`;
    if (key === this.lastSendState) return;
    this.lastSendState = key;
    this.onSendStateChanged?.(state);
  }

  /** Only a ready pane over a writable folder, on a phone that serves push, can be sent to. */
  private canSendHere(): boolean {
    if (!this.pushAvailable || this.fetch.kind !== 'ready' || this.selectedRoot === null) return false;
    const root = this.roots.find((r) => r.rootId === this.selectedRoot);
    return root?.writable === true;
  }

  private cancelOffer(): void {
    this.pendingSend = null;
    this.pendingSkipped = 0;
    this.render();
  }

  /**
   * Sends the confirmed files — **up to `SEND_WINDOW` at once**, each one `transferId`, one file, one
   * bulk connection, exactly as the protocol has it; a batch is this pump rather than a protocol
   * feature.
   *
   * The batch model decides what may start ([sendBatchNext]: the window, and a file whose name could
   * collide on the phone waiting for the earlier one's verdict) and what each item's state is; this
   * method only drives the bridge. Progress and the verdict arrive separately, as the phone's own
   * events, through [onPushAgreed] and [onTransferEvent] — and a finished write or a verdict can free
   * a slot, so both call [pumpSend].
   */
  private async confirmSend(): Promise<void> {
    const files = this.pendingSend;
    if (!files || files.length === 0 || this.selectedRoot === null) return;
    if (this.batch && !sendBatchSettled(this.batch)) return;
    this.pendingSend = null;
    this.pendingSkipped = 0;
    this.batchTarget = { rootId: this.selectedRoot, path: this.path };
    // Row 6: a cancelled file's partial is named by where it lives — the platform's hidden pending copy
    // in the Downloads root, `name.part` everywhere else.
    const partialsHidden = this.roots.find((r) => r.rootId === this.selectedRoot)?.kind === 'downloads';
    this.batch = sendBatchCreate(files, this.phoneName, this.crumbLabel(), partialsHidden);
    this.clearedSends.clear();
    this.render();
    await new Promise<void>((allStarted) => {
      this.sendDrained = allStarted;
      this.pumpSend();
    });
    // Show what landed. The listing is re-read from the phone, never patched from what we sent.
    if (this.batchTarget && this.selectedRoot === this.batchTarget.rootId && this.path === this.batchTarget.path) {
      await this.openPath(this.path);
    }
  }

  /** Resolves [confirmSend] once every file has its verdict, or Stop was pressed and nothing is writing. */
  private sendDrained: (() => void) | null = null;

  /** Starts every file the model allows now. Called after each edge that can free a slot. */
  private pumpSend(): void {
    const target = this.batchTarget;
    for (let next = this.batch ? sendBatchNext(this.batch) : null; next && this.batch && target; next = sendBatchNext(this.batch)) {
      const item = next;
      this.batch = sendBatchOnStarted(this.batch, item.source);
      const attempt = this.nextSendAttempt(item.source);
      this.pushing.set(item.source, item.name);
      this.reportWork();
      void this.bridge
        .fsSend({ rootId: target.rootId, path: target.path, source: item.source })
        .catch((error: unknown) => ({ ok: false, reason: String(error) }))
        .then((result: { ok: boolean; reason?: string; code?: string; interrupted?: boolean }) => {
          // B2: a paused attempt's write ending after Resume began a new one is about the old attempt
          // only. Applied, it would move the new one (`queued` → `confirming`). It still releases the
          // busy entry if the new attempt has not started, since nothing else will.
          if (this.sendAttempt.get(item.source) !== attempt) {
            const live = this.batch?.items.some(
              (i) => i.source === item.source && (i.phase === 'sending' || i.phase === 'confirming'),
            );
            if (!live) {
              this.pushing.delete(item.source);
              this.reportWork();
            }
            return;
          }
          this.pushing.delete(item.source);
          this.reportWork();
          if (this.batch) {
            this.batch = sendBatchOnWriteFinished(this.batch, item.source, { ...result, atMs: this.clock() });
            this.watchHold();
          }
          this.render();
          this.pumpSend();
        });
    }
    this.render();
    const over = !this.batch || sendBatchSettled(this.batch) || (this.batch.stopped && this.pushing.size === 0);
    if (over && this.sendDrained) {
      // Every file has the phone's verdict (or Stop was pressed and nothing is still writing). Until
      // then a verdict can free a slot and start the next file, through [onTransferEvent].
      const done = this.sendDrained;
      this.sendDrained = null;
      done();
    }
  }

  /** This Mac has hashed `hashed` bytes of a file it is about to send. Called by the renderer. */
  onPushChecking(checking: { source: string; hashed: number }): void {
    if (!this.batch) return;
    const next = sendBatchOnChecking(this.batch, checking.source, checking.hashed);
    if (next === this.batch) return;
    this.batch = next;
    this.render();
  }

  /** The phone acked a send; from here its events carry this id. Called by the renderer. */
  onPushAgreed(agreed: { source: string; transferId: string; name: string; offset?: number }): void {
    if (!this.batch) return;
    const next = sendBatchOnAgreed(this.batch, agreed.source, agreed.transferId, agreed.name, agreed.offset ?? 0);
    if (next === this.batch) return;
    this.batch = next;
    this.render();
    // Stop was pressed — or this one file was cancelled (row 6) — while its agreement was in flight:
    // it has an id now, so stop it too. A hash abandoned too late to stop the send lands here.
    const cancelled = this.batch.items.find((i) => i.source === agreed.source)?.cancelRequested === true;
    if ((this.batch.stopped || cancelled) && this.bridge.fsCancel) void this.bridge.fsCancel({ transferId: agreed.transferId });
  }

  /**
   * `fs.transfer.progress` and `fs.transfer.done`, straight from the phone. Ids this batch does not
   * hold — a pull, a photo — fall through untouched, because `updateItem` matches nothing.
   */
  onTransferEvent(envelope: unknown): void {
    const message = envelope as { type?: string; payload?: Record<string, unknown> };
    const payload = message?.payload;
    if (!payload || typeof payload.transferId !== 'string') return;
    if (message.type === 'fs.transfer.progress' && this.onPullProgress(payload)) return;
    if (!this.batch) return;
    let next = this.batch;
    if (message.type === 'fs.transfer.progress' && typeof payload.bytes === 'number') {
      next = sendBatchOnProgress(this.batch, payload.transferId, payload.bytes, payload.bytesPerSecond, this.clock());
    } else if (message.type === 'fs.transfer.done') {
      next = sendBatchOnDone(this.batch, {
        transferId: payload.transferId,
        ok: payload.ok === true,
        ...(typeof payload.bytes === 'number' ? { bytes: payload.bytes } : {}),
        ...(typeof payload.elapsedMs === 'number' ? { elapsedMs: payload.elapsedMs } : {}),
        ...(typeof payload.verified === 'boolean' ? { verified: payload.verified } : {}),
        ...(typeof payload.message === 'string' ? { message: payload.message } : {}),
        ...(typeof payload.code === 'string' ? { code: payload.code } : {}),
      });
    }
    if (next === this.batch) return;
    this.batch = next;
    // A progress tick moves one item's `delivered`, which only the send card reads, and it cannot
    // settle the batch — so it redraws the card and not the listing. Measured by the overnight UI
    // harness: a full render is ~9 ms at 200 rows and ~42 ms at 1,000, and ticks arrive up to four
    // a second per file in flight.
    if (message.type === 'fs.transfer.progress') {
      this.renderDetail();
      return;
    }
    this.render();
    // A verdict frees a window slot, and releases any file waiting on this one's name.
    if (message.type === 'fs.transfer.done') this.pumpSend();
  }

  /** Stop: queued files are not started; every one in flight is cancelled on the phone. */
  private async stopBatch(): Promise<void> {
    if (!this.batch) return;
    // `sending` **or** `confirming`: the Mac's write finishes well before the phone has the bytes —
    // measured live, the item was `confirming` at 866 ms with the phone reporting 30% — so a Stop
    // that looked only for `sending` would leave the phone receiving a file the person stopped.
    // Every such file, not the first: several are in flight at once. One still waiting for its
    // agreement has no id yet; [onPushAgreed] stops it when the id arrives.
    const live = this.batch.items.filter(
      (i) => (i.phase === 'sending' || i.phase === 'confirming') && i.transferId,
    );
    // Still being hashed on this Mac: no id, no bytes sent. Ending the hash ends the send, and
    // its IPC resolves as "stopped before it started".
    const hashing = this.batch.items.filter((i) => i.phase === 'sending' && !i.transferId);
    this.batch = sendBatchStop(this.batch);
    this.render();
    if (this.bridge.fsSendAbort) {
      await Promise.all(hashing.map((i) => this.bridge.fsSendAbort!({ source: i.source })));
    }
    if (this.bridge.fsCancel) {
      await Promise.all(live.map((i) => this.bridge.fsCancel!({ transferId: i.transferId! })));
    }
  }

  /**
   * Row 6: cancel **one** file of the send batch. Nothing else moves and the batch is not stopped.
   *
   * A queued file is cancelled by the reducer alone. One still being checked has its hash abandoned
   * (`fs-send-abort`); if the hash had already finished, the agreement arrives later and
   * [onPushAgreed] cancels it by id. One the phone has agreed is cancelled on the phone by its
   * `transferId`. In every case the row's outcome comes from the write's end or the phone's verdict —
   * never from the cancel's ack, which the phone sends after only flagging the stream.
   */
  private async cancelSend(source: string): Promise<void> {
    if (!this.batch) return;
    const item = this.batch.items.find((i) => i.source === source);
    if (!item) return;
    const hashing = item.phase === 'sending' && !item.transferId;
    const live = (item.phase === 'sending' || item.phase === 'confirming') && item.transferId ? item.transferId : null;
    const next = sendBatchCancelItem(this.batch, source);
    if (next === this.batch) return;
    this.batch = next;
    // A queued file cancelled may have been the last thing unsettled, or have released a file waiting
    // on its name; either way the batch's next step is [pumpSend]'s to take.
    this.pumpSend();
    if (hashing && this.bridge.fsSendAbort) await this.bridge.fsSendAbort({ source });
    if (live && this.bridge.fsCancel) await this.bridge.fsCancel({ transferId: live });
  }

  /**
   * B10, B1: move one waiting send a place earlier or later. The batch's order is the order
   * [sendBatchNext] starts files in, so this changes what [pumpSend] starts next and nothing else: no
   * file in flight is touched and nothing is asked of the phone. A move that cannot happen changes nothing.
   */
  /**
   * B10, B2: pause one send. A waiting file is paused by the reducer alone. One the phone is receiving
   * is stopped on the phone by its `transferId` — the same `fs.transfer.cancel` as Cancel, unchanged;
   * the phone keeps a stopped push's partial and record (read from code) — and the reducer lands it as
   * `paused` on the write's end or the phone's verdict.
   */
  private async pauseSend(source: string): Promise<void> {
    if (!this.batch) return;
    const item = this.batch.items.find((i) => i.source === source);
    if (!item) return;
    const live = item.phase === 'sending' && item.transferId ? item.transferId : null;
    const next = sendBatchPauseItem(this.batch, source);
    if (next === this.batch) return;
    this.batch = next;
    this.render();
    if (live && this.bridge.fsCancel) await this.bridge.fsCancel({ transferId: live });
  }

  /**
   * B2: each write of a file is an attempt; a write's end applies only to the current one. Resume
   * begins a new attempt at once, so the paused write ending later cannot reach the resumed file.
   */
  private readonly sendAttempt = new Map<string, number>();
  private nextSendAttempt(source: string): number {
    const n = (this.sendAttempt.get(source) ?? 0) + 1;
    this.sendAttempt.set(source, n);
    return n;
  }

  /** B2: put a paused send back in the queue. [pumpSend] starts it when its turn and a slot come. */
  private resumeSend(source: string): void {
    if (!this.batch) return;
    const next = sendBatchResumeItem(this.batch, source);
    if (next === this.batch) return;
    this.nextSendAttempt(source);
    this.batch = next;
    this.render();
    this.pumpSend();
  }

  /**
   * B10, B3: another pane's transfers, as read-only rows for the list — replacing what that pane last
   * said. Called by `renderer.ts`: the Photos pane's save in flight, and the share snapshots.
   */
  setOtherTransfers(origin: 'photos' | 'share', rows: NonNullable<Parameters<typeof transferQueueRows>[0]['others']>): void {
    this.otherTransfers.set(origin, rows);
    this.renderTransfers();
  }

  private moveSend(source: string, delta: -1 | 1): void {
    if (!this.batch) return;
    const next = sendBatchMoveQueued(this.batch, source, delta);
    if (next === this.batch) return;
    this.batch = next;
    this.renderTransfers();
  }

  /**
   * Row 6: cancel one copy in flight. Offered only once the phone has agreed it, so there is a
   * `transferId` to name. The main process deletes the part that had arrived — on the old path as well
   * as a block pull — and the outcome is the pull's own result, read where the copy ends.
   */
  private async cancelCopy(key: string): Promise<void> {
    const transferId = this.pullTransfer.get(key);
    if (!transferId || this.copyCancels.has(key) || !this.bridge.fsPullStop) return;
    this.copyCancels.add(key);
    this.withdrawPrefetch(key);
    this.render();
    const answer = await this.bridge.fsPullStop({ transferId, how: 'cancel' }).catch(() => ({ stopped: false }));
    // Not stopped: it had already ended. Its own result says how, where the copy ends.
    if (!answer.stopped) this.render();
  }

  /**
   * B10, B2: pause one block copy from the list — the same `fsPullStop` the detail card's Pause makes.
   * Offered only for a block pull ([pullIds]), which keeps what arrived and its record; its end arrives
   * as the pull's own result, and the paused copy then comes back from `fsPausedPulls`.
   */
  private async pauseCopy(key: string): Promise<void> {
    const transferId = this.pullIds.get(key);
    if (!transferId || this.copyPauses.has(key) || this.copyCancels.has(key) || !this.bridge.fsPullStop) return;
    this.copyPauses.add(key);
    this.render();
    const answer = await this.bridge.fsPullStop({ transferId, how: 'pause' }).catch(() => ({ stopped: false }));
    if (!answer.stopped) {
      this.copyPauses.delete(key);
      this.render();
    }
  }

  /** Row 6: cancel a paused copy from the list — the same call as the detail's Cancel. */
  private async cancelPausedCopy(key: string): Promise<void> {
    const paused = this.paused.get(key);
    const sep = key.indexOf('\u0000');
    if (!paused || sep < 0 || !this.bridge.fsCancelPaused) return;
    this.withdrawPrefetch(key);
    const answer = await this.bridge
      .fsCancelPaused({ rootId: key.slice(0, sep), id: key.slice(sep + 1) })
      .catch(() => ({ removed: false }));
    this.copyEnded.set(key, {
      name: paused.name,
      text: answer.removed
        ? 'Cancelled. The part that had arrived on this Mac was deleted.'
        : 'Nothing was cancelled — it was no longer paused on this Mac.',
      tone: 'neutral',
    });
    await this.refreshPaused();
    this.render();
  }

  /**
   * Row 6: a cancel withdraws the selection's pending speculative copy. The click that selected a row
   * schedules one for 250 ms later; a copy started and cancelled inside that window would otherwise be
   * started again by it — the person has just said stop, and speculation does not overrule that.
   * Selecting the row again later is a new selection and prefetches as before.
   *
   * Only [key]'s own speculation is withdrawn: a cancel touches one item, so another file selected
   * meanwhile keeps its pending copy.
   */
  private withdrawPrefetch(key: string): void {
    this.prefetchPending.delete(key);
  }

  /** Row 6: what a copy the person cancelled turned out to be — the pull's own result, said plainly. */
  private noteCopyEnded(key: string, name: string, result: PullResult): void {
    if (!this.copyCancels.delete(key)) return;
    const text = result.cancelled
      ? (result.reason ?? 'Cancelled. Nothing was saved.')
      : result.ok
      ? 'Already finished — it was copied to this Mac before the cancel reached it.'
      : pullOutcomeText(name, result);
    this.copyEnded.set(key, { name, text, tone: result.ok ? 'good' : 'neutral' });
  }

  /** Row 6: the list's Clear — ended rows leave the list; the batch card keeps its own until Done. */
  private clearEndedTransfers(): void {
    this.copyEnded.clear();
    for (const item of this.batch?.items ?? []) {
      const settled = item.phase === 'arrived' || item.phase === 'failed' || item.phase === 'cancelled';
      if ((item.cancelRequested || item.pauseLate) && settled) this.clearedSends.add(item.source);
    }
    this.render();
  }

  /**
   * Row 6: the transfer list. One list of sends and copies in progress and waiting, each with its
   * own Cancel ([transferQueueRows] decides which rows offer one). Redrawn with the detail, so the
   * phone's progress ticks move it on the same budget as the send card.
   */
  private renderTransfers(): void {
    const host = this.transfersEl;
    if (!host) return;
    const now = this.clock();
    const batch = this.batch;
    const copies = [...this.copyNames]
      .filter(([key]) => !this.copyEnded.has(key))
      .map(([key, name]) => {
        const progress = this.pullProgress.get(key);
        return {
          key,
          name,
          transferId: this.pullTransfer.get(key) ?? null,
          cancelRequested: this.copyCancels.has(key),
          pausable: this.pullIds.has(key),
          pauseRequested: this.copyPauses.has(key),
          text: progress ? pullProgressText(progress, now, this.advertised) : 'Starting…',
          bar: progress && !progress.verifying && progress.total > 0
            ? { value: Math.min(progress.bytes, progress.total), max: progress.total }
            : null,
        };
      });
    const paused = [...this.paused]
      .filter(([key]) => !this.copyNames.has(key) && !this.copyEnded.has(key))
      .map(([key, p]) => ({ key, name: p.name, text: pausedSentence(p.verifiedBytes, p.size) }));
    const queue = transferQueueRows({
      sends: batch ? batch.items.filter((i) => !this.clearedSends.has(i.source)) : [],
      sendStatus: ((item: SendItem) => sendItemStatus(item, now, this.advertised, batch ?? undefined)) as (item: never) => { text: string; tone: string },
      copies,
      paused,
      ended: [...this.copyEnded].map(([key, e]) => ({ key, ...e })),
      canMove: batch ? (source: string, delta: -1 | 1) => sendBatchCanMove(batch, source, delta) : undefined,
      canPause: batch ? (source: string) => sendBatchCanPause(batch, source) : undefined,
      others: [...(this.otherTransfers.get('photos') ?? []), ...(this.otherTransfers.get('share') ?? [])],
    });

    const title = document.createElement('div');
    title.className = 'files-rail-title';
    title.textContent = 'TRANSFERS';
    const parts: HTMLElement[] = [title];
    if (queue.empty) {
      const empty = document.createElement('p');
      empty.className = 'files-transfers-empty';
      empty.textContent = queue.empty;
      parts.push(empty);
    } else {
      const list = document.createElement('ul');
      list.className = 'files-transfers-list';
      for (const row of queue.rows) {
        const li = document.createElement('li');
        li.className = 'files-transfer';
        li.dataset.state = row.state;
        li.dataset.direction = row.direction;
        const head = document.createElement('div');
        head.className = 'files-transfer-head';
        const name = document.createElement('span');
        name.className = 'files-transfer-name';
        name.textContent = row.name;
        name.title = row.name;
        const where = document.createElement('span');
        where.className = 'files-transfer-dir';
        where.textContent =
          (row.direction === 'to-phone' ? 'To phone' : 'To Mac') +
          (row.origin === 'photos' ? ' · Photos' : row.origin === 'share' ? ' · Shared' : '');
        head.append(name, where);
        const words = document.createElement('p');
        words.className = `files-transfer-status is-${row.tone}`;
        words.textContent = row.text;
        li.append(head, words);
        if (row.bar) {
          const bar = document.createElement('progress');
          bar.className = 'files-send-bar files-send-bar--item';
          bar.max = row.bar.max;
          bar.value = row.bar.value;
          li.append(bar);
        }
        if (row.move) {
          const target = row.target;
          for (const [way, delta, able, label, text] of [
            ['up', -1, row.move.up, row.move.upLabel, 'Move up'],
            ['down', 1, row.move.down, row.move.downLabel, 'Move down'],
          ] as const) {
            const move = document.createElement('button');
            move.type = 'button';
            move.className = 'button files-transfer-move';
            move.dataset.move = way;
            move.textContent = text;
            move.disabled = !able;
            move.setAttribute('aria-label', label);
            move.addEventListener('click', () => this.moveSend(target, delta));
            li.append(move);
          }
        }
        if (row.pause) {
          const pause = document.createElement('button');
          pause.type = 'button';
          pause.className = 'button files-transfer-pause';
          pause.dataset.action = row.pause.action;
          pause.textContent = row.pause.action === 'pause' ? 'Pause' : 'Resume';
          pause.setAttribute('aria-label', row.pause.label);
          const action = row.pause.action;
          const target = row.target;
          pause.addEventListener('click', () => {
            pause.disabled = true;
            if (row.direction === 'to-mac') void this.pauseCopy(target);
            else if (action === 'pause') void this.pauseSend(target);
            else this.resumeSend(target);
          });
          li.append(pause);
        }
        if (row.cancel) {
          const cancel = document.createElement('button');
          cancel.type = 'button';
          cancel.className = 'button files-transfer-cancel';
          cancel.textContent = 'Cancel';
          cancel.setAttribute('aria-label', row.cancelLabel);
          const kind = row.cancel;
          const target = row.target;
          cancel.addEventListener('click', () => {
            cancel.disabled = true;
            if (kind === 'send') void this.cancelSend(target);
            else if (kind === 'copy') void this.cancelCopy(target);
            else void this.cancelPausedCopy(target);
          });
          li.append(cancel);
        }
        list.append(li);
      }
      parts.push(list);
      if (queue.endedCount > 0) {
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.className = 'button files-transfers-clear';
        clear.textContent = 'Clear ended';
        clear.addEventListener('click', () => this.clearEndedTransfers());
        parts.push(clear);
      }
    }
    host.replaceChildren(...parts);
  }

  private dismissBatch(): void {
    if (this.batch && !sendBatchSettled(this.batch)) return;
    this.batch = null;
    this.batchTarget = null;
    this.clearedSends.clear();
    this.render();
  }

  /**
   * Copies one entry to this Mac, so it can be opened, kept, or dragged into Finder.
   *
   * Serialised per entry by [copying]: a second click, or a second drag, joins nothing and starts
   * nothing. Two callers on one fetch is the mistake this pane already made once with `refresh()`,
   * and here the cost would be two transfers writing the same `.part`.
   */
  /**
   * Pending selection-triggered copy. One timer, because one row is selected at a time.
   *
   * Cleared and rescheduled on every selection, so arrow-keying or clicking down a list starts a
   * copy for the row you **stopped on** rather than one for every row you passed through. Without
   * this, browsing a 600-row directory would pull 600 files.
   */
  private prefetchTimer: ReturnType<typeof setTimeout> | null = null;
  /** The pull keys the pending [prefetchTimer] would copy; a cancel removes its own (defect 263). */
  private prefetchPending = new Set<string>();

  /** How long a row must stay selected before its bytes are worth fetching. */
  private static readonly PREFETCH_DELAY_MS = 250;

  /**
   * How many selected files may be fetched speculatively.
   *
   * **Derived from the measurement, not chosen.** A pull costs ~104 ms of fixed overhead — one
   * control round trip and one TLS bulk connection, per file, before any bytes — so eight files is
   * about 830 ms, which fits inside the time it takes to move a hand to Finder. Twenty is two
   * seconds and a hundred is ten, both of which are a link busy with work nobody asked for.
   *
   * Above this, selecting costs nothing and the copy waits to be asked. The number moves only if
   * that per-file cost is measured again; it is not a comfort setting.
   */
  private static readonly PREFETCH_MAX_FILES = 8;

  /**
   * Fixed cost of one pull, measured — a control round trip plus a TLS bulk connection, before any
   * bytes. 215 KB and 104 MB differ by 1.3 s of wire and by nothing here. It is what
   * [PREFETCH_MAX_FILES] is derived from and what the multi-selection card quotes, so the two can
   * never drift into disagreeing about the same number.
   */
  private static readonly PULL_OVERHEAD_MS = 104;

  /**
   * Start the copy when a row is *selected*, so the first drag is a drag rather than a refusal.
   *
   * **Finder will not take a promise of a file, only a file.** `webContents.startDrag` needs a path
   * that exists at the instant the gesture begins, and `dragstart` cannot await a network copy — the
   * gesture is over long before the bytes are. That ordering is the platform's and does not change.
   * What changes is *when the copy starts*: selection precedes the drag by however long it takes to
   * move the mouse, and that is the window this uses.
   *
   * The `dragstart` refusal stays, because the copy may still be in flight and a wrong answer to
   * Finder is worse than an honest one. It is now the uncommon path rather than the guaranteed
   * first experience of the feature.
   *
   * Directories are never fetched: `fs.transfer` moves one file, and a folder copy is a loop the
   * Mac would have to drive, which is a transfer queue and not this pane.
   */
  /**
   * What a click does to the selection: replace, toggle (⌘/Ctrl), or extend (⇧).
   *
   * The range is taken over `this.entries`, which is the order the phone returned and the order
   * drawn — never over a re-sorted copy, or a shift-click would select a range the user cannot see.
   * Directories are allowed in a selection so ⌘A-style sweeps behave, and are filtered out where it
   * matters: nothing copies them, nothing drags them.
   */
  private selectOn(entry: FsEntryRow, event: MouseEvent): void {
    // The rule is `shared/selection.ts`, shared with Photos (feedback round 1, item 5), over the
    // **drawn** order — sorted and filtered — so a ⇧-click never selects a range the person cannot see.
    const order = this.displayed().map((e) => e.id);
    this.applySelection(
      selectionAfterClick(
        { ids: order.filter((id) => this.selectedIds.has(id)), anchor: this.selectionAnchorId, current: this.selected?.id ?? null },
        entry.id,
        order,
        { extend: event.shiftKey, toggle: event.metaKey || event.ctrlKey },
      ),
    );
  }

  private applySelection(next: { ids: string[]; anchor: string | null; current: string | null }): void {
    this.selectedIds = new Set(next.ids);
    this.selectionAnchorId = next.anchor;
    this.selected = next.current === null ? null : (this.displayed().find((e) => e.id === next.current) ?? null);
  }

  /**
   * ⌘A, and Edit ▸ Select All: every row drawn, folders included so the sweep looks like what was
   * asked for — nothing copies or drags a folder, which `selectedFiles` already filters. Before this,
   * ⌘A selected the window's text and no files (feedback round 1, item 5, reproduced on the app).
   */
  selectAll(): void {
    if (this.fetch.kind !== 'ready') return;
    const order = this.displayed().map((e) => e.id);
    if (order.length === 0) return;
    this.applySelection(selectionOfAll(order));
    this.focusId ??= order[0]!;
    this.render();
    this.focusCell(this.focusId);
    this.prefetchSelection();
  }

  /** The selected rows, in the drawn order, files only. The order Finder receives them in. */
  private selectedFiles(): FsEntryRow[] {
    return this.displayed().filter((e) => this.selectedIds.has(e.id) && !e.dir);
  }

  /** Thumbnails that have arrived, keyed by root and id ([pullKey]). Cleared when the folder changes. */
  private thumbCache = new Map<string, string>();

  /** Root + id already asked about, so a redraw does not re-ask. Holds "has none" as well as "arrived". */
  private thumbAsked = new Set<string>();

  private thumbFor(entry: FsEntryRow): string | undefined {
    return this.thumbCache.get(pullKey(this.selectedRoot ?? '', entry.id));
  }

  /**
   * Ask for one entry's thumbnail, once.
   *
   * **Once**, including when the answer is "this file has none" — `thumbAsked` is added to before
   * the request, not after it, so a folder of documents does not re-ask on every redraw. A redraw
   * happens on every click, so the difference is between one request and one per interaction.
   *
   * Directories are never asked about: the phone answers `NO_THUMBNAIL` for them by contract, and
   * spending a round trip to be told something the wire already guarantees is a request that only
   * has one possible answer.
   */
  private async requestThumb(entry: FsEntryRow): Promise<void> {
    if (entry.dir || this.selectedRoot === null) return;
    const rootId = this.selectedRoot;
    if (this.thumbAsked.has(pullKey(rootId, entry.id))) return;
    this.thumbAsked.add(pullKey(rootId, entry.id));
    const result = await this.bridge.fsThumbs({ rootId, ids: [entry.id] });
    if (!result.ok || !result.entries || this.selectedRoot !== rootId) return;
    let arrived = false;
    for (const [id, data] of result.entries) {
      this.thumbCache.set(pullKey(rootId, id), data);
      if (id === entry.id) arrived = true;
    }
    // Redraw only if this entry is still the one on screen and something actually came back. A
    // render on every reply would fight the selection the user has moved on to.
    if (arrived && this.selected?.id === entry.id) this.render();
  }

  /** The one home for the decision. Called twice — once to schedule, once at the moment of acting. */
  private prefetchable(entry: FsEntryRow): boolean {
    return shouldPrefetchForDrag({
      isDir: entry.dir,
      rootSelected: this.selectedRoot !== null,
      alreadyLocal: this.localOf(entry.id) !== undefined,
      alreadyCopying: this.isCopying(entry.id),
      sizeBytes: entry.size,
    });
  }

  private prefetchSelection(): void {
    if (this.prefetchTimer !== null) clearTimeout(this.prefetchTimer);
    this.prefetchTimer = null;
    const wanted = this.selectedFiles();
    if (wanted.length === 0) return;
    this.checkLocalCopies(wanted);

    // **The 104 ms ceiling, applied rather than only documented.** Each file costs one control round
    // trip and one TLS bulk connection — measured at ~104 ms mean, and that is fixed cost before any
    // bytes. Speculating on a large selection would spend it without being asked: 100 files is ten
    // seconds of link the user never requested, and they may have selected them to drag, to delete,
    // or by dragging a marquee across the table by accident.
    //
    // So speculation is capped and the explicit path is not. Above the cap the copy waits for the
    // drag or for **Copy to Mac**, which is the user asking for it.
    if (wanted.length > FilesView.PREFETCH_MAX_FILES) return;
    const ids = wanted.map((e) => e.id);
    const rootId = this.selectedRoot;
    this.prefetchPending = new Set(rootId === null ? [] : ids.map((id) => pullKey(rootId, id)));

    this.prefetchTimer = setTimeout(() => {
      this.prefetchTimer = null;
      // Re-tested at the moment of acting, not when the timer was set: the selection can have moved
      // on, the pane can have navigated, a copy can have finished. The predicate that decides
      // whether to act is the same expression that decided what was seen, evaluated again here — a
      // check that does not gate the action is decoration.
      const still = this.selectedFiles();
      if (still.length !== ids.length || !still.every((e, i) => e.id === ids[i])) return;
      for (const entry of still) {
        // Withdrawn by a cancel since the timer was set (defect 263): the person said stop.
        if (rootId === null || !this.prefetchPending.has(pullKey(rootId, entry.id))) continue;
        if (this.prefetchable(entry)) void this.copyToMac(entry);
      }
    }, FilesView.PREFETCH_DELAY_MS);
  }

  /** [again]: Copy again over a local copy, which is kept unless the new copy succeeds (defect 163). */
  private async copyToMac(entry: FsEntryRow, again = false): Promise<void> {
    if (this.selectedRoot === null || entry.dir) return;
    // The root is captured now: the person may open another folder before this pull ends (defect 164).
    const rootId = this.selectedRoot;
    const key = pullKey(rootId, entry.id);
    if (this.copying.has(key) || (!again && this.localCopies.has(key))) return;
    this.copying.add(key);
    this.copyingName = entry.name;
    this.copyNames.set(key, entry.name);
    this.copyEnded.delete(key);
    this.reportWork();
    this.lastPull = { ok: true, text: `Copying ${entry.name} to this Mac…` };
    this.render();
    try {
      const result = await this.bridge.fsPull({
        rootId,
        id: entry.id,
        name: entry.name,
        size: entry.size,
      });
      // `verified` is the phone's word and is repeated rather than upgraded; the fix hint travels with
      // the reason. Both now live in [pullOutcomeText], beside a paused, cancelled or changed pull.
      this.applyPullResult(rootId, entry.id, entry.name, result);
      this.noteCopyEnded(key, entry.name, result);
    } finally {
      this.forgetPull(key);
      void this.refreshPaused();
      this.copying.delete(key);
      if (this.copying.size === 0) this.copyingName = null;
      // In the `finally`, so a throw cannot leave the island narrating a copy that is over. That is
      // the whole contract of `setWork` — nothing expires on a timer, so whoever starts the work
      // owes the clear on every path out.
      this.reportWork();
      this.render();
    }
  }

  private render(): void {
    const view = filesPaneView(this.fetch, this.pushAvailable);
    this.reportSendState();

    /*
     * M6 — advertised, and one direction degraded. A **compact** state block over a working pane
     * (D67), `partial` rather than `error`: half a feature is not a failure, and the tone map puts
     * a partial result in amber. It was `files-banner`, two rules of its own.
     *
     * Driven by one fact, so the block and the drop tile cannot disagree: this phone is not
     * offering the receive direction, so there is nothing to drop onto and the block says why.
     */
    this.banner.replaceChildren();
    this.banner.hidden = !(view.degraded && this.fetch.kind === 'ready');
    if (!this.banner.hidden) {
      this.banner.appendChild(
        stateBlock({
          kind: 'partial',
          headline: 'This phone does not accept files',
          body:
            'Copying to the Mac works. Sending files to this phone does not — it is not offering ' +
            'that direction, so there is nothing here to drop files onto.',
          compact: true,
        }),
      );
    }

    // Drawn once, in whichever place is actually visible. The wall is standing copy on both sides
    // of this product — the phone's Folders screen carries it in every state — and it must not
    // appear twice on the one screen where both homes are on show.
    //
    // **Granted trees, never the root count.** `Received files` and `ConnectSuite` are on every
    // phone, so `roots.length <= 1` became permanently false the day the grant-free destination
    // landed — and the state card, which is where the `Download` wall lives, stopped drawing for
    // everyone. `CLAUDE.md` already carries this exact failure one row up: a state checked in the
    // situation that makes it easy to render rather than the one users are in.
    // One value, two flags. Both homes are set from `homes` below and neither is the negation of
    // the other's variable — see `downloadWallHome`, which carries why this left the renderer.
    const homes = wallHomeVisibility(
      downloadWallHome({
        ready: this.fetch.kind === 'ready',
        sharedFolders: sharedFolderCount(this.roots),
      }),
    );
    // F4: the canvas draws two drop tiles. One condition decides whether either exists, and it is
    // the phone's answer rather than a constant — so the tile appears the moment a phone that
    // serves push connects, and never over one that does not.
    const canUpload = uploadAffordance(this.pushAvailable) && this.canSendHere();
    this.drop.hidden = !canUpload;
    if (canUpload) {
      this.drop.textContent = this.batch && sendBatchOnlyPaused(this.batch)
        ? 'A send is paused. Resume, cancel or stop it to send more.'
        : this.batch && !sendBatchSettled(this.batch)
        ? 'A send is in progress. Drop more files when it has finished.'
        : `Drop files here to send them to ${this.crumbLabel()}`;
    }
    this.renderTools(canUpload);

    this.renderRail(homes.railLine);
    this.renderState(view, homes.stateCard);
    this.renderCrumbs();
    this.renderTable();
    this.renderDetail();
  }

  /**
   * The listing's toolbar. **Send to phone…** is drawn under exactly the drop tile's condition, so
   * the two affordances cannot disagree about whether this folder accepts files.
   */
  private renderTools(canUpload: boolean): void {
    if (!this.tools) return;
    const t = this.toolbar ?? this.buildToolbar(this.tools);
    // The listing controls exist whenever there is a listing; Send only where the folder takes files.
    const listing = this.fetch.kind === 'ready' && !this.listFailure;
    t.group.hidden = !listing;
    t.send.hidden = !canUpload || !this.bridge.fsPickSend;
    t.send.disabled = this.batch !== null && !sendBatchSettled(this.batch);
    t.send.setAttribute('aria-label', `Send files to ${this.crumbLabel()}`);
    // Only written back when nobody is typing: a render inside the debounce (a click on Grid, a
    // progress tick) used to put the *old* query into the field and erase the new one before the
    // debounce read it — caught live by the Feature D probe. A programmatic change (Clear filter,
    // a new folder) arrives with no pending keystrokes, and is written.
    if (this.queryTimer === null && t.search.value !== this.query) t.search.value = this.query;
    t.sort.value = this.sortKey;
    t.dir.textContent = this.sortDir === 'asc' ? '↑' : '↓';
    t.dir.setAttribute(
      'aria-label',
      `Sort ${this.sortDir === 'asc' ? 'ascending' : 'descending'} — press to reverse`,
    );
    t.list.setAttribute('aria-pressed', String(this.viewMode === 'list'));
    t.grid.setAttribute('aria-pressed', String(this.viewMode === 'grid'));
  }

  /**
   * Built once. Rebuilding on every render would replace the search field under the person typing
   * in it — focus and caret gone on each keystroke.
   */
  private buildToolbar(host: HTMLElement): NonNullable<FilesView['toolbar']> {
    const group = document.createElement('div');
    group.className = 'files-tool-group';

    const search = document.createElement('input');
    search.type = 'search';
    search.className = 'files-search';
    search.id = 'files-search';
    search.placeholder = 'Filter this folder';
    // Says what it searches: the files already loaded here — there is no device-wide search.
    search.setAttribute('aria-label', 'Filter the files loaded in this folder by name');
    search.addEventListener('input', () => {
      if (this.queryTimer !== null) clearTimeout(this.queryTimer);
      this.queryTimer = setTimeout(() => {
        this.queryTimer = null;
        this.query = search.value;
        this.render();
      }, 120);
    });
    search.addEventListener('keydown', (event) => {
      if ((event as KeyboardEvent).key === 'Escape' && search.value) {
        search.value = '';
        this.query = '';
        this.render();
      }
    });

    const sort = document.createElement('select');
    sort.className = 'files-sort';
    sort.id = 'files-sort';
    sort.setAttribute('aria-label', 'Sort by');
    for (const [value, label] of [
      ['name', 'Name'],
      ['date', 'Date modified'],
      ['size', 'Size'],
      ['type', 'Type'],
    ] as const) {
      const option = document.createElement('option');
      option.value = value;
      option.textContent = label;
      sort.append(option);
    }
    sort.addEventListener('change', () => this.setSort(sort.value as FilesSortKey, this.sortDir));

    const dir = document.createElement('button');
    dir.type = 'button';
    dir.className = 'button files-tool files-sort-dir';
    dir.id = 'files-sort-dir';
    dir.addEventListener('click', () => this.setSort(this.sortKey, this.sortDir === 'asc' ? 'desc' : 'asc'));

    const views = document.createElement('div');
    views.className = 'files-view-toggle';
    views.setAttribute('role', 'group');
    views.setAttribute('aria-label', 'View');
    const mk = (mode: FilesViewMode, label: string, icon: string): HTMLButtonElement => {
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'files-view-button';
      b.id = `files-view-${mode}`;
      b.setAttribute('aria-label', label);
      b.title = label;
      b.append(iconSvg(icon, 14));
      b.addEventListener('click', () => {
        if (this.viewMode === mode) return;
        this.viewMode = mode;
        writePref('sidekick.files.view', mode);
        this.render();
      });
      views.append(b);
      return b;
    };
    const list = mk('list', 'List view', 'list');
    const grid = mk('grid', 'Grid view', 'grid');

    group.append(search, sort, dir, views);

    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'button files-tool files-send-button';
    // A stable name, so a driver presses it by its label and never by a coordinate.
    send.id = 'files-send-to-phone';
    send.append(iconSvg('upload', 14), document.createTextNode('Send to phone…'));
    send.addEventListener('click', () => void this.pickAndOffer());

    host.append(group, send);
    this.toolbar = { search, sort, dir, list, grid, send, group };
    return this.toolbar;
  }

  private setSort(key: FilesSortKey, dir: FilesSortDir): void {
    this.sortKey = key;
    this.sortDir = dir;
    writePref('sidekick.files.sort', key);
    writePref('sidekick.files.dir', dir);
    this.render();
  }

  private renderRail(railLine: boolean): void {
    this.rail.replaceChildren();

    // The `Download` wall. It belongs in the pane rather than in a document: a Mac user meets it by
    // looking for a file that is definitely on their phone and definitely not in this list.
    //
    // Set here, once, **before any early return.** The not-ready path used to assign it a second
    // time as `true`, which was redundant — `downloadWallHome` already answers `state-card` when the
    // pane is not ready, so `railLine` is already false — and a redundant second assignment to one
    // of two complementary flags is precisely how these two drifted apart twice.
    this.wallEl.textContent = DOWNLOAD_WALL;
    this.wallEl.hidden = !railLine;

    if (this.fetch.kind !== 'ready') {
      this.hintEl.textContent = '';
      this.hintEl.hidden = true;
      return;
    }
    for (const root of this.roots) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'files-root';
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', String(root.rootId === this.selectedRoot));
      if (root.rootId === this.selectedRoot) row.classList.add('is-selected');
      const name = document.createElement('span');
      name.className = 'files-root-name';
      // `rootName`: the two fixed roots by kind, a granted tree by the phone's breadcrumb. The rootId
      // is the machine handle and never appears.
      // `rootRowText`: the detail (where it is, access, free space) is the tooltip and the accessible
      // description; only a read-only folder draws a line under its name (feedback round 1, item 2).
      const text = rootRowText(root);
      name.textContent = text.name;
      row.title = text.detail;
      row.setAttribute('aria-description', text.detail);
      row.append(name);
      if (text.note) {
        const meta = document.createElement('span');
        meta.className = 'files-root-meta';
        meta.textContent = text.note;
        row.append(meta);
      }
      row.addEventListener('click', () => {
        if (this.selectedRoot === root.rootId) return;
        this.selectedRoot = root.rootId;
        void this.openPath('');
      });
      this.rail.append(row);
    }
    // Rendered verbatim, unparsed — the same standing the capability `unavailable` strings have.
    this.hintEl.textContent = this.grantHint ?? '';
    this.hintEl.hidden = !this.grantHint;

  }

  /**
   * The pane-level state, as a **compact** state block (D67's approved two-layout system).
   *
   * It used to be `files-state-card` — sixteen CSS rules, four glyph characters and its own colour
   * ramp, one of six private vocabularies drawing the same six facts as component 11. Two of them
   * appeared **in one screenshot**: this card, red and left-aligned in the rail column, beside the
   * detail column's centred `state-block` saying *Nothing selected*.
   *
   * Compact rather than full, because this lives in a narrow column: the full layout is centred in
   * a pane-sized region and would leave the rail's width mostly empty.
   *
   * **M2 and M4 still differ in four independent ways** — the rule
   * `docs/phase-5-files-onboarding-proposal.md` §3 insists on — and they now differ *by
   * construction* rather than by four fields written out per branch: `empty` and `error` carry
   * different tones, different glyphs, different headlines, and only one of them is allowed an
   * action. `filesView.test.ts` asserts all four on the rendered block.
   */
  private renderState(view: FilesPaneView, stateCard: boolean): void {
    this.stateEl.replaceChildren();
    this.stateEl.hidden = !stateCard;
    if (!stateCard) return;

    const block = stateBlock({
        kind: view.kind,
        headline: view.headline,
        body: view.body,
        code: view.code ?? undefined,
        // `empty` keeps the pane's own glyph; every other kind takes the component's.
        icon: view.kind === 'empty' ? 'files' : undefined,
        compact: true,
        action: view.retry ? { label: 'Try again', run: () => void this.refresh() } : undefined,
    });
    // The state's identity stays readable from the DOM — `filesView.test.ts` and the probes both
    // name states by M-id, and the component has no opinion about a caller's own labels.
    block.dataset.state = view.id;
    this.stateEl.appendChild(block);
  }

  /** Where a dropped file would land, in the same words the breadcrumb uses. */
  private crumbLabel(): string {
    const root = this.roots.find((r) => r.rootId === this.selectedRoot);
    if (!root) return 'this phone';
    return [rootName(root).name, ...this.path.split('/').filter(Boolean)].join(' › ');
  }

  private renderCrumbs(): void {
    this.crumbs.replaceChildren();
    if (this.fetch.kind !== 'ready' || this.selectedRoot === null) return;
    const root = this.roots.find((r) => r.rootId === this.selectedRoot);
    if (!root) return;
    // F6: the canvas's first crumb is "Internal storage", which is a fiction under SAF. The root's
    // own label is the real first segment.
    const segments = [rootName(root).name, ...this.path.split('/').filter(Boolean)];
    segments.forEach((segment, index) => {
      if (index > 0) {
        const sep = document.createElement('span');
        sep.className = 'files-crumb-sep';
        sep.textContent = '›';
        this.crumbs.append(sep);
      }
      const crumb = document.createElement('button');
      crumb.type = 'button';
      crumb.className = 'files-crumb';
      crumb.textContent = segment;
      const target = segments.slice(1, index + 1).join('/');
      crumb.addEventListener('click', () => void this.openPath(target));
      this.crumbs.append(crumb);
      // After it is in the document, so the browser can say whether the ellipsis cut it.
      titleWhenClipped(crumb, segment);
    });
  }

  private renderTable(): void {
    // Read BEFORE the rows are replaced: emptying the table moves focus to the page, so asking
    // afterwards always answered "no" and any redraw not started by a key — a copy finishing —
    // dropped the keyboard out of the list (seen live after Enter).
    const hadFocus =
      typeof document !== 'undefined' && !!document.activeElement &&
      this.table.contains?.(document.activeElement as Node) === true;
    this.table.replaceChildren();
    if (this.fetch.kind !== 'ready') {
      this.footer.textContent = '';
      return;
    }
    if (this.listFailure) {
      /*
       * A directory that would not load is its own failure, distinct from the roots failing, and
       * it gets the same treatment rather than an empty table that looks like an empty folder.
       *
       * **The second `files-state-card` in this file, and the one that makes the case for D67.**
       * It was a hand-built copy of the card twenty lines above it: same classes, same structure,
       * a second `Try again`. Two copies of one vocabulary inside one pane is how six of them
       * accumulated across the app. It is `stateBlock` now, like its sibling, so the next change
       * to what a failure looks like reaches both without anyone remembering this one exists.
       */
      const card = stateBlock({
        kind: 'error',
        headline: 'Couldn’t open this folder',
        body: this.listFailure.reason,
        code: this.listFailure.code ?? undefined,
        compact: true,
        action: { label: 'Try again', run: () => void this.openPath(this.path) },
      });
      card.dataset.state = 'M4';
      this.table.append(card);
      this.footer.textContent = '';
      return;
    }

    const shown = this.displayed();
    const grid = this.viewMode === 'grid';
    // A redraw replaces every row; `hadFocus` (read above, before the rows went) brings the
    // keyboard back to the same file afterwards.
    if (this.focusId === null || !shown.some((e) => e.id === this.focusId)) {
      this.focusId = shown[0]?.id ?? null;
    }
    this.table.classList.toggle('files-table--grid', grid);
    this.table.setAttribute('aria-label', grid ? 'Files, as a grid' : 'Files');

    if (!grid) {
      // The header sorts, as in Finder: press a column to sort by it, press it again to reverse.
      const header = document.createElement('div');
      header.className = 'files-row files-row--head';
      for (const [label, cls, key] of [
        ['NAME', 'files-cell-name', 'name'],
        ['DATE MODIFIED', 'files-cell-date', 'date'],
        ['SIZE', 'files-cell-size', 'size'],
      ] as const) {
        const cell = document.createElement('button');
        cell.type = 'button';
        cell.className = `${cls} files-head-sort`;
        const active = this.sortKey === key;
        cell.textContent = active ? `${label} ${this.sortDir === 'asc' ? '↑' : '↓'}` : label;
        cell.setAttribute(
          'aria-sort',
          active ? (this.sortDir === 'asc' ? 'ascending' : 'descending') : 'none',
        );
        cell.addEventListener('click', () =>
          this.setSort(key, active && this.sortDir === 'asc' ? 'desc' : 'asc'),
        );
        header.append(cell);
      }
      this.table.append(header);
    }

    if (shown.length === 0 && this.entries.length > 0 && this.query.trim()) {
      // Filtered to nothing is not an empty folder, and must not look like one.
      const none = stateBlock({
        kind: 'empty',
        icon: 'search',
        headline: `Nothing loaded here matches “${this.query.trim()}”`,
        body: this.hasMore
          ? 'Only the files loaded so far are searched. Load more, or clear the filter.'
          : 'The filter covers every file in this folder.',
        compact: true,
        action: {
          label: 'Clear filter',
          run: () => {
            this.query = '';
            this.render();
          },
        },
      });
      none.dataset.state = 'filtered-empty';
      this.table.append(none);
    }

    if (this.entries.length === 0 && !this.loading && !this.hasMore) {
      // The phone listed nothing. Said as exactly that — not "this folder is empty": on the
      // SM-S938B the phone answers 0 for granted DCIM, Documents and Pictures trees that are not
      // empty (defect 137), so the pane cannot know emptiness, only what it was told.
      const none = stateBlock({
        kind: 'empty',
        icon: 'files',
        headline: 'No files listed here',
        body: 'The phone returned nothing for this folder.',
        compact: true,
      });
      none.dataset.state = 'listed-empty';
      this.table.append(none);
    }

    for (const entry of shown) {
      const cell = grid ? this.tileFor(entry) : this.rowFor(entry);
      this.wireEntry(cell, entry);
      this.table.append(cell);
    }
    if (grid) this.requestGridThumbs(shown);
    if (hadFocus) this.focusCell(this.focusId);

    if (this.loading) {
      const more = document.createElement('div');
      more.className = 'files-loading';
      more.textContent = 'Loading…';
      this.table.append(more);
    }

    // F5: never a total. `fs.list` has no count, and getting one means paging to exhaustion. With a
    // filter or a sort in force the footer says they cover only what is loaded, and it carries an
    // explicit Load more — a filtered list may be too short to scroll, so scrolling cannot be the
    // only way to reach the rest.
    this.footer.replaceChildren();
    const text = document.createElement('span');
    text.textContent = listingFooter({
      shown: shown.length,
      loaded: this.entries.length,
      hasMore: this.hasMore,
      query: this.query,
      sorted: this.sortKey !== 'name' || this.sortDir !== 'asc',
    });
    this.footer.append(text);
    // Finding 5: files received before a reinstall are on the phone and not in this list.
    const note = receivedFilesNote(this.roots.find((r) => r.rootId === this.selectedRoot));
    if (note) {
      const line = document.createElement('span');
      line.className = 'files-footer-note';
      line.textContent = note;
      this.footer.append(line);
    }
    if (this.hasMore && !this.loading) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'files-load-more';
      more.id = 'files-load-more';
      more.textContent = 'Load more';
      more.addEventListener('click', () => void this.loadMore());
      this.footer.append(more);
    }
  }

  /**
   * Keys on a focused row or tile. Only what a pointer already does:
   * arrows = a plain click on the next row (Shift = a shift-click), Space = click, Enter = the same
   * as a double-click — open a folder, or **Copy to Mac** for a file. Nothing new is invented.
   */
  private onEntryKey(event: KeyboardEvent, entry: FsEntryRow): void {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'a') {
      // Before the page's own ⌘A, which would select every label in the window.
      event.preventDefault();
      this.selectAll();
      return;
    }
    const shown = this.displayed();
    const at = shown.findIndex((e) => e.id === entry.id);
    if (at === -1) return;
    const columns = this.viewMode === 'grid' ? this.gridColumns() : 1;
    const step: Record<string, number> = this.viewMode === 'grid'
      ? { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -columns, ArrowDown: columns }
      : { ArrowUp: -1, ArrowDown: 1 };
    let target: number | null = null;
    if (event.key in step) target = Math.min(shown.length - 1, Math.max(0, at + step[event.key]!));
    else if (event.key === 'Home') target = 0;
    else if (event.key === 'End') target = shown.length - 1;

    if (target !== null) {
      event.preventDefault();
      const next = shown[target]!;
      this.selectOn(next, { shiftKey: event.shiftKey, metaKey: false, ctrlKey: false } as MouseEvent);
      this.focusId = next.id;
      this.render();
      this.focusCell(next.id);
      this.prefetchSelection();
      return;
    }
    if (event.key === ' ') {
      event.preventDefault();
      this.selectOn(entry, { shiftKey: event.shiftKey, metaKey: event.metaKey, ctrlKey: event.ctrlKey } as MouseEvent);
      this.render();
      this.focusCell(entry.id);
      this.prefetchSelection();
      return;
    }
    if (event.key === 'Enter') {
      event.preventDefault();
      // Exactly the double-click handler's two branches.
      if (entry.dir) void this.openPath(this.path ? `${this.path}/${entry.name}` : entry.name);
      else void this.copyToMac(entry);
    }
  }

  /** How many tiles share the first row, measured — never assumed from a width. */
  private gridColumns(): number {
    const tiles = Array.from(this.table.querySelectorAll('.files-tile')) as HTMLElement[];
    if (tiles.length === 0 || typeof tiles[0]!.getBoundingClientRect !== 'function') return 1;
    const top = tiles[0]!.getBoundingClientRect().top;
    return Math.max(1, tiles.filter((t) => Math.abs(t.getBoundingClientRect().top - top) < 2).length);
  }

  private focusCell(id: string | null): void {
    if (id === null) return;
    const cells = [
      ...Array.from(this.table.querySelectorAll('.files-row')),
      ...Array.from(this.table.querySelectorAll('.files-tile')),
    ];
    const cell = cells.find(
      (c) => (c as HTMLElement).dataset?.id === id,
    ) as HTMLElement | undefined;
    if (cell && typeof cell.focus === 'function') cell.focus();
  }

  /** One list row: name (with the resolved app label beside a package folder), date, size. */
  private rowFor(entry: FsEntryRow): HTMLElement {
    const row = document.createElement('div');
    row.className = 'files-row';
    row.setAttribute('role', 'row');

    const name = document.createElement('span');
    name.className = 'files-cell-name';
    const glyph = document.createElement('span');
    glyph.className = 'files-glyph';
    glyph.setAttribute('aria-hidden', 'true');
    glyph.textContent = entry.dir ? '▸' : '·';
    const text = document.createElement('span');
    // `name` is the real path component and stays that way — prettifying it breaks navigation.
    // A package-shaped folder that resolves to an installed app carries `displayName` beside it,
    // and that is what goes in the muted second line, never in place of the name.
    text.textContent = entry.name;
    name.append(glyph, text);
    if (entry.displayName && entry.displayName !== entry.name) {
      const label = document.createElement('span');
      label.className = 'files-cell-app';
      label.textContent = entry.displayName;
      name.append(label);
    }

    const date = document.createElement('span');
    date.className = 'files-cell-date';
    date.textContent = entry.mtimeMs
      ? new Date(entry.mtimeMs).toLocaleString([], {
          day: 'numeric',
          month: 'short',
          year: 'numeric',
          hour: '2-digit',
          minute: '2-digit',
        })
      : '';

    const size = document.createElement('span');
    size.className = 'files-cell-size';
    size.textContent = entry.dir ? '—' : fileBytes(entry.size);

    row.append(name, date, size);
    return row;
  }

  /**
   * One grid tile. A picture only where the phone sent one (`fs.thumb`, images and videos only);
   * every other file is a neutral badge carrying its real extension — never a stand-in image.
   */
  private tileFor(entry: FsEntryRow): HTMLElement {
    const tile = document.createElement('div');
    tile.className = 'files-tile';
    tile.setAttribute('role', 'gridcell');
    tile.title = entry.name;
    const art = document.createElement('div');
    art.className = 'files-tile-art';
    const thumb = this.thumbFor(entry);
    if (thumb) {
      const img = document.createElement('img');
      img.className = 'files-tile-thumb';
      img.src = `data:image/jpeg;base64,${thumb}`;
      img.alt = '';
      art.append(img);
    } else if (entry.dir) {
      art.classList.add('is-folder');
      art.append(iconSvg('files', 28));
    } else {
      const badge = document.createElement('span');
      badge.className = 'files-tile-badge';
      badge.textContent = fileBadge(entry);
      art.append(badge);
    }
    const name = document.createElement('span');
    name.className = 'files-tile-name';
    name.textContent = entry.name;
    const meta = document.createElement('span');
    meta.className = 'files-tile-meta';
    meta.textContent = entry.dir ? (entry.displayName ?? 'Folder') : fileBytes(entry.size);
    tile.append(art, name, meta);
    return tile;
  }

  /** Selection, open, and drag to Finder — identical for a row and a tile. */
  private wireEntry(cell: HTMLElement, entry: FsEntryRow): void {
    if (this.selectedIds.has(entry.id)) {
      cell.classList.add('is-selected');
      cell.setAttribute('aria-selected', 'true');
    } else {
      cell.setAttribute('aria-selected', 'false');
    }
    // Keyboard: one tab stop for the whole listing, and a name that says what the row is.
    cell.tabIndex = entry.id === this.focusId ? 0 : -1;
    cell.dataset.id = entry.id;
    cell.setAttribute(
      'aria-label',
      entry.dir
        ? `${entry.name}, folder`
        : `${entry.name}, ${fileBytes(entry.size)}` +
          (entry.mtimeMs ? `, modified ${new Date(entry.mtimeMs).toLocaleDateString()}` : ''),
    );
    cell.addEventListener('focus', () => {
      this.focusId = entry.id;
    });
    cell.addEventListener('keydown', (event) => this.onEntryKey(event as KeyboardEvent, entry));
    cell.addEventListener('click', (event) => {
      this.focusId = entry.id;
      this.selectOn(entry, event as MouseEvent);
      this.render();
      this.prefetchSelection();
    });
    cell.addEventListener('dblclick', () => {
      if (entry.dir) void this.openPath(this.path ? `${this.path}/${entry.name}` : entry.name);
      else void this.copyToMac(entry);
    });

    // Drag to Finder. A folder is never draggable — `fs.transfer` moves one file and a folder
    // copy is a loop the Mac would have to drive, which is a transfer queue and not this.
    if (entry.dir) return;
    const local = this.localOf(entry.id);
    cell.draggable = true;
    if (local) cell.classList.add('is-local');
    // The wait, at the row rather than only in the detail card. A selected row whose bytes are
    // still arriving is the one state where a drag will be refused, so it is the one state that
    // has to be legible without reading the card on the other side of the pane.
    if (this.isCopying(entry.id)) {
      cell.classList.add('is-copying');
      cell.setAttribute('aria-busy', 'true');
    }
    cell.addEventListener('dragstart', (event) => {
      // Dragging a row that is not in the selection drags **that row**, and makes it the
      // selection — the behaviour every file manager has, and the one that avoids a drag
      // quietly carrying rows the user selected somewhere further up the table.
      const dragging = this.selectedIds.has(entry.id) ? this.selectedFiles() : [entry];

      const ready = dragging.filter((e) => this.localOf(e.id) !== undefined);
      if (ready.length !== dragging.length) {
        // **The drag is cancelled, and the copies start.** Finder needs files that exist at the
        // instant the gesture begins; awaiting them here would hand it nothing and look like a
        // drag that did not register. Partial is not an option either — handing over the ready
        // half of a selection is a silent wrong answer, which is defect 56's shape.
        event.preventDefault();
        for (const e of dragging) {
          if (this.prefetchable(e)) void this.copyToMac(e);
        }
        return;
      }

      // `startDrag` must be called while this handler is still on the stack — the bridge sends
      // rather than invokes, and nothing here may be awaited.
      event.preventDefault();
      this.bridge.fsDrag(dragging.map((e) => this.localOf(e.id)!));
    });
  }

  /**
   * Grid thumbnails, batched at the phone's cap by the main process, asked **once** per id —
   * including when the answer is "none" — and only for images and videos, which are the only files
   * the phone can make one for. Redraws once when any arrive.
   */
  private requestGridThumbs(shown: FsEntryRow[]): void {
    if (this.selectedRoot === null) return;
    const rootId = this.selectedRoot;
    const wanted = shown.filter((e) => mayHaveThumbnail(e) && !this.thumbAsked.has(pullKey(rootId, e.id))).map((e) => e.id);
    if (wanted.length === 0) return;
    for (const id of wanted) this.thumbAsked.add(pullKey(rootId, id));
    void this.bridge.fsThumbs({ rootId, ids: wanted }).then((result) => {
      if (!result.ok || !result.entries || this.selectedRoot !== rootId) return;
      let arrived = 0;
      for (const [id, data] of result.entries) {
        this.thumbCache.set(pullKey(rootId, id), data);
        arrived += 1;
      }
      if (arrived > 0 && this.viewMode === 'grid') this.render();
    });
  }

  private renderDetail(): void {
    this.renderTransfers();
    this.detail.replaceChildren();

    // A send being confirmed, or running, owns the column: it is what the person just did, and a
    // file's details beside it would compete with the one decision on screen.
    if (this.pendingSend !== null) {
      this.renderSendConfirm(this.pendingSend);
      this.markArrival('confirm');
      return;
    }
    if (this.batch !== null) {
      this.renderSendBatch(this.batch);
      this.markArrival('batch');
      // Defect 162: a send still running owns the column — its Stop is the decision on screen. A
      // *settled* send is a result: it stays on show with its Done, but a file selected afterwards gets
      // its own details and controls beneath it, so a pull started then can be paused or cancelled
      // without first dismissing a card about a different transfer.
      // Defect 267: a send holding only paused files has no decision in progress either — its Resume
      // stays on its card and its row, and Send stays held (the drop zone says why).
      const holdsColumn = !sendBatchSettled(this.batch) && !sendBatchOnlyPaused(this.batch);
      if (holdsColumn || (this.selected === null && this.selectedIds.size <= 1)) return;
    } else {
      this.lastCard = null;
    }

    // More than one row selected: the card describes the *set*, because describing one of them and
    // acting on all of them is the mismatch that makes a multi-file drag feel like it misfired.
    if (this.selectedIds.size > 1) {
      const files = this.selectedFiles();
      const summary = multiSelectionSummary({
        files: files.length,
        totalBytes: files.reduce((sum, e) => sum + e.size, 0),
        prefetchMax: FilesView.PREFETCH_MAX_FILES,
        perFileOverheadMs: FilesView.PULL_OVERHEAD_MS,
        overCap: files.filter((e) => !(e.size >= 0 && e.size <= PREFETCH_MAX_BYTES)).length,
      });

      const title = document.createElement('h3');
      title.className = 'files-detail-title';
      title.textContent = summary.headline;

      const note = document.createElement('p');
      note.className = 'files-detail-note';
      note.textContent = summary.note;

      const copied = files.filter((e) => this.localOf(e.id) !== undefined).length;
      const ready = document.createElement('p');
      ready.className = 'files-detail-note';
      // The denominator, so "3 ready" cannot be read as "3 left to go".
      ready.textContent = `${copied} of ${files.length} on this Mac.`;

      const button = document.createElement('button');
      button.className = 'files-detail-action';
      button.textContent =
        copied === files.length ? 'Drag them to Finder' : `Copy ${files.length - copied} to this Mac`;
      button.disabled = copied === files.length;
      button.addEventListener('click', () => {
        for (const e of files) {
          if (this.prefetchable(e)) void this.copyToMac(e);
        }
      });

      this.detail.append(title, note, ready, button);
      return;
    }

    const entry = this.selected;
    if (!entry) {
      // The shared empty state (component 11), not a stray sentence.
      this.detail.append(
        stateBlock({
          kind: 'empty',
          icon: 'files',
          headline: 'Nothing selected',
          body: 'Choose a file to see its details, save it to this Mac, or reveal it in Finder.',
        }),
      );
      return;
    }
    const title = document.createElement('h3');
    title.className = 'files-detail-title';
    title.textContent = entry.name;
    this.detail.append(title);

    // F-2, which needed the protocol. The image is drawn only when the bytes are already here —
    // never a spinner that may never resolve, and never a box for a file that has no thumbnail,
    // because most files do not and an empty frame on every `.txt` is worse than no frame.
    const cached = this.thumbFor(entry);
    if (cached) {
      const img = document.createElement('img');
      img.className = 'files-detail-thumb';
      img.src = `data:image/jpeg;base64,${cached}`;
      // Its own dimensions, so a thumbnail is never drawn larger than it was made — the Photos pane
      // upscaled one two and a half times and it looked like a rendering bug in the encoder.
      img.alt = '';
      this.detail.append(img);
    }
    void this.requestThumb(entry);

    const facts: Array<[string, string]> = [
      ['Kind', entry.dir ? 'Folder' : entry.mime],
      ['Size', entry.dir ? '—' : fileBytes(entry.size)],
      [
        'Modified',
        entry.mtimeMs ? new Date(entry.mtimeMs).toLocaleString() : 'not reported by the phone',
      ],
    ];
    const grid = document.createElement('dl');
    grid.className = 'files-detail-facts';
    for (const [key, value] of facts) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      grid.append(dt, dd);
    }
    this.detail.append(grid);

    if (entry.dir) return;

    const local = this.localOf(entry.id);
    const button = document.createElement('button');
    button.className = 'files-detail-action';
    button.type = 'button';
    // A stable accessibility name, because a coordinate is a guess about a layout that is still
    // moving — `CLAUDE.md`'s first driving rule, met by giving the target a name rather than by
    // remembering a pixel.
    button.id = 'files-copy-to-mac';
    const key = this.selectedRoot === null ? null : pullKey(this.selectedRoot, entry.id);
    const paused = key ? this.paused.get(key) : undefined;
    const running = key ? this.pullIds.get(key) : undefined;
    if (this.isCopying(entry.id)) {
      button.textContent = 'Copying…';
      button.disabled = true;
    } else if (paused) {
      button.textContent = 'Resume';
      button.setAttribute('aria-label', `Resume copying ${entry.name} to this Mac`);
    } else if (local) {
      button.textContent = 'Copy again';
    } else {
      button.textContent = 'Copy to Mac';
    }
    button.addEventListener('click', () => {
      // Copy again keeps the copy it would replace until a new one has actually arrived (defect 163);
      // deleting it first left the pane with no copy at all when the new attempt failed.
      void this.copyToMac(entry, local !== undefined);
    });
    this.detail.append(button);

    // `fs.blocks` (owner decision D2): Pause keeps what has arrived, Cancel deletes only this copy's part.
    const control = (id: string, label: string, aria: string, act: () => void): void => {
      const b = document.createElement('button');
      b.className = 'files-detail-action';
      b.type = 'button';
      b.id = id;
      b.textContent = label;
      b.setAttribute('aria-label', aria);
      b.addEventListener('click', act);
      this.detail.append(b);
    };
    const progress = key ? this.pullProgress.get(key) : undefined;
    if (this.isCopying(entry.id) && progress) {
      // What the phone says it has sent — the far end's own count, labelled as such; the Mac's check of
      // what arrived is the outcome line. Never an indeterminate bar (see the send card).
      const block = document.createElement('div');
      block.className = 'files-detail-note';
      block.id = 'files-pull-progress';
      const now = this.clock();
      // Only once bytes are being counted: before that there is no figure to go stale (as a send).
      if (!progress.verifying && progress.bytes > 0) this.watchPace();
      if (!progress.verifying && progress.total > 0) {
        const bar = document.createElement('progress');
        bar.className = 'files-send-bar';
        bar.setAttribute('max', String(progress.total));
        bar.setAttribute('value', String(Math.min(progress.bytes, progress.total)));
        bar.setAttribute('aria-label', pullProgressText(progress, now, this.advertised));
        block.append(bar);
      }
      const words = document.createElement('p');
      words.textContent = pullProgressText(progress, now, this.advertised);
      block.append(words);
      this.detail.append(block);
    }
    if (this.isCopying(entry.id) && running && this.bridge.fsPullStop) {
      const stop = this.bridge.fsPullStop.bind(this.bridge);
      control('files-pull-pause', 'Pause', `Pause copying ${entry.name}; what has arrived is kept`, () => void stop({ transferId: running, how: 'pause' }));
      control('files-pull-cancel', 'Cancel', `Cancel copying ${entry.name}; the part received is deleted`, () => {
        const key = this.keyFor(entry.id);
        if (key !== null) this.withdrawPrefetch(key);
        void stop({ transferId: running, how: 'cancel' });
      });
    } else if (paused && !this.isCopying(entry.id)) {
      const pausedNote = document.createElement('p');
      pausedNote.className = 'files-detail-note';
      pausedNote.id = 'files-pull-paused';
      pausedNote.textContent = pausedSentence(paused.verifiedBytes, paused.size);
      this.detail.append(pausedNote);
      if (this.bridge.fsCancelPaused && this.selectedRoot !== null) {
        const cancel = this.bridge.fsCancelPaused.bind(this.bridge);
        const rootId = this.selectedRoot;
        control('files-pull-cancel-paused', 'Cancel', `Cancel the paused copy of ${entry.name}; the part received is deleted`, () => {
          this.withdrawPrefetch(pullKey(rootId, entry.id));
          void cancel({ rootId, id: entry.id }).then(() => {
            this.lastPull = { ok: true, text: `${entry.name} — cancelled. The part that had arrived was deleted.` };
            return this.refreshPaused();
          });
        });
      }
    }

    const note = document.createElement('p');
    note.className = 'files-detail-note';
    note.id = 'files-drag-note';
    // Two sentences, and which one shows is the whole state. The unavailable case says what to do
    // rather than what is missing.
    note.textContent = dragReadinessText(local, entry.size);
    this.detail.append(note);

    // A success's sentence says the copy is here; while that copy's path is being checked it is not
    // drawn, for the same reason the row's *On this Mac* is not (defect 249).
    const pulled = this.lastPull?.localPath;
    const pending = pulled !== undefined && [...this.localChecking].some((k) => this.localCopies.get(k) === pulled);
    if (this.lastPull && !pending) {
      const status = document.createElement('p');
      status.className = 'files-detail-note';
      status.classList.toggle('is-error', !this.lastPull.ok);
      status.textContent = this.lastPull.text;
      this.detail.append(status);
    }
  }

  /** The confirmation: phone, folder, count, total, and the collision rule — then Send or Cancel. */
  /** Which send card was drawn last, so the arrival plays once per card and not on each redraw. */
  private lastCard: 'confirm' | 'batch' | null = null;

  /**
   * One frame of `.is-arriving`, then removed — only when the card is new. Progress events redraw the
   * batch card several times a second; replaying the entrance on each would be motion for nothing.
   */
  private markArrival(kind: 'confirm' | 'batch'): void {
    if (this.lastCard === kind) return;
    this.lastCard = kind;
    const card = this.detail.querySelector('.files-send');
    if (!card) return;
    card.classList.add('is-arriving');
    card.classList.add('motion-fade');
    // After the next paint, the same shape as `overview.ts`'s `afterNextPaint`; with no paint loop
    // (the view test's DOM double) the mark comes off at once and the card simply is there.
    const settle = () => card.classList.remove('is-arriving');
    if (typeof requestAnimationFrame !== 'function') settle();
    else requestAnimationFrame(() => requestAnimationFrame(settle));
  }

  private renderSendConfirm(files: Array<{ source: string; name: string; size: number }>): void {
    const card = document.createElement('section');
    card.className = 'files-send';
    card.setAttribute('aria-label', 'Send to phone');

    const title = document.createElement('h3');
    title.className = 'files-detail-title';
    const total = files.reduce((sum, f) => sum + f.size, 0);
    title.textContent = files.length === 0
      ? 'Nothing to send'
      : `Send ${files.length} file${files.length === 1 ? '' : 's'} to ${this.phoneName}?`;
    card.append(title);

    const facts = document.createElement('dl');
    facts.className = 'files-detail-facts';
    for (const [key, value] of [
      ['To', this.crumbLabel()],
      ['Total', fileBytes(total)],
    ] as const) {
      const dt = document.createElement('dt');
      dt.textContent = key;
      const dd = document.createElement('dd');
      dd.textContent = value;
      facts.append(dt, dd);
    }
    card.append(facts);

    if (files.length > 0) {
      const list = document.createElement('ul');
      list.className = 'files-send-list';
      const SHOWN = 6;
      for (const f of files.slice(0, SHOWN)) {
        const li = document.createElement('li');
        li.className = 'files-send-item';
        const name = document.createElement('span');
        name.className = 'files-send-name';
        name.textContent = f.name;
        const size = document.createElement('span');
        size.className = 'files-send-meta';
        size.textContent = fileBytes(f.size);
        li.append(name, size);
        list.append(li);
      }
      if (files.length > SHOWN) {
        const more = document.createElement('li');
        more.className = 'files-send-more';
        more.textContent = `and ${files.length - SHOWN} more`;
        list.append(more);
      }
      card.append(list);
    }

    const notes: string[] = [];
    if (this.pendingSkipped > 0) {
      notes.push(
        `${this.pendingSkipped} item${this.pendingSkipped === 1 ? ' was' : 's were'} left out — ` +
          'only files saved on this Mac can be sent, not folders or items dragged from an app.',
      );
    }
    notes.push(
      'Nothing on the phone is replaced. A name that is already there arrives as “name (2)”.',
    );
    for (const text of notes) {
      const p = document.createElement('p');
      p.className = 'files-detail-note';
      p.textContent = text;
      card.append(p);
    }

    const actions = document.createElement('div');
    actions.className = 'files-send-actions';
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.className = 'button';
    cancel.id = 'files-send-cancel';
    cancel.textContent = 'Cancel';
    cancel.addEventListener('click', () => this.cancelOffer());
    actions.append(cancel);
    if (files.length > 0) {
      const send = document.createElement('button');
      send.type = 'button';
      send.className = 'button primary-action';
      send.id = 'files-send-confirm';
      send.textContent = 'Send';
      send.addEventListener('click', () => void this.confirmSend());
      actions.append(send);
    }
    card.append(actions);
    this.detail.append(card);
  }

  private renderSendBatch(batch: SendBatch): void {
    const now = this.clock();
    const summary = sendBatchSummary(batch, now, this.advertised);
    const settled = sendBatchSettled(batch);
    // A stall sends no events, so nothing would redraw the card into *Waiting…* (defect 233). Only
    // once bytes have reached the phone: before that there is no figure to go stale.
    if (!settled && batch.items.some((i) => (i.phase === 'sending' || i.phase === 'confirming') && i.delivered > 0)) {
      this.watchPace();
    }

    const card = document.createElement('section');
    card.className = 'files-send';
    card.setAttribute('aria-label', 'Sending to phone');
    card.dataset.state = settled ? (summary.failed > 0 ? 'partial' : 'done') : 'sending';

    const title = document.createElement('h3');
    title.className = 'files-detail-title';
    title.textContent = summary.headline;
    card.append(title);

    // One bar for the batch, from bytes the phone reported. `progress` with a real value — never an
    // indeterminate bar: a small file emits no progress at all, and then the bar simply jumps.
    const bar = document.createElement('progress');
    bar.className = 'files-send-bar';
    bar.max = 1;
    bar.value = summary.fraction;
    bar.setAttribute('aria-label', `${Math.round(summary.fraction * 100)}% delivered to the phone`);
    card.append(bar);

    const detail = document.createElement('p');
    detail.className = 'files-detail-note';
    detail.textContent = summary.detail;
    if (summary.pace) {
      // The phone's speed and the time left for the batch — or the reconnect hold. Absent when
      // there is no reading; never a zero.
      const pace = document.createElement('p');
      pace.className = 'files-detail-note';
      pace.id = 'files-send-pace';
      pace.textContent = summary.pace;
      card.append(pace);
    }
    card.append(detail);

    const list = document.createElement('ul');
    list.className = 'files-send-list';
    for (const item of batch.items) {
      const li = document.createElement('li');
      li.className = 'files-send-item';
      li.dataset.phase = item.phase;
      const name = document.createElement('span');
      name.className = 'files-send-name';
      name.textContent = item.name;
      const status = sendItemStatus(item, now, this.advertised, batch);
      const meta = document.createElement('span');
      meta.className = `files-send-meta is-${status.tone}`;
      // A glyph only where the state has settled one way or the other; in flight, the bar says it.
      if (status.tone === 'good') meta.append(iconSvg('check', 12));
      if (status.tone === 'bad') meta.append(iconSvg('alert', 12));
      meta.append(document.createTextNode(status.text));
      li.append(name, meta);
      if ((item.phase === 'sending' || item.phase === 'confirming') && item.size > 0) {
        const own = document.createElement('progress');
        own.className = 'files-send-bar files-send-bar--item';
        own.max = item.size;
        own.value = item.delivered;
        li.append(own);
      }
      list.append(li);
    }
    card.append(list);

    const actions = document.createElement('div');
    actions.className = 'files-send-actions';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'button';
    if (settled) {
      button.id = 'files-send-done';
      button.textContent = 'Done';
      button.addEventListener('click', () => this.dismissBatch());
    } else {
      button.id = 'files-send-stop';
      button.textContent = 'Stop';
      button.addEventListener('click', () => void this.stopBatch());
    }
    actions.append(button);
    card.append(actions);

    if (!settled && batch.items.some((i) => i.phase === 'sending' || i.phase === 'confirming')) {
      const note = document.createElement('p');
      note.className = 'files-detail-note';
      note.textContent =
        'Stopping keeps what has arrived as a partial file on the phone; sending the same file again resumes it.';
      card.append(note);
    }
    this.detail.append(card);
  }

}

/** What each item is doing, in the phone's words where the phone has said something. */
function sendItemStatus(
  item: SendItem,
  nowMs?: number,
  linkUp = true,
  /** Row 6: where a cancelled file's partial lives, for naming it. */
  batch?: { destination: string; partialsHidden: boolean },
): { text: string; tone: 'neutral' | 'live' | 'good' | 'bad' } {
  // Row 6: asked, not yet answered. The phone acks a cancel after only flagging the stream, and a
  // file whose bytes were all written can still commit — so this says it is waiting for the answer.
  if (item.cancelRequested && (item.phase === 'sending' || item.phase === 'confirming')) {
    return { text: 'Cancelling — waiting for the phone to say whether it stopped', tone: 'live' };
  }
  if (item.cancelRequested && item.phase === 'cancelled') {
    return { text: sendCancelledText(item, batch ?? { destination: 'the folder it was going to', partialsHidden: false }, fileBytes), tone: 'neutral' };
  }
  // B2: a pause asked and not yet answered, or a file paused.
  if ((item.pauseRequested && item.phase === 'sending') || item.phase === 'paused') {
    return {
      text: sendPausedText(item, batch ?? { destination: 'the folder it was going to', partialsHidden: false }, fileBytes),
      tone: item.pauseRequested ? 'live' : 'neutral',
    };
  }
  // B2: after a resume, the phone's agreed offset says whether it picked up or started again.
  const resumeNote = sendResumeNote(item, fileBytes);
  if (resumeNote && (item.phase === 'sending' || item.phase === 'confirming')) {
    const rest = sendItemStatus({ ...item, resumed: false }, nowMs, linkUp, batch);
    return { text: `${resumeNote} · ${rest.text}`, tone: rest.tone };
  }
  switch (item.phase) {
    case 'queued':
      return { text: 'Waiting', tone: 'neutral' };
    case 'sending':
    case 'confirming':
      // Both phases draw the **phone's** count. `confirming` means this Mac has finished writing,
      // which happens long before the phone has received the bytes — so while the phone is still
      // counting, the count is what is true; once it has all of them, the verdict is what is owed.
      if (item.delivered > 0 && item.delivered < item.size) {
        const pace = paceText(item.pace, false, nowMs, linkUp);
        return {
          text: `${fileBytes(item.delivered)} of ${fileBytes(item.size)} on the phone` + (pace ? ` · ${pace}` : ''),
          tone: 'live',
        };
      }
      // Every size is hashed before its first byte, so the phone can check what lands. A large
      // file spends visible seconds here; say what is happening rather than "Starting…".
      if (item.phase === 'sending' && !item.transferId && item.checked > 0 && item.checked < item.size) {
        return { text: `Checking ${fileBytes(item.checked)} of ${fileBytes(item.size)} before sending`, tone: 'live' };
      }
      return {
        text: item.phase === 'sending' ? 'Starting…' : 'Waiting for the phone to confirm',
        tone: 'live',
      };
    case 'waiting':
      return { text: 'Connection dropped — trying again for a few seconds', tone: 'live' };
    case 'arrived': {
      // Its average over the phone's own elapsed time, or the "too quickly" line under a second
      // (defect 234). A resume from a kept partial says neither.
      const pace = paceFinishedText(item.pace, {
        bytes: item.delivered,
        elapsedMs: item.elapsedMs,
        startOffset: item.startOffset,
      });
      return {
        text:
          (item.cancelLate ? 'Already finished — it arrived before the cancel reached the phone. ' : '') +
          (item.pauseLate ? 'Already finished — it arrived before the pause reached the phone. ' : '') +
          (item.sentAs && item.sentAs !== item.name ? `Arrived as ${item.sentAs}` : 'Arrived') +
          (item.verified ? ' · checksum matched' : ' · not checksummed') +
          (pace ? ` · ${pace.charAt(0).toLowerCase()}${pace.slice(1)}` : ''),
        tone: 'good',
      };
    }
    case 'failed':
      return { text: item.reason ?? 'Failed', tone: 'bad' };
    case 'cancelled':
      return { text: item.reason ?? 'Stopped', tone: 'neutral' };
  }
}

/**
 * A per-viewer convenience — the view and sort someone last chose. `localStorage` can be absent or
 * throw (a private profile, cleared site data), so a failed read is the default and a failed write
 * is nothing: the pane never depends on it.
 */
function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const value = globalThis.localStorage?.getItem(key);
    return allowed.includes(value as T) ? (value as T) : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string): void {
  try {
    globalThis.localStorage?.setItem(key, value);
  } catch {
    // Remembering is a convenience; forgetting is not a failure.
  }
}

function fileBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB'];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/**
 * Builds the pane, or returns null if its elements are not in the document.
 *
 * The bridge is **passed in** rather than reached for. The first version of this function looked up
 * a global by name and got `undefined` — the bridge is exposed as `connect`, not `connectSuite` —
 * and the pane then rendered nothing at all, silently, because a null view has no error path. A
 * parameter cannot be spelled wrong without the compiler saying so.
 */
function createFilesView(bridge: FilesBridge): FilesView | null {
  const banner = document.getElementById('files-banner');
  const rail = document.getElementById('files-roots');
  const hint = document.getElementById('files-grant-hint');
  const wall = document.getElementById('files-wall');
  const crumbs = document.getElementById('files-crumbs');
  const state = document.getElementById('files-state');
  const table = document.getElementById('files-table');
  const footer = document.getElementById('files-footer');
  const drop = document.getElementById('files-drop');
  const detail = document.getElementById('files-detail');
  const tools = document.getElementById('files-tools');
  const transfers = document.getElementById('files-transfers');
  if (
    !banner || !rail || !hint || !wall || !crumbs || !state || !table || !footer || !drop || !detail
  ) {
    return null;
  }
  return new FilesView(
    bridge, banner, rail, hint, wall, crumbs, state, table, footer, drop, detail, tools, transfers,
  );
}

/**
 * The page's `window.connect`, as far as the Files pane reaches it: the preload's calls under their
 * own names, and the event subscriptions the pane consumes. Every call here is always exposed by the
 * preload, so none is optional on this side — only the view's bridge treats some as optional, for
 * doubles.
 */
interface FilesConnect {
  fsRoots: FilesBridge['fsRoots'];
  fsList: FilesBridge['fsList'];
  fsSend: FilesBridge['fsSend'];
  fsPickSend: NonNullable<FilesBridge['fsPickSend']>;
  fsCancel: NonNullable<FilesBridge['fsCancel']>;
  fsSendAbort: NonNullable<FilesBridge['fsSendAbort']>;
  pathForFile: NonNullable<FilesBridge['pathForFile']>;
  fsConfirmDrop: NonNullable<FilesBridge['fsConfirmDrop']>;
  fsPull: FilesBridge['fsPull'];
  fsPullStop: NonNullable<FilesBridge['fsPullStop']>;
  fsPausedPulls: NonNullable<FilesBridge['fsPausedPulls']>;
  fsCancelPaused: NonNullable<FilesBridge['fsCancelPaused']>;
  fsDrag: FilesBridge['fsDrag'];
  fsThumbs: FilesBridge['fsThumbs'];
  fsLocalPresent: NonNullable<FilesBridge['fsLocalPresent']>;
  onPushAgreed(callback: (agreed: Parameters<FilesView['onPushAgreed']>[0]) => void): void;
  onPushChecking(callback: (checking: Parameters<FilesView['onPushChecking']>[0]) => void): void;
  onPullAgreed(callback: (info: Parameters<FilesView['onPullAgreed']>[0]) => void): void;
  onPullFinished(callback: (info: Parameters<FilesView['onPullFinished']>[0]) => void): void;
  onMessage(callback: (envelope: unknown) => void): void;
  onStatus(callback: (status: { deviceName?: string | null }) => void): void;
}

/**
 * The Files pane's bridge, built from the page's `connect` — **the one the running app uses**.
 *
 * It lives here rather than as an object literal in `renderer.ts` so a test can call it: that literal
 * was top-level code no test could reach, and it omitted Pause, Resume and Cancel's three calls while
 * every Files-pane test passed, because each test built its own bridge that had them (defect 156).
 */
function filesBridgeFrom(connect: FilesConnect): FilesBridge {
  return {
    fsRoots: () => connect.fsRoots(),
    fsList: (options) => connect.fsList(options),
    fsSend: (options) => connect.fsSend(options),
    fsPickSend: () => connect.fsPickSend(),
    fsCancel: (options) => connect.fsCancel(options),
    fsSendAbort: (options) => connect.fsSendAbort(options),
    pathForFile: (file) => connect.pathForFile(file),
    fsConfirmDrop: (paths) => connect.fsConfirmDrop(paths),
    fsPull: (options) => connect.fsPull(options),
    fsPullStop: (options) => connect.fsPullStop(options),
    fsPausedPulls: () => connect.fsPausedPulls(),
    fsCancelPaused: (options) => connect.fsCancelPaused(options),
    fsDrag: (paths) => connect.fsDrag(paths),
    fsThumbs: (options) => connect.fsThumbs(options),
    fsLocalPresent: (copies) => connect.fsLocalPresent(copies),
  };
}

/**
 * Overview's **Send files** button, wired to the Files pane's own send (`sendToReceivedFiles`, which
 * is [FilesView.pickAndOffer]) — a second door, not a second implementation. Here rather than in
 * `renderer.ts` so `filesView.test.ts` can press it. The send starts before the route so the pane's
 * first load is aimed at Received files rather than at whatever it would have opened.
 */
function wireOverviewSend(
  button: HTMLElement,
  view: Pick<FilesView, 'sendToReceivedFiles'>,
  route: (id: string) => void,
): void {
  button.addEventListener('click', () => {
    if ((button as HTMLButtonElement).disabled) return;
    const sending = view.sendToReceivedFiles();
    route('files');
    void sending;
  });
}
(globalThis as Record<string, unknown>).wireOverviewSend = wireOverviewSend;

/**
 * The Files pane's event subscriptions, on the view the page built. A send is drawn from the phone's
 * own events: the id arrives the moment the phone acks, then every `fs.transfer.progress`/`done` for
 * it is routed here; the pane ignores ids it does not hold, so a pull or a photo passing through
 * changes nothing. A block pull's agreement is what lets Pause and Cancel name it.
 */
function wireFilesEvents(connect: FilesConnect, view: FilesView): void {
  connect.onPushAgreed((agreed) => view.onPushAgreed(agreed));
  connect.onPushChecking((checking) => view.onPushChecking(checking));
  connect.onPullAgreed((info) => view.onPullAgreed(info));
  connect.onPullFinished((info) => view.onPullFinished(info));
  connect.onMessage((envelope) => view.onTransferEvent(envelope));
  connect.onStatus((status) => view.setPhoneName(status.deviceName));
}

/**
 * What a finished pull says about how it was checked — three different facts, three sentences. A
 * block-verified pull (`fs.blocks`) had no digest agreed *before* the copy, so it must not borrow the
 * pre-hash sentence; and an unverified pull must never be dressed as either (defect 56 in reverse).
 */
function pullCheckSentence(result: { verified?: boolean; verifiedBy?: 'prehash' | 'blocks' }): string {
  if (result.verified === true && result.verifiedBy === 'blocks') {
    return 'Verified block by block: every part matched what the phone read, and the file did not change while it was copied.';
  }
  if (result.verified === true) return 'Its checksum matched the one agreed before the copy.';
  return 'No checksum was agreed in advance, so nothing compared the bytes.';
}
(globalThis as Record<string, unknown>).pullCheckSentence = pullCheckSentence;

function pullKey(rootId: string, id: string): string {
  return `${rootId}\u0000${id}`;
}

/** What a paused block pull has kept, in the units a person reads. */
interface PullProgress { bytes: number; total: number; verifying: boolean; pace: TransferPace }

/** A pull's progress in words: the phone's count, a fraction only with its bytes beside it. */
function pullProgressText(p: PullProgress, nowMs?: number, linkUp = true): string {
  if (p.verifying) return `The phone is re-checking what already arrived: ${fileBytes(p.bytes)} so far.`;
  if (p.total <= 0) return `The phone has sent ${fileBytes(p.bytes)}.`;
  const percent = Math.floor((Math.min(p.bytes, p.total) * 100) / p.total);
  // The speed and time left only when the phone gave a reading — never a zero in its place.
  // A stall or a link that is down reads *Waiting…* — the send's rule, not a second one (defect 250).
  const pace = paceText(p.pace, false, nowMs, linkUp);
  const tail = pace === null ? '' : pace.endsWith('…') ? ` ${pace}` : ` ${pace}.`;
  return `The phone has sent ${fileBytes(p.bytes)} of ${fileBytes(p.total)} (${percent}%).` + tail;
}

function pausedSentence(verifiedBytes: number, size: number): string {
  // Facts only: what to do next is said once, by the outcome line (defect 165).
  return `Paused: ${fileBytes(verifiedBytes)} of ${fileBytes(size)} is on this Mac, checked block by block.`;
}

/** How often a held send batch looks at the connection and the clock. */
const HOLD_TICK_MS = 500;

/** How often an unsettled send card is redrawn, so a stall becomes *Waiting…* without an event. */
const PACE_TICK_MS = 1_000;

/** A pull the connection interrupted: the only outcome the reconnect hold applies to. */
function pullHoldApplies(result: PullResult): boolean {
  return result.paused === true && result.stoppedBy === 'interruption';
}

/**
 * A pull's outcome as worded `sinceMs` after it ended.
 *
 * For the first [RECONNECT_HOLD_MS] after an interruption the pull is not called stopped: the Mac
 * is reconnecting, and a pull interrupted this recently continues by itself when the phone is
 * back. After that it is the interruption [pullOutcomeText] has always described.
 *
 * Row 9: a finished copy says what it averaged over the main process's elapsed time, or that it was
 * too quick under a second — by [paceFinishedText], the same rule a send's *Arrived* line uses. A copy
 * that continued from a kept part says neither: the bytes before the resume were not timed, so
 * dividing the whole file by this run's seconds would overstate the speed.
 */
function pullOutcomeTextAt(name: string, result: PullResult, sinceMs: number, pace: TransferPace): string {
  if (pullHoldApplies(result) && reconnectHoldActive(0, sinceMs)) {
    return `${name}: the connection dropped. Reconnecting — the copy continues by itself when the phone is back. What had arrived is kept.`;
  }
  const finished = result.ok
    ? paceFinishedText(pace, {
        bytes: result.bytes ?? 0,
        elapsedMs: result.elapsedMs ?? null,
        startOffset: result.resumedFrom ?? 0,
      })
    : null;
  return pullOutcomeText(name, result) + (finished ? ` ${finished}.` : '');
}

/**
 * The sentence for how a pull ended — one home for every outcome, so a paused, cancelled, changed or
 * low-space pull is never worded as a failure it was not, and a success never claims a check that did
 * not happen ([pullCheckSentence]).
 */
function pullOutcomeText(name: string, result: PullResult): string {
  // A reason is a clause from the main process ("the phone closed after 0 of 109051904 bytes") and may
  // carry no full stop; the next sentence must not run on from it (defect 158, seen on hardware).
  const reason = (fallback: string): string => {
    const r = (result.reason ?? fallback).trim();
    return /[.!?]$/.test(r) ? r : `${r}.`;
  };
  if (result.ok) {
    // "Started again" only for a restart that happened: the phone refused the resume and the pull
    // began again at byte 0 (defect 165). A resume is not a restart, and a first pull is neither.
    const restart = result.restarted
      ? (result.restarted.why === 'source-changed'
        ? ' The file changed on the phone since it paused, so it started again from the beginning.'
        : ' It started again from the beginning.')
      : '';
    return `${name} is on this Mac — drag it to Finder from here. ${pullCheckSentence(result)}` +
      (result.resumedFrom ? ' It continued from where it had paused.' : restart);
  }
  if (result.cancelled) return `${name} — cancelled. Nothing was saved, and the part that had arrived was deleted.`;
  if (result.paused && result.noSpace) {
    return `${name} paused — ${reason('this Mac is running out of space.')} What had arrived is kept; free some space, then choose Resume.`;
  }
  // Defect 165: each stop is worded once — who stopped it, that what arrived is kept, and how it goes on.
  if (result.paused && result.stoppedBy === 'person') return `${name} paused. What had arrived is kept; Resume continues from there.`;
  if (result.paused && result.stoppedBy === 'interruption') {
    return `${name} stopped: ${reason('the copy stopped')} What had arrived is kept. It continues by itself if the phone reconnects within 10 minutes, or choose Resume.`;
  }
  if (result.paused) return `${name} paused — ${reason('the copy stopped.')} What had arrived is kept; Resume continues from there.`;
  if (result.sourceChanged) return `${name} — ${reason('the file changed on the phone.')} Nothing was saved.`;
  return `${name} — ${result.reason ?? 'the copy failed.'}` + (result.fixHint ? ` ${result.fixHint}` : '');
}
(globalThis as Record<string, unknown>).pullOutcomeText = pullOutcomeText;
(globalThis as Record<string, unknown>).pullOutcomeTextAt = pullOutcomeTextAt;
(globalThis as Record<string, unknown>).pullProgressText = pullProgressText;
(globalThis as Record<string, unknown>).sendItemStatus = sendItemStatus;

(globalThis as Record<string, unknown>).createFilesView = createFilesView;
(globalThis as Record<string, unknown>).filesBridgeFrom = filesBridgeFrom;
(globalThis as Record<string, unknown>).wireFilesEvents = wireFilesEvents;
// The view class itself, so `filesView.test.ts` drives the real one rather than a paraphrase. It is
// the first entry on `scripts/check-renderer-views.mjs`'s debt list, and it is there because the
// `Download` wall's two homes broke twice — in opposite directions — with a green suite each time.
(globalThis as Record<string, unknown>).FilesView = FilesView;
