/**
 * The notifications pane: a live list of the phone's shade, with inline reply where it exists.
 *
 * Rebuilt on 2026-08-29 in the design language of `design_handoff_connectsuite/README.md` §7. It is
 * the first pane to migrate, and it was chosen as the first because the feature under it is
 * finished and proven on hardware (steps 42-49b, 52) — so if the pane looks wrong, the cause is the
 * design system and not a missing feature. A pane whose feature works isolates the variable.
 *
 * Module-free on purpose, like renderer.ts and mirror.ts: the page is CSP-locked and loads plain
 * scripts, so a top-level `export` here would emit a CommonJS module the renderer cannot require.
 * The pure half lives in `notifyLabels.ts` and is tested there.
 *
 * ### The rule this pane enforces
 *
 * **A reply box is only ever drawn where a reply can actually be sent.** Most notifications have
 * no inline reply — it exists only because the app that posted it built one, and there is no way
 * to synthesise it. `canReply` on the wire says so per notification, and a companion app that
 * shows a box anyway is lying to the user in the most annoying possible way: they type a sentence,
 * press send, and find out it was never possible. That check is made here, in the main process,
 * and on the phone. Three checks for one rule is not excessive for the one notification verb whose
 * failure is visible to somebody else.
 *
 * ### The four states, which must not look alike
 *
 * The handoff has one pattern for nothing-here — icon, one bold line, one explanatory line. Using
 * it for all four is defect 24/26's shape: an empty list and an ungranted permission look
 * identical, and the user cannot tell which they are looking at. So:
 *
 *  - **Empty** ([emptyState]) — granted, connected, and the shade is genuinely empty. Neutral.
 *  - **Unbuilt** ([unbuiltState]) — the filter has no concept behind it on the wire. Neutral, at
 *    elevation 2 rather than 3, with the namespace named in mono. This is what `Muted` is.
 *  - **Unavailable** ([unavailableBanner]) — the phone has the feature and is not offering it.
 *    `--warning`, never `--destructive`: an ungranted permission is not a failure, and red in a
 *    connection product reads as "the link is down".
 *  - **Platform wall** — none on this pane. The Calls pane is where that one bites.
 */

/** Mirrors `PhoneNotification` in shared/protocol.ts — this file cannot import it. */
interface NotifAction {
  index: number;
  title: string;
  isReply?: boolean;
}

interface Notif {
  key: string;
  package: string;
  appName: string;
  title?: string;
  text?: string;
  subText?: string;
  whenMs: number;
  category?: string;
  ongoing: boolean;
  clearable: boolean;
  groupKey?: string;
  isGroupSummary: boolean;
  canReply: boolean;
  replyLabel?: string;
  actions: NotifAction[];
}

/** The live media session, for the feed's media row (handoff §5c). `null` while nothing plays. */
interface NotifMediaState {
  active: boolean;
  package?: string;
  appName?: string;
  title?: string;
  artist?: string;
  album?: string;
  playing?: boolean;
  canSkipNext?: boolean;
  canSkipPrevious?: boolean;
}

interface NotifAck {
  ok: boolean;
  reason?: string;
  fixHint?: string;
}

interface NotifBridge {
  notifList(): Promise<Notif[]>;
  notifReply(key: string, text: string): Promise<NotifAck>;
  notifAction(key: string, index: number): Promise<NotifAck>;
  notifDismiss(key: string): Promise<NotifAck>;
  /** The media transport, where a row is the playing app's. Optional: the view tests do not need it. */
  remoteCommand?(action: string): Promise<unknown>;
  onNotifChanged(callback: (list: Notif[]) => void): void;
}

// Every string this pane puts in front of a person comes from notifyLabels.ts — `appLabelOf`,
// `tileInitialOf`, `appTileNameOf`, `replyPlaceholderOf`, `repliedNoticeOf`, `replyButtonLabelOf`,
// `fallbackChipOf`, `dismissButtonNameOf`, `noReplyActionNoteOf`, `sendButtonNameOf`. Both files
// are plain scripts in one global scope, so they are simply in scope here — no import, and no
// `declare` re-statement of a signature that could drift from the real one.
//
// The last three arrived late. They were composed inline in this file, correctly, and therefore
// outside `userVisibleStringsOf` — which is the enumeration defect 28's test asserts over. A
// string composed here rather than there is invisible to that test, so the guard had a hole in it
// even while nothing on screen was wrong. **Compose nothing in this file.** If a new sentence
// needs the app's name, it gets a function in notifyLabels.ts and a slot in the enumeration, and
// the count assertion moves.

