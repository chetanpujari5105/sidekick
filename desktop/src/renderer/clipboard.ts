/**
 * The clipboard pane.
 *
 * Module-free like the other panes: the page is CSP-locked and loads plain scripts, so a top-level
 * `export` here would emit a CommonJS module the renderer cannot require. The pure half hangs on
 * `globalThis` at the bottom for its test, which is the seam rule rather than an exception to it.
 *
 * ### The wall is standing copy, in every state
 *
 * Android refuses a clipboard read to any app that is not focused — measured on hardware, not
 * inherited (`docs/testing.md` → Slice 11) — so **the phone can only send its clipboard while
 * ConnectSuite is open on it.** That sentence is on the pane before anything is asked, not attached
 * to the first failure, for the same reason the Files pane carries the `Download` wall permanently:
 * a person should not learn the shape of a feature by tripping over it.
 *
 * It is not the `Download` case exactly — that one *cannot* be explained afterwards because a
 * refusal and a cancellation are the same `null`, while `PHONE_NOT_FOREGROUND` is unambiguous. The
 * copy is standing anyway, because being able to explain a surprise is not as good as not
 * surprising anyone.
 *
 * ### An arriving entry is already on the clipboard
 *
 * It used to wait for a click. That made the feature a list to operate rather than a clipboard, and
 * the point of it is that ⌘V works with nothing touched — so the main process applies what arrives
 * and this pane reports it, rather than offering it.
 *
 * `docs/protocol.md` permitted that reversal on one condition: **with an undo, not by removing the
 * confirmation.** So the clipboard that was overwritten is kept as a `displaced` row and Restore
 * puts it back. That row draws its **buttons and not its text** — it is the one entry here nobody
 * chose to put in the list, and on macOS it may be a password manager's clip. The concealed-type
 * check that tries to keep those out is in `main/clipboard.ts` and its measurement did not reach
 * the real case, which is exactly why the display rule does not depend on it.
 */

/**
 * Defect 85's state model. Declared here rather than imported: the renderer loads plain scripts, so
 * the shared module is concatenated into the bundle and its exports hang on `globalThis` — see the
 * bottom of this file and `src/renderer/calls.ts` for the same seam.
 */
declare function describeClipPhone(facts: {
  connected: boolean;
  advertised: boolean;
  unavailableReason: string | null;
  lastArrivedAtMs: number | null;
  lastArrivalHow?: 'applied' | 'copied' | 'offered' | null;
  nowMs: number;
}): {
  id: string;
  headline: string;
  detail: string;
  tone: string;
  icon: 'phone' | 'check' | 'unlink' | 'lock';
  action: string | null;
};
declare function lastArrivalFromPhone(
  entries: readonly { source?: string; receivedAtMs?: number }[],
): number | null;
declare function lastArrivalHow(
  entries: readonly { source?: string; receivedAtMs?: number; applied?: boolean; offerId?: string; copiedByPerson?: boolean }[],
): 'applied' | 'copied' | 'offered' | null;

interface ClipEntryRow {
  kind: 'text' | 'empty' | 'sensitive' | 'displaced' | string;
  text?: string;
  /** The **sender's** clock. On a phone entry this is when the phone *read* it — see `ClipItem`. */
  atMs: number;
  source: 'phone' | 'mac';
  package?: string;
  appName?: string;
  /** This Mac's clock, for entries that arrived. The only timestamp this machine can vouch for. */
  receivedAtMs?: number;
  /** Whether it reached this Mac's pasteboard. `undefined` is *not asked*, which is not `false`. */
  applied?: boolean;
  /** A `displaced` entry's handle for Restore. Its text never reaches this page. */
  id?: string;
  /** S7: set when the arrival was **offered** rather than applied; `offerPending` while Copy can still use it. */
  offerId?: string;
  offerPending?: boolean;
  /**
   * An `image` entry's facts, decided in the main process by `clipImageMeta` (`shared/clipImage.ts`).
   * `thumbUrl` is non-null only for a thumbnail that rule allowed; this page never vets one itself.
   */
  image?: { width?: number; height?: number; bytes?: number; thumbUrl: string | null; damaged?: true; refused?: string; kept?: true; tooLargeToKeep?: true };
}

/** Which of the three filters is showing. See the markup for why it is not History / Favourites. */
type ClipTab = 'all' | 'phone' | 'mac';

/** One step of the sync timeline. Only facts this Mac holds become one. */
interface ClipStep {
  label: string;
  /** Absent when the fact is known and its time is not — see [clipTimeline]. */
  at?: number;
  /** Which machine's clock `at` came from, drawn beside it. Never mixed silently. */
  clock?: 'phone' | 'mac';
  tone: 'done' | 'refused' | 'unknown';
}

declare function openableUrl(text: string | undefined | null): string | null;
declare function openableLink(text: string | undefined | null): { url: string; host: string } | null;
declare function openLinkLabel(host: string): string;

type ClipResult<T> = { ok: true; data: T } | { ok: false; reason?: string; fixHint?: string; code?: string; ask?: string };

interface ClipBridge {
  clipSend(answer?: { confirmMarked: string }): Promise<ClipResult<{ bytes: number; said?: string }>>;
  clipClear(): Promise<ClipResult<{ cleared: number }>>;
  clipOpen(text: string): Promise<ClipResult<null>>;
  clipWatching(): Promise<ClipResult<{ watching: boolean }>>;
  clipSetWatching(on: boolean): Promise<ClipResult<{ watching: boolean }>>;
  /** Phase D, D6. Optional, so a bridge from before D6 (and its test double) still type-checks. */
  clipSyncImages?(): Promise<ClipResult<{ on: boolean }>>;
  clipSetSyncImages?(on: boolean): Promise<ClipResult<{ on: boolean }>>;
  clipRequest(): Promise<ClipResult<ClipEntryRow>>;
  clipHistory(): Promise<ClipResult<ClipEntryRow[]>>;
  clipUse(text: string): Promise<ClipResult<null>>;
  /** S7: Copy and Dismiss name the offer, never its text — the main process holds it. */
  clipOfferCopy(offerId: string): Promise<ClipResult<{ bytes: number }>>;
  clipOfferDismiss(offerId: string): Promise<ClipResult<{ dismissed: boolean }>>;
  /** Restore names the displaced entry; refused if the clipboard changed since it was replaced. */
  clipRestore(id: string): Promise<ClipResult<null>>;
  /** D10: Copy on an image row kept whole here, by handle. Optional so an older bridge draws no button rather than crashing. */
  clipUseImage?(id: string): Promise<ClipResult<{ bytes: number }>>;
  /**
   * S7: what the offer banner has done since launch. Only `guidance` is drawn — a sentence when macOS refused
   * a banner, null otherwise. Optional so a bridge without it degrades to no sentence, never to a crash.
   */
  clipOfferBanner?(): Promise<ClipResult<{ guidance: string | null }>>;
  onClipOfferBanner?(callback: (status: { guidance: string | null }) => void): void;
  /** `applied` says whether it reached the pasteboard — a `sensitive` or `empty` entry does not. */
  onClipArrived(callback: (entry: ClipEntryRow & { applied?: boolean }) => void): void;
  onClipChanged(callback: () => void): void;
}

