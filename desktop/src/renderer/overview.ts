/**
 * The Sidekick Overview's drawn parts (Figma frame `6:2`, handoff §6): **Recent activity**, the two
 * **device metric cards** and **Connection & security**.
 *
 * The hero is drawn by the shell (one status, five views of it — defect 96) and the media remote by
 * `RemoteView`. This class is the rest of the pane and nothing else — a class that grew to own the
 * whole screen would be `renderer.ts` again with a constructor.
 *
 * Module-free like the other panes: the page is CSP-locked and loads plain scripts, so a top-level
 * `export` here would emit a CommonJS module the renderer cannot require.
 *
 * ### Why this is a class and not functions in `renderer.ts`
 *
 * `renderer.ts` is reachable by no test — it needs `connect`, `shell` and a live DOM at module
 * scope — and the card once shipped drawing the five *oldest* events under "Recent activity"
 * because `.slice(0, 5)` ran over a store that returns events oldest-first. It was found by looking
 * at a screenshot. Moved here, the next one is catchable (`overviewView.test.ts`).
 */

interface OverviewBridge {
  activityEvents(): Promise<
    | { ok: true; data?: { events: ActivityEvent[]; error: string | null } }
    | { ok: false; reason?: string }
  >;
  disconnect(): Promise<unknown>;
  /** Start the link if it was stopped, then retry now — `connect` then `retryNow`, both existing. */
  reconnect(): Promise<unknown>;
}

/** The Connection & security card's four slots. */
interface SecurityParts {
  card: HTMLElement;
  badge: HTMLElement;
  title: HTMLElement;
  body: HTMLElement;
  actions: HTMLElement;
}

/** How many rows Overview's Recent activity draws — the handoff's four; the Activity pane has the rest. */
const RECENT_ROWS = 4;


/**
 * Run `fn` two frames from now: one frame to commit a start value, one to change it, which is what a
 * CSS transition needs to have something to travel from. Where there is no frame clock (a DOM double)
 * it runs now — the end state is the truth, and a test should see it rather than a start value.
 */
function afterNextPaint(fn: () => void): void {
  if (typeof requestAnimationFrame !== 'function') {
    fn();
    return;
  }
  requestAnimationFrame(() => requestAnimationFrame(fn));
}

class OverviewView {
  /** Generation counter for [refresh]: a route open, a launch and a reconnect can all begin one. */
  private refreshes = 0;

  /**
   * The fraction each vital last drew, by ring id. What makes a reading *travel*: the row is rebuilt
   * on every vitals update, and until 2026-09-17 every arc was born at its final offset, so its
   * `stroke-dashoffset` transition had nothing to transition from — the rings never once animated.
   * The new bar now starts where the old one was and moves. An id with no entry starts from empty,
   * which is the one fill a session shows; route changes do not replay it.
   */
  private readonly ringFractions = new Map<string, number>();

  /** Event `seq`s on screen after the last draw. `null` before the first, so first paint is still. */
  private recentSeqs: Set<number> | null = null;

  /** Whether the last status was connected, so the moment a session ends can be recorded. */
  private wasConnected = false;
  /** When this Mac last saw a session end — the Disconnected card's past-tense time. */
  private endedAtMs: number | null = null;

  constructor(
    private readonly bridge: OverviewBridge,
    private readonly recent: HTMLElement,
    /** The caption under "Recent activity", which says so while the phone is away. */
    private readonly recentSub: HTMLElement,
    private readonly security: SecurityParts,
    /** `shell.route`. Rows open Activity; Troubleshoot opens Settings → Connection. */
    private readonly route: (id: string, settingsPane?: string) => void,
    /** The two metric cards' host. Optional so a test can mount without them. */
    private readonly ringRow: HTMLElement | null = null,
  ) {
    this.setStatus({ phase: undefined, paired: false });
  }

  /**
   * Called from `render()` with the same status everything else on the screen reads.
   *
   * The write that the Disconnected card's time depends on lives here, in reach of a test, rather
   * than in `renderer.ts` — defect 67's lesson: a state machine fails at its edges, and an edge is a
   * write.
   */
  setStatus(status: { phase?: string; paired: boolean; lastFailureKind?: string }, nowMs: number = Date.now()): void {
    const connected = status.phase === 'connected';
    if (this.wasConnected && !connected) this.endedAtMs = nowMs;
    if (connected) this.endedAtMs = null;
    this.wasConnected = connected;

    this.recentSub.textContent = connected || !status.paired
      ? 'Latest events from your phone and Sidekick'
      // The log is recorded on this Mac, so the rows stay — and the caption says why nothing new
      // is arriving rather than leaving the list to look current.
      : 'Your phone is away. These were recorded on this Mac.';

    this.drawSecurity(
      securityCard({
        phase: status.phase,
        paired: status.paired,
        endedAt: this.endedAtMs === null ? null : activityClock(this.endedAtMs, nowMs),
        failed: Boolean(status.lastFailureKind),
      }),
    );
  }