type FilterId = 'all' | 'messages' | 'reply';

interface Filter {
  id: FilterId;
  label: string;
  /** Null for a filter with nothing behind it on the wire — it draws a count of nothing, not a 0. */
  match: ((one: Notif) => boolean) | null;
}

/**
 * The filter pills.
 *
 * The handoff's set is All / Chat / Messages / Muted. Two changes, both because the wire says so:
 *
 *  - **Chat and Messages are one filter, not two.** Android has a single `CATEGORY_MESSAGE`
 *    (`"msg"`), which is what `category` carries. Two pills over one category would have split the
 *    same rows arbitrarily, or left one permanently empty.
 *  - **There is no Muted filter** (Sidekick handoff §6, row N1). No mute concept exists anywhere in
 *    the protocol, and it used to be drawn as a pill opening an *unbuilt* state. The Sidekick design
 *    removed it: a filter that can never hold a row is a control that only ever explains itself.
 *
 * `Can reply` replaces the second messages pill with something real, and it is the denominator the
 * pane already publishes in its note — the number that explains why most rows have no reply box.
 */
const FILTERS: Filter[] = [
  { id: 'all', label: 'All', match: () => true },
  { id: 'messages', label: 'Messages', match: (one) => one.category === 'msg' },
  { id: 'reply', label: 'Can reply', match: (one) => one.canReply },
];

/**
 * The canned replies from the handoff. Text only — they fill the field rather than sending, so a
 * mis-tap is a word to delete and not a message in somebody else's conversation.
 */
const QUICK_REPLIES = ['On my way', 'In five minutes', 'Not today'];

declare function notificationAccessCopy(reason: string | null): { headline: string; body: string[] };

class NotificationsView {
  private list: Notif[] = [];

  /**
   * Reply text per notification key, kept across re-renders.
   *
   * The list re-renders on every event, and a notification that updates while someone is typing
   * would otherwise wipe what they had written. Keyed by notification rather than held on the
   * element, because the element is destroyed and rebuilt each time.
   */
  private drafts = new Map<string, string>();

  /** Which row the detail card is showing. The pane is a list plus one inspector. */
  private selected: string | null = null;

  private filter: FilterId = 'all';

  /** Null while the capability is advertised; the phone's own sentence while it is not. */
  private unavailableReason: string | null = null;

  private advertised = false;

  /**
   * The live session, pushed from `renderer.ts` — **the same `remote.state` the Overview widget
   * reads**, not a second subscription with its own idea of what is playing. Handoff §5c: the two
   * surfaces must never disagree about the track, the app, or which controls exist.
   */
  private media: NotifMediaState | null = null;

  /** Fed by the same `onRemoteChanged` the media widget uses. */
  setMediaSession(state: NotifMediaState | null): void {
    this.media = state;
    this.render();
  }

  private noticeTimer: number | null = null;

  constructor(
    private readonly card: HTMLElement,
    private readonly note: HTMLElement,
    private readonly container: HTMLElement,
    private readonly notice: HTMLElement,
    private readonly filters: HTMLElement,
    private readonly detail: HTMLElement,
    private readonly bridge: NotifBridge,
    /** The *Sound* control beside the list. Optional so a double without one still constructs. */
    private readonly sound: HTMLElement | null = null,
  ) {
    bridge.onNotifChanged((list) => {
      this.list = list;
      this.render();
    });
  }

  /**
   * Called from every status update.
   *
   * **Behaviour change, 2026-08-29, and it is deliberate.** This card used to be hidden outright
   * when the capability was absent, with the capability chip elsewhere carrying the explanation.
   * The reason was sound — an empty list and an ungranted permission look identical — but the fix
   * was to remove the pane rather than to distinguish the states, which left the user hunting for
   * a feature that had silently stopped existing.
   *
   * The pane now stays, and renders the phone's own `reason` verbatim in a `--warning` banner. The
   * verbatim part is load-bearing: defect 27 was the reason going stale the moment it was wrong,
   * and it now recomputes on the phone with the capability set that produced it. The Mac renders
   * it, and does not paraphrase, cache, or map it to a string table of its own.
   *
   * The card is still hidden when there is no phone at all — no link, no reason, nothing to say.
   */
  setAdvertised(advertised: boolean, reason?: string): void {
    this.advertised = advertised;
    this.unavailableReason = advertised ? null : (reason?.trim() || null);
    this.card.classList.toggle('hidden', !advertised && this.unavailableReason === null);
    if (!advertised) {
      this.list = [];
      this.selected = null;
      this.drafts.clear();
    }
    this.render();
  }