/**
 * What one row says, decided in one place so the test runs the same code the pane draws.
 *
 * The three kinds are three different sentences on purpose. **`sensitive` is not `empty`**: a
 * password manager's clip is *there*, and telling somebody their phone's clipboard is empty when it
 * is not is the kind of confident wrong answer this project keeps writing rules about. An unknown
 * kind from a later build is kept and labelled, never rendered as empty text.
 */
function clipRowText(entry: ClipEntryRow): { body: string; muted: boolean } {
  switch (entry.kind) {
    case 'text':
      return { body: entry.text ?? '', muted: false };
    case 'empty':
      return { body: 'The phone’s clipboard was empty.', muted: true };
    case 'sensitive':
      return {
        body: 'An app marked this as sensitive — a password manager, usually — so the phone did not send it.',
        muted: true,
      };
    case 'too_large':
      return { body: 'That entry is over the 64 KB limit, so nothing was sent or cut short.', muted: true };
    case 'image': {
      // D2: an image is shown, not copied. Muted, because nothing reached this Mac's clipboard, and
      // never empty text — the row says what it is even when no dimension or size arrived with it.
      // D4: refused by the receiver's length or digest check. The contract's phone → Mac sentence, the
      // same one the phone is sent back in the error (`CLIP_IMAGE_DAMAGED_FROM_PHONE` in the main process).
      if (entry.image?.damaged) {
        return { body: 'An image from your phone arrived damaged and was not copied. Send it again from the phone.', muted: true };
      }
      // D6: the watcher's refusal, kept once per image so the pane says why the paste did not work.
      if (entry.image?.refused) return { body: entry.image.refused, muted: true };
      const facts = [
        entry.image?.width && entry.image?.height ? `${entry.image.width} × ${entry.image.height}` : null,
        entry.image?.bytes ? clipSizeLabel(entry.image.bytes) : null,
      ].filter(Boolean);
      // D6: a sent image is this Mac's own copy, so "can't copy images yet" — a sentence about arrivals — is wrong for it.
      const head = `Image${facts.length ? ` · ${facts.join(' · ')}` : ''}`;
      // D10: over the 1 MiB preview cap the row keeps its thumbnail only — the contract's sentence, verbatim
      // (`CLIP_IMAGE_NOT_KEPT` in the main process).
      const tail = entry.image?.tooLargeToKeep ? ' Too large to keep here — copy it again to send it again.' : '';
      if (entry.source === 'mac') return { body: `${head} — sent to the phone.${tail}`, muted: false };
      // D9: a phone image is offered, and Copy is the only thing that puts it on this Mac's clipboard.
      if (entry.offerId) {
        return entry.offerPending
          ? { body: `${head} — press Copy to put it on this Mac’s clipboard.`, muted: false }
          : { body: `${head} — the offer ended; nothing was copied.`, muted: true };
      }
      if (entry.applied === true) return { body: `${head} — copied to this Mac’s clipboard.${tail}`, muted: false };
      return { body: `${head} — kept here, not copied.`, muted: true };
    }
    case 'displaced':
      // **The text is deliberately not here.** This is what this Mac's clipboard held before an
      // arriving entry replaced it — the only row in the list nobody chose to add — so it is
      // restorable without being readable. Rendering it would turn the undo into a place where a
      // password manager's clip gets drawn on screen.
      return { body: 'What was on this Mac’s clipboard before the entry above replaced it.', muted: true };
    default:
      return { body: `This Mac can’t show a “${entry.kind}” entry yet.`, muted: true };
  }
}