  private drawSecurity(view: SecurityCardView): void {
    const { card, badge, title, body, actions } = this.security;
    card.dataset.state = view.state;
    card.dataset.layout = view.layout;
    const glyph: Record<string, string> = {
      connected: 'lock',
      connecting: 'spinner',
      disconnected: 'link-minus',
      unpaired: 'link',
    };
    badge.replaceChildren(iconSvg(glyph[view.state] ?? 'lock', 16));
    title.textContent = view.title;
    body.textContent = view.body;

    actions.replaceChildren();
    actions.hidden = view.actions.length === 0;
    for (const action of view.actions) {
      const button = document.createElement('button');
      button.type = 'button';
      button.dataset.action = action;
      if (action === 'disconnect') {
        button.className = 'button security-button is-destructive';
        button.textContent = 'Disconnect';
        button.addEventListener('click', () => void this.bridge.disconnect());
      } else if (action === 'reconnect') {
        button.className = 'button security-button is-strong';
        button.append(iconSvg('refresh', 14), document.createTextNode('Reconnect'));
        button.addEventListener('click', () => void this.bridge.reconnect());
      } else {
        button.className = 'button security-button is-ghost';
        button.append(iconSvg('wrench', 14), document.createTextNode('Troubleshoot'));
        button.addEventListener('click', () => this.route('settings', 'connection'));
      }
      actions.appendChild(button);
    }
  }

  /**
   * The two device metric cards (component 14): Battery and Storage, each its own card — icon badge,
   * label, a mono value, a caption, and a 4px bar.
   *
   * The data decision is `deviceVitals.ts`'s. Storage is free space everywhere, and an unknown
   * reading has **no fill element at all**: an empty bar reads as zero, and "never reported" is not
   * "flat". The badge stays neutral in every state; colour lives in the bar and the caption.
   */
  setVitals(battery: unknown, storage: unknown): void {
    if (!this.ringRow) return;
    // `deviceVitals.ts` carries no `export`, so its declarations are in this file's global scope.
    const rings = deviceStatusRings(
      battery as BatteryState | null,
      storage as StorageState | null,
    );
    this.ringRow.replaceChildren();
    for (const ring of rings) {
      const cell = document.createElement('div');
      cell.className = 'card vital';
      cell.dataset.ring = ring.id;
      // The tone is on the element rather than only in a colour, so a check can read the state
      // without sampling a pixel — and so the CSS has one thing to switch on.
      cell.dataset.tone = ring.tone;

      const head = document.createElement('div');
      head.className = 'vital-head';
      const badge = document.createElement('span');
      badge.className = 'vital-badge';
      badge.setAttribute('aria-hidden', 'true');
      badge.appendChild(iconSvg(ring.id === 'battery' ? 'battery' : 'storage', 15));
      const label = document.createElement('div');
      label.className = 'vital-label';
      label.textContent = ring.label;
      head.append(badge, label);

      const value = document.createElement('div');
      // Mono: a percentage and a byte size that update in place.
      value.className = 'vital-value mono';
      value.textContent = ring.value;

      const caption = document.createElement('div');
      caption.className = 'vital-caption';
      caption.textContent = ring.caption;

      const track = document.createElement('div');
      track.className = 'vital-track';
      track.setAttribute('aria-hidden', 'true');
      if (ring.fraction !== null) {
        // No fill element at all for an unknown value: an empty bar reads as zero, and "never
        // reported" is not "flat". The absence of the element IS the state, as it was for the arc.
        const fill = document.createElement('div');
        fill.className = 'vital-fill';
        const to = ring.fraction;
        const from = this.ringFractions.get(ring.id) ?? 0;
        // The inline transform is the animation's start; it is released to the reading two frames
        // later — one to commit the start, one to change it — which is what lets the transition run.
        fill.style.transform = `scaleX(${from})`;
        if (from !== to) {
          afterNextPaint(() => {
            fill.style.transform = `scaleX(${to})`;
          });
        }
        fill.dataset.fraction = String(to);
        this.ringFractions.set(ring.id, to);
        track.appendChild(fill);
      }

      cell.append(head, value, caption, track);
      this.ringRow.appendChild(cell);
    }
  }