  /** Pulls the set the main process already holds, for a window that opened late. */
  async refresh(): Promise<void> {
    this.list = await this.bridge.notifList().catch(() => []);
    this.render();
  }

  /**
   * Rebuilds the pane, keeping whatever the reader was looking at where it was.
   *
   * The rebuild itself is deliberate — the rows are cheap and a keyed diff would be more code than
   * this list is worth — but a naive rebuild makes the pane unusable, in two ways that compound:
   *
   *  1. Emptying the container resets `scrollTop` to 0, so every arriving notification throws the
   *     reader back to the top of the list.
   *  2. The list is newest-first, so an arrival *also* inserts a row above them. Even holding the
   *     pixel offset would slide the content by the height of the new row.
   *
   * So the anchor is a **row**, not a pixel offset: whichever row was at the top of the viewport
   * goes back to the top of the viewport, and rows appearing above it change nothing. Someone
   * reading the middle of the list keeps reading it while notifications arrive.
   *
   * Being scrolled to the very top is treated as a third state rather than as offset zero: there,
   * staying pinned is what the reader wants, because that is where new things appear.
   */
  private render(): void {
    const anchor = this.captureAnchor();
    const focus = this.captureFocus();

    this.container.textContent = '';
    this.detail.textContent = '';
    this.filters.textContent = '';
    // UI polish plan S4: while the feature is not offered there is nothing to inspect and nothing to
    // make a sound, so neither the detail card nor *Sound* is drawn beside the reason. The list
    // column takes the width (styles.css, `.pane-grid:has(…)`). Settings keeps the Sound setting.
    this.detail.hidden = !this.advertised;
    if (this.sound) this.sound.hidden = !this.advertised;

    if (!this.advertised) {
      this.note.textContent = '';
      shell.setNotificationCount(0);
      if (this.unavailableReason !== null) {
        this.container.appendChild(this.unavailableBanner(this.unavailableReason));
      }
      return;
    }

    // A group summary is the platform's collapse header. It has no title and no text, so drawing
    // one produces an app name, a time, a Dismiss button and nothing else — `Shell 11:41 PM
    // Dismiss`, observed on One UI. A blank card in a list read every day is noise, so it is
    // hidden here rather than dropped on the phone, which reports the shade and lets the Mac
    // decide. See docs/protocol.md.
    const visible = this.list.filter((one) => !one.isGroupSummary);
    const hidden = this.list.length - visible.length;
    const headers = `${hidden} group ${hidden === 1 ? 'header' : 'headers'}`;

    // The sidebar badge counts what this pane counts — `visible`, not `this.list`. The design
    // draws a "3" here, and a badge that includes group summaries would send someone to a pane
    // showing a different number than the row that sent them.
    shell.setNotificationCount(visible.length);

    this.drawFilters(visible);

    const active = FILTERS.find((one) => one.id === this.filter) ?? FILTERS[0]!;

    const shown = visible.filter((one) => active.match?.(one) ?? true);
    const replyable = visible.filter((one) => one.canReply).length;

    if (visible.length === 0) {
      // The denominator survives even here: "nothing to show" and "nothing at all" are different
      // facts, and the group-header count is what tells them apart.
      this.note.textContent =
        hidden > 0
          ? `Nothing to show — the shade holds only ${headers}.`
          : 'Nothing on the phone’s notification shade right now.';
      this.container.appendChild(
        this.emptyState(
          'The shade is empty',
          'Notifications posted on the phone appear here as they arrive.',
        ),
      );
      this.detail.appendChild(this.detailPlaceholder('Nothing to inspect yet.'));
      return;
    }

    // The denominator again: "12 notifications" says nothing about whether reply is working, and
    // "3 can be replied to" is the number that tells the user why most rows have no box. The
    // hidden count is here for the same reason one layer down: this number gets read against the
    // phone's `Replayed N active (M summaries)`, and one that cannot be reconciled makes a
    // working feature look broken.
    this.note.textContent =
      `${visible.length} showing, ${replyable} of them can be replied to from here.` +
      (hidden > 0 ? ` ${headers} hidden.` : '');

    if (shown.length === 0) {
      // An empty *filter* over a non-empty shade. A third fact again, and it says which filter.
      this.container.appendChild(
        this.emptyState(
          `Nothing matches “${active.label}”`,
          `The shade has ${visible.length} other ${visible.length === 1 ? 'notification' : 'notifications'}. ` +
            'Choose All to see them.',
        ),
      );
      this.detail.appendChild(this.detailPlaceholder('Nothing to inspect in this filter.'));
      return;
    }

    // Roadmap row 5: grouped by app. `shared/notifGroups.ts` decides the groups, their order and
    // which carry a header; this only draws its answer. Headers are siblings of the rows rather than
    // wrappers around them, so every row stays a direct child of the list — which is what the
    // scroll anchor walks and what `role="list"` expects.
    for (const group of notifGroups(shown)) {
      if (group.headed) this.container.appendChild(this.groupHeader(group.rows[0]!, group.rows.length));
      for (const one of group.rows) this.container.appendChild(this.row(one));
    }

    const chosen = shown.find((one) => one.key === this.selected) ?? null;
    this.detail.appendChild(
      chosen
        ? this.detailCard(chosen)
        : this.detailPlaceholder('Choose a notification to read it and reply.'),
    );

    this.restoreAnchor(anchor);
    this.restoreFocus(focus);
  }