/** A size in the contract's words: `MB` with one decimal from 1 MiB, otherwise whole `KB`. */
function clipSizeLabel(bytes: number): string {
  const mib = 1024 * 1024;
  return bytes >= mib ? `${(bytes / mib).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Where an entry came from, with the package-id rule applied: the label, never the raw id. */
function clipRowSource(entry: ClipEntryRow): string {
  if (entry.kind === 'displaced') return 'Replaced on this Mac';
  if (entry.source === 'mac') return 'This Mac';
  if (entry.appName) return `Phone · ${entry.appName}`;
  return 'Phone';
}

/**
 * The direction chip the handoff puts on **every** row: *From phone* or *To phone*.
 *
 * `iphone` and `laptopcomputer`, never arrows — handoff §5b says why: an arrow inside a row reads as
 * a control you can press. A `displaced` row has no direction at all: it never crossed the link, it
 * is what this Mac's own clipboard held before an arriving entry replaced it.
 */
function clipDirection(entry: ClipEntryRow): { label: string; icon: string } | null {
  if (entry.kind === 'displaced') return null;
  // The handoff's mapping, which is by **origin**: `iphone` is "from the phone", `laptopcomputer`
  // is "to this Mac". A clip this Mac copied is on its way to the phone and carries the laptop.
  return entry.source === 'mac'
    ? { label: 'To phone', icon: 'laptop' }
    : { label: 'From phone', icon: 'iphone' };
}

/**
 * The handoff's kind badge, over the kinds this wire actually carries.
 *
 * The design draws five: `URL`, `Aa`, `IMG`, `{}`, `FILE`. **Two of them cannot occur.**
 * `docs/protocol.md`: `clip.push` carries `kind` of `text`, `empty` or `sensitive` with a `text`
 * body, and — since the `clip.image` extension (approved 2026-11-12) — `image`, which gets `IMG`.
 * There is no file and no attachment in this namespace. A badge that can never be drawn is a promise
 * in a legend.
 *
 * `{}` is cut for a different reason and it is the more interesting one: *code* is a **guess**.
 * Every heuristic for it — braces, semicolons, indentation — mislabels a shopping list with a
 * bracket in it, and a badge that is wrong some of the time is worse than a badge that is absent,
 * because nothing on screen says which of the two you are looking at. `URL` is not a guess:
 * [openableUrl] either parses the whole string as an http(s) URL or it does not.
 *
 * So the state kinds get badges of their own instead, which the design has no equivalent for
 * because the design has no notion of an entry that arrived and was not applied.
 */
function clipRowBadge(entry: ClipEntryRow): { text: string; tone: string } {
  // S7: an offer is not on the clipboard, and its badge says so before anything else does.
  if (entry.offerId) return { text: 'OFFER', tone: 'warn' };
  switch (entry.kind) {
    case 'text':
      return openableUrl(entry.text) ? { text: 'URL', tone: 'url' } : { text: 'Aa', tone: 'text' };
    case 'empty':
      return { text: '—', tone: 'muted' };
    case 'sensitive':
      return { text: 'LOCK', tone: 'warn' };
    case 'displaced':
      return { text: 'UNDO', tone: 'undo' };
    case 'too_large':
      return { text: '64KB', tone: 'warn' };
    case 'image':
      return { text: 'IMG', tone: 'muted' };
    default:
      return { text: '?', tone: 'muted' };
  }
}

/** The detail column's *Type* row. The badge in words. */
function clipTypeLabel(entry: ClipEntryRow): string {
  if (entry.offerId) {
    return entry.kind === 'image' ? 'Image sent from the phone — offered, not copied' : 'Sent by another app on the phone — offered, not copied';
  }
  switch (entry.kind) {
    case 'text':
      return openableUrl(entry.text) ? 'Link / URL' : 'Text';
    case 'empty':
      return 'Nothing to copy';
    case 'sensitive':
      return 'Marked sensitive by the app that copied it';
    case 'displaced':
      return 'Replaced clipboard, kept so you can put it back';
    case 'too_large':
      return 'Over the 64 KB limit';
    case 'image':
      return 'Image';
    default:
      return entry.kind;
  }
}

/**
 * The design's **Sync timeline**, over the facts this Mac actually holds.
 *
 * The handoff draws three steps with three timestamps: *Copied on phone 09:42:03* → *Synced to
 * ConnectSuite 09:42:04* → *Available on Mac 09:42:04*. Two things in that are not available here,
 * and one of them is a claim rather than a gap.
 *
 * **"Copied on phone" is the wrong sentence, not a missing timestamp.** Android forbids a
 * background clipboard read — measured, `docs/testing.md` → Slice 11, 90 of 90 refused — so the
 * phone reads its clipboard when ConnectSuite comes to the front. `atMs` is therefore *when the
 * phone read it*, which may be an hour after somebody copied. Drawing it as "copied" would be a
 * true sentence about the wrong moment, which is exactly the shape defect 63 was: a claim nobody
 * verifying it would find false, because the mechanism it names is real and is not the one in
 * front of the reader. So the step says what happened, and the *whose clock* is drawn beside it.
 *
 * **What became of a Mac→phone entry is not kept here.** The `clip.push` ack says whether the phone
 * applied it, and this history does not store that — the Activity log does, as a distinct row for
 * each of the three outcomes. So a Mac entry gets one step and a line pointing there, rather than
 * an invented second step.
 *
 * A step with `tone: 'unknown'` is the one thing this function will draw without a time. Everything
 * else either has this Mac's clock behind it or is not drawn at all.
 */
function clipTimeline(entry: ClipEntryRow): ClipStep[] {
  if (entry.kind === 'displaced') {
    return [
      { label: 'Was on this Mac’s clipboard', at: entry.atMs, clock: 'mac', tone: 'done' },
      { label: 'Replaced by an entry from the phone', tone: 'refused' },
    ];
  }
  if (entry.source === 'mac') {
    return [
      { label: 'Copied on this Mac', at: entry.atMs, clock: 'mac', tone: 'done' },
      { label: 'Sent to the phone — what it did with it is in Activity', tone: 'unknown' },
    ];
  }
  if (entry.offerId) {
    // S7: the phone did not read its clipboard here — another app handed this text over, so the first
    // step says that, and the last says what this Mac is waiting for.
    // D9: an image offer was a person's press on the phone, not another app's hand-over.
    const first = entry.kind === 'image' ? 'Sent with Send image to Mac on the phone' : 'Sent from an app on the phone';
    const offered: ClipStep[] = [{ label: first, at: entry.atMs, clock: 'phone', tone: 'done' }];
    if (entry.receivedAtMs !== undefined) {
      offered.push({ label: 'Arrived on this Mac — not copied', at: entry.receivedAtMs, clock: 'mac', tone: 'done' });
    }
    offered.push(
      entry.offerPending
        ? { label: 'Waiting for you to press Copy', tone: 'unknown' }
        : { label: 'Not put on this Mac’s clipboard — the offer ended', tone: 'refused' },
    );
    return offered;
  }
  const steps: ClipStep[] = [
    { label: 'The phone read its clipboard', at: entry.atMs, clock: 'phone', tone: 'done' },
  ];
  if (entry.receivedAtMs !== undefined) {
    steps.push({ label: 'Arrived on this Mac', at: entry.receivedAtMs, clock: 'mac', tone: 'done' });
  }
  // `undefined` is *nobody asked this question of this entry* — an older row from before the field
  // existed — and it is a different fact from `false`. Drawing them the same would be the
  // absence-as-a-negative failure in a timeline.
  if (entry.applied === true) {
    steps.push({ label: 'Put on this Mac’s clipboard', tone: 'done' });
  } else if (entry.applied === false) {
    steps.push({ label: 'Not put on this Mac’s clipboard', tone: 'refused' });
  } else {
    steps.push({ label: 'Whether it reached this Mac’s clipboard was not recorded', tone: 'unknown' });
  }
  return steps;
}

/** The rows one tab shows. `all` is every entry, in order, and is what the pane opens on. */
function filterClips(entries: ClipEntryRow[], tab: ClipTab): ClipEntryRow[] {
  if (tab === 'all') return entries;
  // A `displaced` entry is this Mac's own clipboard, whatever put it there, so it belongs to the
  // Mac column. Its `source` already says `mac`; this is a comment rather than a branch because
  // somebody will otherwise "fix" it into the phone tab on the grounds that a phone entry caused it.
  return entries.filter((entry) => entry.source === tab);
}

/**
 * Row 8 (B6, 2026-11-14): does one row match the search box?
 *
 * **It searches what the row shows, and nothing else.** The haystack is `clipRowText(entry).body` —
 * the single decision about what a row says — plus the phone app it came from, which the row also
 * draws. So a `displaced` row is found by its description and never by the text it holds: a search
 * that matched hidden content would announce, one row at a time, what the undo row deliberately
 * keeps off screen.
 *
 * **An offer still waiting on Copy always matches.** Its arrival selects it and tells the person to
 * press Copy; a filter that hid it would leave that sentence pointing at nothing on screen.
 *
 * Trimmed, case-insensitive substring — the Apps pane's rule. The query is never sent anywhere:
 * no IPC, no log line. It lives in the pane's memory, like the history it searches.
 */
function clipMatches(entry: ClipEntryRow, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  if (entry.offerId && entry.offerPending) return true;
  const haystack = [clipRowText(entry).body, entry.appName ?? ''].join('\n').toLowerCase();
  return haystack.includes(needle);
}

class ClipboardView {
  private entries: ClipEntryRow[] = [];
  private tab: ClipTab = 'all';
  /** Row 8: what the search box holds. Memory only — see [clipMatches]. */
  private query = '';

  /**
   * Which row the detail column is showing, identified by `atMs` + `kind` rather than by index.
   *
   * An index would follow the *position* through a prepend, so an arriving entry would silently
   * move the selection onto the row above the one somebody was reading. There is no id on the wire
   * — `docs/protocol.md` gives `clip.push` no identifier — so this is the nearest stable handle
   * there is, and when it stops matching anything the column falls back to the newest row rather
   * than going blank.
   */
  private selected: string | null = null;

  /** The pane's sentence for a refused offer banner, from the main process; null when none was refused. */
  private bannerGuidance: string | null = null;
  /** UI polish plan S9: the rest of both walls, behind *How it works*. Built in the constructor. */
  private readonly how: HTMLElement;

  /** Generation counter for [refresh]; see its comment for the race it closes. */
  private refreshes = 0;

  /**
   * What the shell last told us about the link — defect 85.
   *
   * Held rather than read on demand because the phone-direction line has to be **live**: it redraws
   * on a status change and on every arrival, and a value fetched at draw time would be whatever the
   * last render happened to see.
   */
  private connected = false;
  private advertised = false;
  private unavailableReason: string | null = null;

  /**
   * Repaints the age on the `received` line without waiting for traffic.
   *
   * A line reading "just now" that still reads "just now" twenty minutes later is a stale fact
   * presented as a live one, which is this repo's most-repeated failure wearing a clock. 30 s is
   * under the smallest unit [ago] prints, so the text can never be more than one unit behind.
   */
  private ageTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly bridge: ClipBridge,
    private readonly list: HTMLElement,
    private readonly wall: HTMLElement,
    private readonly phoneWall: HTMLElement,
    private readonly notice: HTMLElement,
    private readonly phoneState: HTMLElement,
    private readonly phoneStateIcon: HTMLElement,
    private readonly phoneStateHeadline: HTMLElement,
    private readonly phoneStateDetail: HTMLElement,
    private readonly phoneStateAction: HTMLButtonElement,
    sendButton: HTMLButtonElement,
    requestButton: HTMLButtonElement,
    watchToggle: HTMLInputElement,
    private readonly tabs: HTMLElement,
    private readonly detail: HTMLElement,
    private readonly foot: HTMLElement,
    clearButton: HTMLButtonElement,
    /** Phase D, D6: *Sync images*. Optional, so a page without it still mounts. */
    syncImagesToggle?: HTMLInputElement,
    /** Row 8: the search field. Optional for the same reason. */
    searchInput?: HTMLInputElement,
  ) {
    // **What you get, then the limit** — in that order, and in two blocks rather than one
    // paragraph, because they are two different kinds of statement. The first is what the feature
    // does. The second is a platform fact with an owner, and merging them let the limit read as
    // ours.
    // UI polish plan S9: one sentence each, visible; the rest behind *How it works* below them. The
    // column ran to about 120 words and fell below the fold, so the one fact a person needs on
    // arrival was the part nobody saw.
    this.wall.textContent = 'Copy anything on this Mac and it goes to your phone on its own.';

    // **Whose limit it is, said in the first clause.** The previous line was accurate and ownerless
    // — *"Android does not let any app read the clipboard in the background, so the phone sends
    // only while ConnectSuite is open"* — which reads, to somebody who has not measured it, exactly
    // like a feature nobody had got round to finishing. It is not: it was measured on hardware
    // (90 of 90 background reads refused, with our accessibility service bound and with it
    // disabled alike), it applies to every app on every Android phone, and there is no version of
    // ConnectSuite that fixes it.
    this.phoneWall.textContent =
      'The other direction is Android’s rule, not an unfinished feature: every app is barred from ' +
      'reading the clipboard in the background, so the phone sends only while Sidekick is open on its screen.';

    // The rest of both, in the same order, closed by default. Built once and re-appended by identity
    // in every redraw of the column, like the walls.
    this.how = document.createElement('details');
    this.how.className = 'clip-how';
    const howSummary = document.createElement('summary');
    howSummary.textContent = 'How it works';
    const howMac = document.createElement('p');
    howMac.textContent =
      'The button is there if you want it, but you should not need it. The phone’s own clipboard lands ' +
      'on this Mac’s clipboard the moment it arrives, so ⌘V just works, and whatever the clipboard held ' +
      'is kept below so you can put it back. Text another app on the phone sends with Send to Mac is ' +
      'only offered: it waits here until you press Copy.';
    const howPhone = document.createElement('p');
    howPhone.textContent =
      'No Android app can do what an iPhone does here, and Sidekick is not an exception to it. Copy on ' +
      'the phone, open Sidekick there, and it arrives.';
    this.how.append(howSummary, howMac, howPhone);

    // **Two clicks, like the dialler**, and for the same reason: there is no undo for this one.
    // The history is memory-only, so a cleared entry is gone from every machine that had it —
    // §6 of the clipboard proposal is what makes that true, and it is what makes a confirm
    // necessary rather than fussy.
    let armed = false;
    const disarm = () => {
      if (!armed) return;
      armed = false;
      clearButton.textContent = 'Clear all';
      clearButton.classList.remove('is-confirming');
    };
    clearButton.addEventListener('click', () => {
      if (this.entries.length === 0) {
        this.say('There is nothing in the list to clear.', false);
        return;
      }
      if (!armed) {
        armed = true;
        clearButton.textContent = `Clear ${this.entries.length}?`;
        clearButton.classList.add('is-confirming');
        return;
      }
      disarm();
      void this.run(
        () => this.bridge.clipClear(),
        (data) =>
          `Cleared ${data.cleared} entr${data.cleared === 1 ? 'y' : 'ies'}. Neither clipboard was ` +
          'touched — this was the list.',
      );
    });
    // Any other interaction withdraws the confirmation. Same rule as the dialler's.
    this.list.addEventListener('click', disarm);
    this.tabs.addEventListener('click', disarm);

    sendButton.addEventListener('click', () => void this.sendClip());
    requestButton.addEventListener('click', () => {
      void this.run(
        () => this.bridge.clipRequest(),
        (entry) => {
          this.prepend(entry);
          return entry.kind === 'text'
            ? 'On this Mac’s clipboard now — ⌘V to paste.'
            : `${clipRowText(entry).body} Nothing was put on this Mac’s clipboard.`;
        },
      );
    });

    // The toggle reports the main process's state rather than its own checked attribute: the
    // watcher is started from a persisted preference at launch, and a checkbox that drew `checked`
    // from the HTML would show "on" for a session where it is off.
    const readWatching = (): void => {
      void this.bridge.clipWatching().then((result) => {
        if (result.ok) watchToggle.checked = result.data.watching;
      });
    };
    readWatching();
    // D6: *Sync images*, reported from the main process like the watcher's switch — never from the
    // HTML, which carries no `checked`, so a fresh install draws it off and a stored "on" draws on.
    if (syncImagesToggle && this.bridge.clipSyncImages && this.bridge.clipSetSyncImages) {
      const getSync = this.bridge.clipSyncImages.bind(this.bridge);
      const setSync = this.bridge.clipSetSyncImages.bind(this.bridge);
      void getSync().then((result) => {
        if (result.ok) syncImagesToggle.checked = result.data.on;
      });
      syncImagesToggle.addEventListener('change', () => {
        void setSync(syncImagesToggle.checked).then((result) => {
          if (!result.ok) return;
          syncImagesToggle.checked = result.data.on;
          this.say(
            result.data.on
              ? 'Images you copy go to the phone on their own too, while the watcher is on.'
              : 'Images stay on this Mac unless you press the button.',
            false,
          );
        });
      });
    }
    watchToggle.addEventListener('change', () => {
      void this.bridge.clipSetWatching(watchToggle.checked).then((result) => {
        if (!result.ok) return;
        watchToggle.checked = result.data.watching;
        this.say(
          result.data.watching
            ? 'Watching this Mac’s clipboard — copies go to the phone on their own.'
            : 'Stopped watching. Use the button to send a copy.',
          false,
        );
      });
    });

    // The watcher sends with nobody clicking anything, so without this the list sits at "Nothing
    // yet" over a history that has entries in it — which is what the pane probe found.
    // The menu bar can turn the watcher on or off too, and announces it on this same channel.
    this.bridge.onClipChanged(() => {
      void this.refresh();
      readWatching();
    });
    // Row 8: `input` covers typing and pasting; `search` is Chromium's clear button and Escape,
    // which empty the field — both read the field's value rather than trusting the event.
    if (searchInput) {
      const onSearch = (): void => {
        if (searchInput.value === this.query) return;
        this.query = searchInput.value;
        this.draw();
      };
      searchInput.addEventListener('input', onSearch);
      searchInput.addEventListener('search', onSearch);
      // Defect 260: an armed "Clear N?" counts the whole history, and a search changes what the list
      // shows. A second click after narrowing would erase rows nobody could see, with no undo.
      searchInput.addEventListener('input', disarm);
      searchInput.addEventListener('search', disarm);
    }
    this.renderTabs();

    // S7 (2026-10-07): a refused banner is said in the pane, because the person who did not see it is about
    // to come here wondering why nothing happened. Said only while an offer is waiting — guidance about a
    // banner for an offer that has already ended would be a sentence about nothing on screen.
    void this.bridge.clipOfferBanner?.().then((result) => {
      if (result.ok) this.bannerGuidance = result.data.guidance;
    });
    this.bridge.onClipOfferBanner?.((status) => {
      const before = this.bannerGuidance;
      this.bannerGuidance = status.guidance;
      if (status.guidance && status.guidance !== before && this.pendingOffers() > 0) this.say(status.guidance, true);
    });

    this.bridge.onClipArrived((entry) => {
      // Prepend for immediacy, then reconcile — and the reconcile is not tidiness, it is the undo.
      //
      // The event carries the arriving entry and **not** the `displaced` entry created beside it in
      // the main process, so a pane that only prepended showed the new clip with no Restore row for
      // what it had just replaced. Measured on hardware, 2026-09-02: after an auto-apply the list
      // held the arrival and the *previous* displaced row, and the one belonging to that arrival
      // appeared only on the next refresh. The undo was missing at the one moment it exists for.
      if (entry.offerId) {
        // S7: an offer is selected so its Copy is one click away, and the sentence says it is NOT on
        // the clipboard. No auto-open, no paste, nothing else happens.
        this.selected = ClipboardView.keyOf(entry);
        this.prepend({ ...entry, offerPending: true });
        void this.refresh();
        const arrived =
          `${entry.appName ? `From ${entry.appName} on your phone` : 'From your phone'} — not on this Mac’s ` +
          'clipboard. Review it, then press Copy to use it.';
        this.say(this.bannerGuidance ? `${arrived} ${this.bannerGuidance}` : arrived, false);
        return;
      }
      this.prepend(entry);
      void this.refresh();
      // Says which of the two things happened rather than assuming the happy one. A `sensitive` or
      // `empty` entry arrives and is *not* applied, and a pane that announced "ready to paste" over
      // one would be telling somebody something false about their own clipboard — the same mistake
      // as collapsing `sensitive` into `empty`, one layer up.
      this.say(
        entry.applied
          ? 'On this Mac’s clipboard now — ⌘V to paste.'
          : `${clipRowText(entry).body} Nothing was put on this Mac’s clipboard.`,
        false,
      );
    });
    void this.refresh();
  }

  /**
   * The send button, and the answer to its one question (ruling d, 2026-11-13). A press on a clip an app
   * marked private comes back as a question rather than a refusal; the pane asks it with two named
   * buttons, and **Send anyway** hands back the main process's handle, which is honoured only for the
   * clip that was asked about. Any later message in the notice withdraws the question.
   */
  private async sendClip(answer?: { confirmMarked: string }): Promise<void> {
    const result = await this.bridge.clipSend(answer);
    const asked = clipMarkedAsk(result);
    if (asked === null) {
      if (result.ok) {
        // The main process says what the phone did with it (defect 238); the fallback is for a reply with no `said`.
        this.say(result.data.said ?? `Sent ${result.data.bytes} bytes to the phone.`, false);
        void this.refresh();
      } else this.say([result.reason, result.fixHint].filter(Boolean).join(' '), true);
      return;
    }
    this.say(asked.question, false);
    const send = document.createElement('button');
    send.type = 'button';
    send.id = 'clip-ask-send';
    send.className = 'button-primary';
    send.textContent = 'Send anyway';
    send.addEventListener('click', () => void this.sendClip({ confirmMarked: asked.handle }));
    const cancel = document.createElement('button');
    cancel.type = 'button';
    cancel.id = 'clip-ask-cancel';
    cancel.className = 'button-secondary';
    cancel.textContent = 'Don’t send';
    cancel.addEventListener('click', () => this.say('Nothing was sent.', false));
    const row = document.createElement('div');
    row.className = 'clip-ask-actions';
    row.append(send, cancel);
    this.notice.append(row);
  }

  private async run<T>(call: () => Promise<ClipResult<T>>, onOk: (data: T) => string): Promise<void> {
    const result = await call();
    if (result.ok) {
      this.say(onOk(result.data), false);
      void this.refresh();
    } else {
      // The phone's own sentence, verbatim. `PHONE_NOT_FOREGROUND` arrives here — and the pane
      // stays alive, because there is no permission to go and grant.
      this.say([result.reason, result.fixHint].filter(Boolean).join(' '), true);
    }
  }

  /** Offers that can still be copied — the only state in which banner guidance is about something on screen. */
  private pendingOffers(): number {
    return this.entries.filter((entry) => entry.offerId && entry.offerPending).length;
  }

  private say(message: string, isProblem: boolean): void {
    this.notice.textContent = message;
    this.notice.hidden = message.length === 0;
    this.notice.classList.toggle('is-problem', isProblem);
  }

  private prepend(entry: ClipEntryRow): void {
    this.entries = [entry, ...this.entries.filter((held) => held.text !== entry.text)].slice(0, 20);
    this.draw();
  }

  /**
   * Reconciles from the main process, which holds the history this pane only mirrors.
   *
   * **Its concurrency is stated rather than only its type.** A route opening, a send, a request and
   * an arrival can all begin one of these, and the Files pane has already paid for exactly that: two
   * correct triggers a frame apart assembled a wrong picture out of legal states. Here a late reply
   * overwriting a newer one would resurrect a displaced row the person has already restored, so a
   * run that is no longer the newest discards its own result instead of drawing it.
   */
  private async refresh(): Promise<void> {
    const mine = ++this.refreshes;
    const result = await this.bridge.clipHistory();
    if (!result.ok || mine !== this.refreshes) return;
    this.entries = result.data;
    this.draw();
  }

  /** All / From phone / From this Mac — the design's strip, over the filters the data supports. */
  private renderTabs(): void {
    this.tabs.replaceChildren();
    // Row 8: the counts are of what pressing each tab would show — under a search, the matches.
    const searched = this.searched();
    const counts = {
      all: searched.length,
      phone: filterClips(searched, 'phone').length,
      mac: filterClips(searched, 'mac').length,
    };
    const labels: [ClipTab, string][] = [
      ['all', 'All'],
      ['phone', 'From phone'],
      ['mac', 'From this Mac'],
    ];
    for (const [id, label] of labels) {
      // The count is drawn beside every filter, including the one showing, because a filter with no
      // count is a control whose result you can only discover by pressing it — and because the
      // three of them together are the denominator for each one. Drawn by the shared filter tab
      // (UI polish plan S6).
      const tab = filterTab({
        label,
        count: counts[id],
        selected: id === this.tab,
        hook: 'clip-tab',
        onSelect: () => {
          if (this.tab === id) return;
          this.tab = id;
          this.draw();
        },
      });
      this.tabs.appendChild(tab);
    }
  }

  /** Row 8: the history under the search box, before the tab. */
  private searched(): ClipEntryRow[] {
    return this.entries.filter((entry) => clipMatches(entry, this.query));
  }

  /** A stable-enough handle for one row. See [selected] for why it is not the index. */
  private static keyOf(entry: ClipEntryRow): string {
    return `${entry.kind}:${entry.atMs}:${entry.source}`;
  }

  /**
   * The phone direction's line — defect 85, and the reason it is called from [draw] rather than
   * only from the status callback.
   *
   * Both an arrival and a link change alter it, and the Files pane has already paid for two correct
   * triggers assembling a wrong picture between them. Drawing it from the one place that redraws
   * on both means it cannot be left describing the previous state.
   */
  private drawPhoneState(): void {
    const view = describeClipPhone({
      connected: this.connected,
      advertised: this.advertised,
      unavailableReason: this.unavailableReason,
      lastArrivedAtMs: lastArrivalFromPhone(this.entries),
      lastArrivalHow: lastArrivalHow(this.entries),
      nowMs: Date.now(),
    });
    this.phoneState.dataset.tone = view.tone;
    this.phoneState.dataset.state = view.id;
    // Glyphs, not an icon-name lookup: `icons.ts` holds nav geometry and this is a 13px badge.
    // The name is still in `dataset.state`, so a check can assert the state without reading a glyph.
    this.phoneStateIcon.textContent = { phone: '\u25CF', check: '\u2713', unlink: '\u2715', lock: '\u26A0' }[view.icon];
    this.phoneStateHeadline.textContent = view.headline;
    this.phoneStateDetail.textContent = view.detail;
    this.phoneStateAction.textContent = view.action ?? '';
    this.phoneStateAction.hidden = view.action === null;

    // Only the `received` line ages, so only it holds a timer. A timer running over a state with no
    // clock in it is work that can never change a pixel.
    const needsTimer = view.id === 'received';
    if (needsTimer && this.ageTimer === null) {
      this.ageTimer = setInterval(() => this.drawPhoneState(), 30_000);
      // `unref` where it exists (Node, and therefore the tests). A repainting timer must never be
      // the reason a process stays alive — it held `node --test` open on its first run, which is a
      // harmless symptom of a real property: this timer's job is to redraw a pane, and a pane that
      // is gone does not need redrawing. In the browser there is no `unref` and none is needed.
      (this.ageTimer as unknown as { unref?: () => void }).unref?.();
    } else if (!needsTimer && this.ageTimer !== null) {
      clearInterval(this.ageTimer);
      this.ageTimer = null;
    }
  }

  /**
   * Told by the shell, on every status frame.
   *
   * `advertised` is asked of the capability list and `connected` of the phase, because they are two
   * different facts: a phone can be connected and not offering clipboard, and a stale capability
   * list on a dropped link would otherwise report a connection problem as a permission one.
   */
  setLinkState(connected: boolean, advertised: boolean, reason: string | null): void {
    if (this.connected === connected && this.advertised === advertised && this.unavailableReason === reason) {
      return;
    }
    this.connected = connected;
    this.advertised = advertised;
    this.unavailableReason = reason;
    this.drawPhoneState();
  }

  private draw(): void {
    this.drawPhoneState();
    this.renderTabs();
    this.list.replaceChildren();
    const rows = filterClips(this.searched(), this.tab);

    if (this.entries.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'clip-empty';
      empty.textContent = 'Nothing yet. Copy something on either machine.';
      this.list.append(empty);
      this.foot.textContent = '';
      this.drawDetail(null);
      return;
    }
    if (rows.length === 0) {
      // Nothing *matching* is not nothing *recorded*, and the sentence names the filter so the way
      // out is obvious. The same distinction the Activity pane draws four ways between A3 and A4.
      const none = document.createElement('div');
      none.className = 'clip-empty';
      // Row 8: a third empty — the history has rows and the search hid them all. Said before the tab
      // sentences, because "nothing from the phone yet" over a phone tab holding entries is false.
      const tabRows = filterClips(this.entries, this.tab).length;
      none.textContent =
        this.query.trim() !== '' && tabRows > 0
          ? `Nothing in the history matches that search. Clear the search to see all ${tabRows}.`
          : this.tab === 'phone'
            ? 'Nothing from the phone yet. Open Sidekick on it after copying — that is the only moment Android lets it look.'
            : 'Nothing copied on this Mac yet.';
      this.list.append(none);
    }

    const selectedRow =
      rows.find((entry) => ClipboardView.keyOf(entry) === this.selected) ?? rows[0] ?? null;

    for (const entry of rows) {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'clip-row';
      const key = ClipboardView.keyOf(entry);
      if (selectedRow && key === ClipboardView.keyOf(selectedRow)) row.classList.add('is-selected');
      row.addEventListener('click', () => {
        this.selected = key;
        this.draw();
      });

      const badge = clipRowMark(entry);

      const lines = document.createElement('span');
      lines.className = 'clip-lines';

      const body = document.createElement('span');
      const rendered = clipRowText(entry);
      body.className = rendered.muted ? 'clip-body is-muted' : 'clip-body';
      // `clipRowText` is the single decision about what a row says, and for `displaced` it returns
      // a description rather than the content. Nothing here reaches past it to `entry.text`.
      body.textContent = rendered.body;

      const meta = document.createElement('span');
      meta.className = 'clip-meta';
      const direction = clipDirection(entry);
      if (direction) {
        const chip = document.createElement('span');
        chip.className = 'clip-direction';
        const glyph = iconSvg(direction.icon, 12);
        glyph.setAttribute('aria-hidden', 'true');
        chip.append(glyph, document.createTextNode(direction.label));
        meta.appendChild(chip);
      }
      const when = document.createElement('span');
      when.className = 'clip-when mono';
      when.textContent = `${clipRowSource(entry)} · ${new Date(entry.atMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hour12: false })}`;
      meta.appendChild(when);

      lines.append(body, meta);
      row.append(badge, lines);
      this.list.append(row);
    }

    // The design's "128 items in history", with what this one is actually bounded by. The two
    // sentences the footer used to carry are here rather than in the list, because a footnote under
    // twenty rows is a footnote nobody scrolls to.
    this.foot.textContent =
      `${this.entries.length} of 20 entries, in memory only — cleared when the phone disconnects, ` +
      'gone when this app restarts, never written to disk.';

    this.drawDetail(selectedRow);
  }

  /**
   * The 340px column: what this entry is, and what actually happened to it.
   *
   * The handoff's **Share** button is not here. macOS's share sheet is `NSSharingServicePicker`,
   * which Electron does not expose, and there is nothing to substitute for it that would not be a
   * different feature wearing its label.
   */
  private drawDetail(entry: ClipEntryRow | null): void {
    // The two walls are standing copy in **every** state — including no-entry-selected — so every
    // rebuild of this column re-appends them by identity rather than clearing and hoping. They are
    // written once, in the constructor; a `replaceChildren` that forgot them would delete the
    // pane's only statement of the Android wall and nothing would error.
    if (!entry) {
      this.detail.replaceChildren(this.wall, this.phoneWall, this.how);
      return;
    }

    const block = document.createElement('div');
    block.className = 'clip-detail-block';

    const badge = document.createElement('span');
    const kind = clipRowBadge(entry);
    badge.className = `clip-badge is-${kind.tone} clip-badge-lg`;
    badge.setAttribute('aria-hidden', 'true');
    badge.textContent = kind.text;

    const headline = document.createElement('div');
    const rendered = clipRowText(entry);
    headline.className = rendered.muted ? 'clip-headline is-muted' : 'clip-headline';
    headline.textContent = rendered.body;

    block.append(badge, headline);
    // D9: the offer card shows the image's thumbnail — only one the main process vetted (`thumbUrl`), and
    // nothing at all when it did not; a thumbnail that will not decode removes itself.
    const thumbUrl = entry.kind === 'image' ? entry.image?.thumbUrl : null;
    if (thumbUrl) {
      const big = document.createElement('img');
      big.className = 'clip-detail-thumb';
      big.alt = '';
      big.addEventListener('error', () => big.remove());
      big.src = thumbUrl;
      block.append(big);
    }

    const actions = document.createElement('div');
    actions.className = 'clip-detail-actions';

    if (entry.offerId) {
      // S7: an offer gets Copy and Dismiss, both naming the offer — never the generic Copy, which would
      // send this page's copy of the text, and never Open. Once the offer has ended there is nothing
      // to press: it is history.
      if (entry.offerPending) {
        const offerId = entry.offerId;
        const copy = document.createElement('button');
        copy.type = 'button';
        copy.className = 'button-primary clip-offer-copy';
        copy.textContent = 'Copy';
        copy.addEventListener('click', () => {
          void this.bridge.clipOfferCopy(offerId).then((result) => {
            this.say(result.ok ? 'On this Mac’s clipboard now — ⌘V to paste.' : (result.reason ?? 'Nothing was copied.'), !result.ok);
            void this.refresh();
          });
        });
        const dismiss = document.createElement('button');
        dismiss.type = 'button';
        dismiss.className = 'button-secondary clip-offer-dismiss';
        dismiss.textContent = 'Dismiss';
        dismiss.addEventListener('click', () => {
          void this.bridge.clipOfferDismiss(offerId).then(() => {
            this.say('Dismissed. This Mac’s clipboard was not touched.', false);
            void this.refresh();
          });
        });
        actions.append(copy, dismiss);
      }
    } else if (entry.kind === 'displaced' && entry.id) {
      // Restore by id: the text never reaches this page, and the main process refuses if anything has
      // been copied since — an undo must not overwrite something newer.
      const id = entry.id;
      const restore = document.createElement('button');
      restore.type = 'button';
      restore.className = 'button-primary clip-use';
      restore.textContent = 'Restore';
      restore.addEventListener('click', () => {
        void this.bridge.clipRestore(id).then((result) => {
          this.say(result.ok ? 'Put back on this Mac’s clipboard.' : (result.reason ?? 'Nothing was changed.'), !result.ok);
          void this.refresh();
        });
      });
      actions.append(restore);
    } else if (entry.kind === 'image' && entry.image?.kept && entry.id && this.bridge.clipUseImage) {
      // D10: only a row this Mac holds whole is copyable, and it is named by handle, never sent as bytes.
      const id = entry.id;
      const useImage = this.bridge.clipUseImage.bind(this.bridge);
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'button-primary clip-use';
      use.textContent = 'Copy';
      use.addEventListener('click', () => {
        void useImage(id).then((result) => {
          this.say(result.ok ? 'On this Mac’s clipboard now — ⌘V to paste.' : (result.reason ?? 'Nothing was copied.'), !result.ok);
          void this.refresh();
        });
      });
      actions.append(use);
    } else if (entry.kind === 'text' && entry.text) {
      const use = document.createElement('button');
      use.type = 'button';
      use.className = 'button-primary clip-use';
      use.textContent = 'Copy';
      const text = entry.text;
      use.addEventListener('click', () => {
        void this.bridge.clipUse(text).then(() => this.say('Copied to this Mac’s clipboard.', false));
      });
      actions.append(use);

      // **Open is drawn by the same function that decides whether opening is allowed.** A pane that
      // decided with its own regex would eventually draw a button the main process refuses, or
      // worse, argue for one it should not.
      //
      // Row 13: the button names the destination host, read by the same parser the browser uses, so
      // `bank.com@evil.com` says *Open evil.com* before anything opens. It opens only on this click —
      // nothing in this pane opens a link on arrival, selection or redraw.
      const link = openableLink(text);
      if (link) {
        const open = document.createElement('button');
        open.type = 'button';
        open.className = 'button-secondary clip-open';
        open.textContent = openLinkLabel(link.host);
        open.dataset.host = link.host;
        open.title = `Opens ${link.host} in your browser. The full link: ${link.url}`;
        open.addEventListener('click', () => {
          void this.bridge.clipOpen(text).then((result) => {
            if (!result.ok) this.say([result.reason, result.fixHint].filter(Boolean).join(' '), true);
          });
        });
        actions.append(open);
      }
    }
    if (actions.children.length > 0) block.append(actions);

    const info = document.createElement('h3');
    info.className = 'clip-detail-title';
    info.textContent = 'Information';
    block.append(info);

    const grid = document.createElement('dl');
    grid.className = 'clip-info';
    for (const [label, value] of [
      ['Source', clipRowSource(entry)],
      ['Type', clipTypeLabel(entry)],
    ] as [string, string][]) {
      const key = document.createElement('dt');
      key.textContent = label;
      const val = document.createElement('dd');
      val.textContent = value;
      grid.append(key, val);
    }
    block.append(grid);

    const timeline = document.createElement('h3');
    timeline.className = 'clip-detail-title';
    timeline.textContent = 'Sync timeline';
    block.append(timeline);

    for (const step of clipTimeline(entry)) {
      const line = document.createElement('div');
      line.className = `clip-step is-${step.tone}`;
      const dot = document.createElement('span');
      dot.className = 'clip-step-dot';
      dot.setAttribute('aria-hidden', 'true');
      const text = document.createElement('span');
      const label = document.createElement('span');
      label.className = 'clip-step-label';
      label.textContent = step.label;
      text.append(label);
      // **Whose clock**, always, beside the time. The phone's `atMs` and this Mac's `receivedAtMs`
      // are two machines' readings and there is no correction between them; a timeline that stacked
      // them unlabelled would invite somebody to subtract one from the other.
      //
      // A step with no time gets **no second line at all**. The first version printed
      // *"not recorded"* under every undated step, which put that phrase under
      // *"Put on this Mac's clipboard"* — a step whose whole content is that it happened — and made
      // it read as a contradiction of its own label. Where the *fact* is unrecorded the label says
      // so itself; the second line is only ever about the clock.
      if (step.at !== undefined) {
        const when = document.createElement('span');
        when.className = 'clip-step-when mono';
        when.textContent =
          `${new Date(step.at).toLocaleTimeString()} · ` +
          (step.clock === 'phone' ? 'phone’s clock' : 'this Mac’s clock');
        text.append(when);
      }
      line.append(dot, text);
      block.append(line);
    }

    this.detail.replaceChildren(block, this.wall, this.phoneWall, this.how);
  }
}

/**
 * The row's leading mark: the kind badge, or for an image its thumbnail (D2).
 *
 * An image draws its thumbnail only when the main process handed over a `thumbUrl`, and the plain
 * image icon otherwise. A thumbnail that passed the main process's checks and still will not decode
 * fires `error`, and the icon takes its place — the entry stays in the list either way.
 */
function clipRowMark(entry: ClipEntryRow): HTMLElement {
  const kind = clipRowBadge(entry);
  const badge = document.createElement('span');
  badge.className = `clip-badge is-${kind.tone}`;
  badge.setAttribute('aria-hidden', 'true');
  // D9: an image offer draws its thumbnail like any image row — the contract's offer card shows it — and
  // says it is an offer in its sentence and its Copy button rather than in this mark.
  if (entry.kind !== 'image') {
    badge.textContent = kind.text;
    return badge;
  }
  const showIcon = (): void => badge.replaceChildren(iconSvg('photos', 16));
  const url = entry.image?.thumbUrl;
  if (!url) {
    showIcon();
    return badge;
  }
  const thumb = document.createElement('img');
  thumb.className = 'clip-thumb';
  thumb.alt = '';
  thumb.addEventListener('error', showIcon);
  thumb.src = url;
  badge.replaceChildren(thumb);
  return badge;
}

/**
 * Ruling (d): whether a send result is the question a press on a marked clip asks, and if so, its words
 * and the handle **Send anyway** hands back. Decided by the code and the handle, never by the sentence —
 * a sentence is copy, and copy moves.
 */
function clipMarkedAsk(result: { ok: boolean; reason?: string; code?: string; ask?: string }): { question: string; handle: string } | null {
  if (result.ok || result.code !== 'CLIP_MARKED_ASK') return null;
  if (typeof result.ask !== 'string' || result.ask === '' || !result.reason) return null;
  return { question: result.reason, handle: result.ask };
}

// The testable seam: the two pure decisions this pane makes, hung where a test can reach them
// without a window. The test runs the code that draws the row rather than a second copy of the
// rule — a test that models the thing under test instead of calling it is the newest way to write
// one that cannot fail.
(globalThis as Record<string, unknown>).clipRowText = clipRowText;
(globalThis as Record<string, unknown>).clipMarkedAsk = clipMarkedAsk;
(globalThis as Record<string, unknown>).clipRowSource = clipRowSource;
(globalThis as Record<string, unknown>).clipRowBadge = clipRowBadge;
(globalThis as Record<string, unknown>).clipTypeLabel = clipTypeLabel;
(globalThis as Record<string, unknown>).clipTimeline = clipTimeline;
(globalThis as Record<string, unknown>).filterClips = filterClips;
(globalThis as Record<string, unknown>).clipMatches = clipMatches;
(globalThis as Record<string, unknown>).ClipboardView = ClipboardView;