  /**
   * Recent activity: the four newest events, and a way to all of them.
   *
   * The departure row for this said it *"needs a session store nothing writes yet"*.
   * `main/activity.ts` became that store on 2026-09-02, so this is that row being discharged rather
   * than a feature being invented.
   *
   * **Its concurrency is stated rather than only its type.** A route open, the launch and a
   * reconnect can each begin one of these, and two correct triggers a frame apart is exactly how
   * the Files pane assembled a wrong picture out of legal states. A run that is no longer the
   * newest discards its own result.
   */
  async refresh(): Promise<void> {
    const mine = ++this.refreshes;
    const result = await this.bridge.activityEvents();
    if (mine !== this.refreshes) return;

    // Where each row was, before the redraw — so rows that stay can slide to where they now are
    // instead of teleporting (FLIP). Keyed by `seq`, never by index: an index would call every row
    // moved and every row new, and the card would animate all five on every event.
    const before = new Map<number, number>();
    for (const node of Array.from(this.recent.children) as HTMLElement[]) {
      const seq = Number(node.dataset?.seq);
      if (Number.isFinite(seq) && typeof node.getBoundingClientRect === 'function') {
        before.set(seq, node.getBoundingClientRect().top);
      }
    }

    this.recent.replaceChildren();
    if (!result.ok || !result.data) {
      const failed = document.createElement('div');
      failed.className = 'recent-empty is-problem';
      // Failed is not empty, and the two are one bug apart everywhere else in this app.
      failed.textContent = 'The activity log could not be read.';
      this.recent.appendChild(failed);
      return;
    }

    // **`activityPage`, not `.slice(0, 5)`** — and the first version was the slice, which took the
    // *oldest* five: the store returns events in insertion order and the Activity pane sorts by
    // `seq` descending before paging. Calling the pager is also the fix that stays fixed, because
    // the card and the pane's first page are now the same expression and cannot come to disagree
    // about what "recent" means.
    const events = activityPage(result.data.events, 'all', 0, RECENT_ROWS).rows;
    if (events.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'recent-empty';
      empty.textContent =
        'Nothing yet. Transfers, calls and clipboard syncs appear here as they happen.';
      this.recent.appendChild(empty);
      return;
    }

    const previous = this.recentSeqs;
    this.recentSeqs = new Set(events.map((e) => e.seq));
    for (const event of events) {
      const row = this.recentRow(event);
      row.dataset.seq = String(event.seq);
      // New only if there *was* a previous draw and this row was not in it. First paint stays still.
      if (previous && !previous.has(event.seq)) row.classList.add('is-arriving');
      this.recent.appendChild(row);
    }
    this.settleRecent(before);
  }

  /**
   * Releases the arrival state, and slides surviving rows from their old position to their new one.
   * Everything is `transform` and `opacity`; nothing here changes layout. A no-op without layout
   * (a DOM double), which is why `recentSeqs` and the class — not this — are what a test reads.
   */
  private settleRecent(before: Map<number, number>): void {
    const rows = Array.from(this.recent.children) as HTMLElement[];
    for (const row of rows) {
      const old = before.get(Number(row.dataset?.seq));
      if (old === undefined || typeof row.getBoundingClientRect !== 'function') continue;
      const dy = old - row.getBoundingClientRect().top;
      if (dy !== 0) {
        row.style.transition = 'none';
        row.style.transform = `translateY(${dy}px)`;
      }
    }
    afterNextPaint(() => {
      for (const row of rows) {
        row.classList.remove('is-arriving');
        row.style.transition = '';
        row.style.transform = '';
      }
    });
  }