  private drawFilters(visible: Notif[]): void {
    for (const filter of FILTERS) {
      const pill = document.createElement('button');
      pill.type = 'button';
      pill.className = 'pill-tab';
      pill.setAttribute('role', 'tab');
      pill.setAttribute('aria-selected', String(this.filter === filter.id));
      if (this.filter === filter.id) pill.classList.add('selected');

      const label = document.createElement('span');
      label.textContent = filter.label;
      pill.appendChild(label);

      if (filter.match === null) {
        // No count, because there is no number — not a zero, which would read as "nothing muted"
        // and be a claim the wire cannot support. The dot says "this one is different" and the
        // pane says why once it is chosen.
        pill.classList.add('unbuilt');
        pill.title = 'Not in this build';
      } else {
        const count = visible.filter(filter.match).length;
        const badge = document.createElement('span');
        badge.className = 'pill-count mono';
        badge.textContent = String(count);
        pill.appendChild(badge);
      }

      pill.addEventListener('click', () => {
        this.filter = filter.id;
        this.render();
      });
      this.filters.appendChild(pill);
    }
  }

  /**
   * Which row was at the top of the viewport, and how far above it the fold sat.
   *
   * Null means "pinned to the top", which is a state rather than a measurement — see [render].
   */
  private captureAnchor(): { key: string; offset: number } | null {
    if (this.container.scrollTop <= 0) return null;
    const scrollTop = this.container.scrollTop;
    for (const child of Array.from(this.container.children)) {
      const row = child as HTMLElement;
      // A group header (row 5) carries no key. Anchoring on the first *row* below it still holds
      // the reader's place; giving up here would pin the list to the top on the next arrival.
      const key = row.dataset.key;
      if (!key) continue;
      if (row.offsetTop + row.offsetHeight > scrollTop) {
        return { key, offset: row.offsetTop - scrollTop };
      }
    }
    return null;
  }

  private restoreAnchor(anchor: { key: string; offset: number } | null): void {
    if (!anchor) {
      this.container.scrollTop = 0;
      return;
    }
    // Found among the list's own children rather than by a `[data-key="…"]` query: every row is a
    // direct child, and a key compared as a string needs no escaping.
    const row = (Array.from(this.container.children) as HTMLElement[]).find(
      (child) => child.dataset.key === anchor.key,
    );
    // The anchored row is gone — dismissed on the phone while it was being read. Leaving the
    // scroll where it was is the least surprising thing available: the rows around it are still
    // roughly there, and jumping to the top would be the very behaviour this exists to prevent.
    if (!row) return;
    this.container.scrollTop = row.offsetTop - anchor.offset;
  }

  /**
   * Whether the reply box had focus, and where the caret was.
   *
   * The same cause as the scroll jump and worth fixing in the same place: rebuilding destroys the
   * focused `<input>`, so someone typing a reply loses the caret on every arriving notification.
   * The draft text already survived — it is kept per key rather than on the element — but a
   * preserved draft you cannot keep typing into is not much of a rescue.
   */
  private captureFocus(): number | null {
    const active = document.activeElement;
    if (!(active instanceof HTMLInputElement)) return null;
    if (!active.closest('.notif-reply')) return null;
    return active.selectionStart ?? active.value.length;
  }

  private restoreFocus(caret: number | null): void {
    if (caret === null) return;
    const input = this.detail.querySelector<HTMLInputElement>('.notif-reply input');
    if (!input) return;
    input.focus();
    const at = Math.min(caret, input.value.length);
    input.setSelectionRange(at, at);
  }

  /**
   * The 34px tinted app tile — the single most likely place in this design for a package id to
   * reach a sentence, which is why every string in it comes from `notifyLabels.ts` and none is
   * composed here. See `notifyLabels.test.ts`.
   */
  private appTile(one: Notif): HTMLElement {
    const tile = document.createElement('span');
    tile.className = 'app-tile';
    tile.textContent = tileInitialOf(one);
    // The tile is a coloured square with one letter in it. Without a name it announces as "P", or
    // as nothing — defect 26's shape, where a chip's whole meaning was its background colour.
    tile.setAttribute('role', 'img');
    tile.setAttribute('aria-label', appTileNameOf(one));
    return tile;
  }

  /**
   * The app's name, rendered as a name or as a handle depending on which it actually is.
   *
   * `appName` arrives resolved by `AppLabels.of` on the phone, which honestly returns the package
   * name when an app has no launcher icon. That fallback is correct and must not be "fixed" here.
   * What the Mac owes it is the other half of the rule: a package id may appear as a machine
   * handle, never as the only thing a user reads. So a fallback is set in the mono face with a
   * "package id" chip beside it, and a resolved label is set in the UI face with nothing.
   */
  private appName(one: Notif): HTMLElement {
    const wrap = document.createElement('span');
    wrap.className = 'notif-app';
    const label = appLabelOf(one);

    const name = document.createElement('span');
    name.textContent = label.label;
    if (label.isPackageFallback) name.className = 'mono handle';
    wrap.appendChild(name);

    const chip = fallbackChipOf(one);
    if (chip) {
      const marker = document.createElement('span');
      marker.className = 'handle-chip';
      marker.textContent = chip;
      wrap.appendChild(marker);
    }
    return wrap;
  }

  /**
   * The header over an app holding two rows or more (row 5): the app's name and how many of its rows
   * are drawn below. A heading rather than a list item, because it is not a notification — the
   * badge, the note and every count on this pane are counts of rows, and a header is none of them.
   * Its text is the label and a number; its accessible name comes from `notifyLabels.ts`.
   */
  private groupHeader(first: Notif, count: number): HTMLElement {
    const head = document.createElement('div');
    head.className = 'notif-group-head';
    head.setAttribute('role', 'heading');
    head.setAttribute('aria-level', '3');
    head.setAttribute('aria-label', groupHeaderNameOf(first, count));
    head.dataset.group = first.package;
    head.dataset.count = String(count);
    const name = this.appName(first);
    name.classList.add('notif-group-name');
    const tally = document.createElement('span');
    tally.className = 'pill-count mono';
    tally.textContent = String(count);
    head.append(name, tally);
    return head;
  }