  /**
   * One activity row: time, tonal icon, two lines, right-hand metadata, chevron.
   *
   * **A `button`, not a `div`, because it genuinely opens something.** Every row routes to the
   * Activity pane, which is the full history this card shows four of — so the chevron is a promise
   * the row keeps, the hover is earned, and the keyboard gets it for free. A row that led nowhere
   * would get neither, whatever the reference drew.
   *
   * The shape of the row is decided in `shared/activity.ts` and read here. That split is the point:
   * which part of an event is a subtitle and which part is metadata is a *rule*, it is the same
   * rule the Activity pane would need, and a copy of it in this file is the second expression that
   * eventually disagrees with the first.
   */
  private recentRow(event: ActivityEvent): HTMLElement {
    const view = activityRowView(event);

    const row = document.createElement('button');
    row.type = 'button';
    row.className = 'recent-row';

    /*
     * **Both clocks, and which one goes where — departure O17, 2026-09-16.**
     *
     * The column is the **absolute** time, which is what the handoff draws in both places it shows
     * activity (`09:42` here, a mono TIME column in the Activity pane). The reported defect was
     * four rows all reading `3m ago`: a relative time is unreadable exactly when several events
     * arrive together, which on this product is most of the time — a call ringing, a call active
     * and a call ended are three rows inside a minute.
     *
     * The **relative** age is not discarded, because it is the more useful of the two at a glance
     * and it is what the previous build showed. It is on the row's accessible name and on its
     * `title`. That ordering is deliberate: the aria-label is the half a keyboard and a screen
     * reader reach, so the age is never behind hover alone — which is the same objection this pass
     * answers for the capability chips.
     */
    const now = Date.now();
    const clock = activityClock(event.at, now);
    const ago = activityWhen(event.at, now);
    // The accessible name is the whole row, in reading order, because a screen reader meets this as
    // one control rather than as five columns. Both clocks, because "09:42" alone makes a reader
    // do the subtraction and "3m ago" alone is the defect.
    const spoken = [`${clock}, ${ago}`, view.title, view.subtitle, view.device]
      .filter(Boolean)
      .join(', ');
    row.setAttribute('aria-label', `${spoken}. Open Activity`);

    const when = document.createElement('span');
    when.className = 'recent-when mono';
    when.textContent = clock;
    // Past an hour `activityWhen` falls back to `activityClock`, so this is the same string the
    // row already shows. `titleIfItAdds` is what stops a tooltip repeating the line under the
    // pointer — see defect 127, of which this was the second instance.
    titleIfItAdds(when, ago);

    const tile = document.createElement('span');
    tile.className = 'recent-tile';
    tile.setAttribute('aria-hidden', 'true');
    // The event's own tone, from the same rule the Activity pane's rows read (D23), so the two
    // cannot disagree about what a row means.
    tile.dataset.tone = view.tone;
    // A 15px glyph in the handoff's 30px badge.
    tile.appendChild(iconSvg(view.icon, 15));

    const main = document.createElement('span');
    main.className = 'recent-main';
    const title = document.createElement('span');
    title.className = 'recent-text';
    title.textContent = view.title;
    main.appendChild(title);
    if (view.subtitle) {
      const sub = document.createElement('span');
      sub.className = 'recent-detail';
      sub.textContent = view.subtitle;
      main.appendChild(sub);
    }

    const meta = document.createElement('span');
    meta.className = 'recent-meta';
    if (view.device) {
      const device = document.createElement('span');
      device.className = 'recent-device';
      device.appendChild(iconSvg('phone', 14));
      const name = document.createElement('span');
      name.textContent = view.device;
      device.appendChild(name);
      meta.appendChild(device);
    }
    if (view.badge) {
      const badge = document.createElement('span');
      badge.className = 'recent-badge mono';
      badge.textContent = view.badge;
      meta.appendChild(badge);
    }
    /*
     * **There is no `View log →` here any more — departure O18, 2026-09-16.**
     *
     * One row in five carried a text link *beside* the chevron every row already has, so the list
     * had two affordance vocabularies and the failure row was the odd one. The handoff's rows carry
     * neither: a mono time, a tinted icon, a description and a right-aligned detail, and nothing to
     * click at the row's end at all.
     *
     * **Nothing became unreachable.** The link went to Settings → Advanced, which is where
     * `logTail` is drawn, and it is reachable from the sidebar, from ⌘K, and from the Activity pane
     * this row's chevron opens. That was checked before the affordance was removed, on the same
     * rule that had it drawn in the first place — an affordance is added when it has a destination
     * and removed when the destination has another route, never removed on tidiness.
     */

    const chevron = iconSvg('chevron', 16);
    chevron.setAttribute('class', 'recent-chevron');

    row.append(when, tile, main, meta, chevron);
    row.addEventListener('click', () => this.route('activity'));
    return row;
  }
}

// The seam: the class, for `overviewView.test.ts`.
(globalThis as Record<string, unknown>).OverviewView = OverviewView;