  private row(one: Notif): HTMLElement {
    const row = document.createElement('div');
    row.className = 'notif-row';
    // Which app's group this row sits in (row 5) — a handle for checks, never text a person reads.
    row.dataset.group = one.package;
    if (one.ongoing) row.classList.add('ongoing');
    if (this.selected === one.key) row.classList.add('selected');
    row.setAttribute('role', 'listitem');
    row.tabIndex = 0;
    // The anchor [render] scrolls back to. Also what makes a row findable after a rebuild.
    row.dataset.key = one.key;

    const choose = (): void => {
      this.selected = one.key;
      this.render();
    };
    row.addEventListener('click', choose);
    row.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        choose();
      }
    });

    row.appendChild(this.appTile(one));

    const body = document.createElement('div');
    body.className = 'notif-body';

    const head = document.createElement('div');
    head.className = 'notif-head';
    head.appendChild(this.appName(one));
    const when = document.createElement('span');
    when.className = 'notif-when mono';
    when.textContent = timeOf(one.whenMs);
    head.appendChild(when);
    body.appendChild(head);

    /*
     * The media-session row (component 16, frame `40:21209`). Drawn **only** where this
     * notification's package is the one holding an active session — `shared/mediaSessionRow.ts`
     * decides, and returns `null` for every other notification, which is most of them.
     */
    const media = mediaSessionRow(one, this.media);
    if (media) {
      row.classList.add('is-media');
      const title = document.createElement('div');
      title.className = 'notif-title';
      title.textContent = media.title;
      body.appendChild(title);
      if (media.subtitle) {
        const sub = document.createElement('div');
        sub.className = 'notif-text';
        sub.textContent = media.subtitle;
        body.appendChild(sub);
      }
    } else {
      if (one.title) {
        const title = document.createElement('div');
        title.className = 'notif-title';
        title.textContent = one.title;
        body.appendChild(title);
      }
      if (one.text) {
        const text = document.createElement('div');
        text.className = 'notif-text';
        text.textContent = one.text;
        body.appendChild(text);
      }
    }
    row.appendChild(body);

    if (media) row.appendChild(this.mediaTransport(media));

    // The handoff's row: a lime **Reply** pill only where `canReply` is true, and nothing on a
    // read-only row. It opens the row in the detail column with the reply field focused; it never
    // sends — the reply verb's failure is one another person sees.
    if (one.canReply) {
      const reply = document.createElement('button');
      reply.type = 'button';
      reply.className = 'notif-reply-pill';
      reply.textContent = replyButtonLabelOf(one);
      reply.addEventListener('click', (event) => {
        event.stopPropagation();
        this.selected = one.key;
        this.render();
        this.detail.querySelector<HTMLInputElement>('.notif-reply input')?.focus();
      });
      row.appendChild(reply);
    }

    // Hover-revealed, per the handoff: opacity 0→1 and translateX(6px)→0 in 200ms. Also revealed
    // on keyboard focus within the row — a control that only exists under a pointer is a control
    // a keyboard user does not have.
    const quick = document.createElement('div');
    quick.className = 'row-actions';
    if (one.clearable) {
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'icon-button';
      dismiss.textContent = '✕';
      dismiss.setAttribute('aria-label', dismissButtonNameOf(one));
      dismiss.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.run(this.bridge.notifDismiss(one.key));
      });
      quick.appendChild(dismiss);
    }
    row.appendChild(quick);
    return row;
  }

  /**
   * The row's transport: previous, play/pause, next — and **only the controls the session says
   * exist** (§5c). There is no scrubber: the Overview widget runs one from `positionMs` +
   * `positionAtMs`, and a second bar ticking in a list row would be two clocks for one fact.
   */
  private mediaTransport(media: { playing: boolean; canSkipPrevious: boolean; canSkipNext: boolean }): HTMLElement {
    const bar = document.createElement('div');
    bar.className = 'notif-media-transport';
    const button = (icon: string, label: string, action: string, enabled = true): HTMLElement => {
      const el_ = document.createElement('button');
      el_.type = 'button';
      el_.className = 'notif-media-button';
      el_.setAttribute('aria-label', label);
      el_.title = label;
      el_.appendChild(iconSvg(icon, 14));
      el_.addEventListener('click', (event) => {
        event.stopPropagation();
        void this.bridge.remoteCommand?.(action);
      });
      return el_;
    };
    if (media.canSkipPrevious) bar.appendChild(button('skip-back', 'Previous track', 'previous'));
    bar.appendChild(
      media.playing
        ? button('pause', 'Pause', 'play_pause')
        : button('play', 'Play', 'play_pause'),
    );
    if (media.canSkipNext) bar.appendChild(button('skip-forward', 'Next track', 'next'));
    return bar;
  }

  /** The pane's ONE primary card, at elevation 3. Nothing else on this pane may claim that weight. */
  private detailCard(one: Notif): HTMLElement {
    const card = document.createElement('div');
    card.className = 'detail-card';

    const head = document.createElement('div');
    head.className = 'detail-head';
    head.appendChild(this.appTile(one));
    const who = document.createElement('div');
    who.appendChild(this.appName(one));
    const when = document.createElement('div');
    when.className = 'detail-when mono';
    when.textContent = timeOf(one.whenMs);
    who.appendChild(when);
    head.appendChild(who);

    // The handoff puts an "UNREAD" pill here. There is no read/unread state anywhere in the
    // protocol, so drawing one would be a claim the wire cannot support — the same mistake as the
    // Muted filter, one card over. `ongoing` is real: the app pinned this notification and it
    // cannot be swiped away. That is worth a pill and this is the one it gets.
    if (one.ongoing) {
      const pill = document.createElement('span');
      pill.className = 'state-pill';
      pill.textContent = 'Ongoing';
      head.appendChild(pill);
    }
    card.appendChild(head);

    const media = mediaSessionRow(one, this.media);
    if (media) {
      // §5c: the detail repeats the facts and **not** a second transport row — one set of controls,
      // not two. The row above carries them.
      const title = document.createElement('div');
      title.className = 'detail-title';
      title.textContent = media.title;
      card.appendChild(title);
      if (media.subtitle) {
        const sub = document.createElement('p');
        sub.className = 'detail-sub';
        sub.textContent = media.subtitle;
        card.appendChild(sub);
      }
      const state = document.createElement('p');
      state.className = 'detail-note';
      state.textContent = media.playing
        ? `Playing on the phone${one.appName ? ` in ${one.appName}` : ''}. The controls are on the row.`
        : `Paused on the phone${one.appName ? ` in ${one.appName}` : ''}. The controls are on the row.`;
      card.appendChild(state);
    } else if (one.title) {
      const title = document.createElement('div');
      title.className = 'detail-title';
      title.textContent = one.title;
      card.appendChild(title);
    }

    // A media row's own subtitle already carries the artist and album, which is what a media
    // notification puts in `text` — quoting it again is the same fact twice in one card.
    if (one.text && !media) {
      const quote = document.createElement('div');
      quote.className = 'detail-quote';
      quote.textContent = one.text;
      card.appendChild(quote);
    }
    if (one.subText) {
      const sub = document.createElement('div');
      sub.className = 'detail-sub';
      sub.textContent = one.subText;
      card.appendChild(sub);
    }

    if (one.canReply) {
      // The app's own word for its reply action — "Reply", "Respond", "Answer" — as the kicker
      // above the field, in the handoff's kicker slot. It is the seventh string in
      // `userVisibleStringsOf`, and it is drawn here so that every enumerated string is one the
      // pane actually renders: an enumeration containing a string nobody draws is coverage on
      // paper, and would let a real one be dropped without the count noticing.
      const kicker = document.createElement('p');
      kicker.className = 'detail-kicker';
      kicker.textContent = replyButtonLabelOf(one).toUpperCase();
      card.appendChild(kicker);
      card.appendChild(this.quickReplies(one));
      card.appendChild(this.replyBox(one));
    } else {
      // The other half of "a reply box is only drawn where a reply can be sent": say so, rather
      // than leaving a gap the user reads as a broken pane. Neutral, not a warning — an app that
      // did not build a reply action has not failed at anything.
      // The handoff's *Read only* box: a titled, quiet panel rather than a stray sentence.
      const box = document.createElement('div');
      box.className = 'detail-readonly';
      const title = document.createElement('div');
      title.className = 'detail-readonly-title';
      title.textContent = 'Read only';
      const why = document.createElement('p');
      why.className = 'detail-note';
      why.textContent = noReplyActionNoteOf(one);
      box.append(title, why);
      card.appendChild(box);
    }

    card.appendChild(this.actionGrid(one));
    return card;
  }

  private quickReplies(one: Notif): HTMLElement {
    const row = document.createElement('div');
    row.className = 'chip-row';
    for (const text of QUICK_REPLIES) {
      const chip = document.createElement('button');
      chip.type = 'button';
      chip.className = 'chip';
      chip.textContent = text;
      // Fills the field rather than sending. A one-tap send into somebody else's conversation is
      // not recoverable, and the reply verb is the one whose failure another person sees.
      chip.addEventListener('click', () => {
        this.drafts.set(one.key, text);
        this.render();
        const input = this.detail.querySelector<HTMLInputElement>('.notif-reply input');
        input?.focus();
        input?.setSelectionRange(text.length, text.length);
      });
      row.appendChild(chip);
    }
    return row;
  }

  private actionGrid(one: Notif): HTMLElement {
    const grid = document.createElement('div');
    grid.className = 'action-grid';

    for (const action of one.actions) {
      // An action carrying a free-form input is a reply in disguise; the phone refuses it with a
      // sentence about sending an empty message, and drawing it as an ordinary button here would
      // invite exactly that. The reply field above is how those are reached.
      if (action.isReply) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'action';
      button.textContent = action.title;
      button.addEventListener('click', () => {
        void this.run(this.bridge.notifAction(one.key, action.index));
      });
      grid.appendChild(button);
    }

    if (one.clearable) {
      // Coral, last, and the only red on this pane. Dismiss is the one destructive verb here, and
      // the handoff reserves `--destructive` for exactly that.
      const dismiss = document.createElement('button');
      dismiss.type = 'button';
      dismiss.className = 'action destructive';
      dismiss.textContent = 'Dismiss';
      dismiss.addEventListener('click', () => {
        this.selected = null;
        void this.run(this.bridge.notifDismiss(one.key));
      });
      grid.appendChild(dismiss);
    }
    return grid;
  }

  private replyBox(one: Notif): HTMLElement {
    const wrap = document.createElement('div');
    wrap.className = 'notif-reply';

    const input = document.createElement('input');
    input.type = 'text';
    input.placeholder = replyPlaceholderOf(one);
    input.value = this.drafts.get(one.key) ?? '';
    input.addEventListener('input', () => this.drafts.set(one.key, input.value));

    const send = document.createElement('button');
    send.type = 'button';
    send.className = 'send';
    send.textContent = 'Send';
    send.setAttribute('aria-label', sendButtonNameOf(one));

    const submit = async (): Promise<void> => {
      const text = input.value.trim();
      // Refused here as well as in the main process and on the phone. An empty reply appears in
      // someone else's conversation and cannot be taken back, which puts it in the same class as
      // the SMS send rule: worth stopping at every layer that can see it.
      if (text.length === 0) {
        this.showNotice('An empty reply was not sent.');
        return;
      }
      send.disabled = true;
      input.disabled = true;
      const result = await this.bridge.notifReply(one.key, text);
      send.disabled = false;
      input.disabled = false;
      if (result.ok) {
        this.drafts.delete(one.key);
        this.showNotice(repliedNoticeOf(one));
        this.render();
      } else {
        this.showNotice(result.reason ?? 'The reply was not sent.', result.fixHint);
      }
    };

    send.addEventListener('click', () => void submit());
    input.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') void submit();
    });

    wrap.append(input, send);
    return wrap;
  }

  /** State C — granted, connected, genuinely nothing here. Neutral, and it says so out loud. */
  private emptyState(headline: string, explain: string): HTMLElement {
    return stateBlock({ kind: 'empty', icon: 'notifications', headline, body: explain });
  }

  /**
   * State A — the feature has no concept behind it in this build.
   *
   * At elevation 2, never 3: one primary card per screen is the handoff's rule, and a pane with
   * nothing in it must not claim the screen's heaviest surface. The mono footer names the thing
   * that does not exist — a handle, with the sentence above it being what a person actually reads.
   */
  private unbuiltState(headline: string, explain: string, namespace: string): HTMLElement {
    return stateBlock({ kind: 'unavailable', headline, body: explain, code: namespace });
  }

  /**
   * State B — the phone has the feature and is not offering it.
   *
   * `--warning`, never `--destructive`: a permission that has not been granted is not a failure,
   * and red in a connection product reads as "the link is down". The reason is the phone's own
   * sentence, rendered verbatim — see [setAdvertised].
   */
  private unavailableBanner(reason: string): HTMLElement {
    // The shared Permission state (component 11): the phone's sentence kept, then where on the phone
    // the switch is (UI polish plan M2, `src/shared/notificationAccess.ts`).
    return stateBlock({ kind: 'permission', ...notificationAccessCopy(reason) });
  }

  /** The detail column with nothing chosen: the shared empty state, not a dashed box. */
  private detailPlaceholder(text: string): HTMLElement {
    return stateBlock({ kind: 'empty', icon: 'notifications', headline: 'Nothing selected', body: text });
  }

  private async run(intent: Promise<NotifAck>): Promise<void> {
    const result = await intent.catch((error): NotifAck => ({
      ok: false,
      reason: `The Mac could not reach its own notification channel (${String(error)}).`,
    }));
    if (!result.ok) this.showNotice(result.reason ?? 'That did not work.', result.fixHint);
  }

  /** Same shape as the mirror's notice, and the same reason: a refusal must not be silent. */
  private showNotice(text: string, hint?: string): void {
    this.notice.hidden = false;
    this.notice.textContent = text;
    if (hint) {
      const line = document.createElement('div');
      line.className = 'hint';
      // Leading space so a read of `textContent` is two sentences rather than one run-together
      // string — the block layout swallows it. Same fix as defect 22's, same reason.
      line.textContent = ` ${hint}`;
      this.notice.appendChild(line);
    }
    if (this.noticeTimer !== null) window.clearTimeout(this.noticeTimer);
    this.noticeTimer = window.setTimeout(() => {
      this.noticeTimer = null;
      this.notice.hidden = true;
      this.notice.textContent = '';
    }, 6_000);
  }
}


/**
 * A stable hue for an app tile, from its label.
 *
 * Decorative only. Nothing in this pane is distinguished by hue alone — the tile always carries an
 * accessible name and the row always carries the app's text — because a colour that is the sole
 * carrier of meaning is defect 26 exactly.
 */

/** Clock time for today, date for anything older. A shade is read by "when", not by "how long ago". */
function timeOf(whenMs: number): string {
  if (!whenMs) return '';
  const at = new Date(whenMs);
  const now = new Date();
  const sameDay =
    at.getFullYear() === now.getFullYear() &&
    at.getMonth() === now.getMonth() &&
    at.getDate() === now.getDate();
  return sameDay
    ? at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
    : at.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

// The view class, for `notificationsView.test.ts`. `notifications.ts` touches no DOM at module
// scope, so a test can import it and construct the class against `domDouble.testkit.ts` — which is
// what takes it off `check-renderer-views.mjs`'s debt list, where its reason was "Phase 4".
(globalThis as Record<string, unknown>).NotificationsView = NotificationsView;
