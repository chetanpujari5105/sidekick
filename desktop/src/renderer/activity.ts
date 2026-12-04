/**
 * The Activity screen.
 *
 * The design's artboard is a filtered, paged table with a summary rail — a donut, a seven-day
 * sparkline, and an export button. What it does not draw is any state other than *nine rows and a
 * pager*, and this pane is in one of five (`shared/activity.ts`). The two that matter most are
 * A3 and A4: **nothing has ever happened** and **nothing matches this filter** are different
 * sentences, and the design's artboard would render them as the same blank table.
 *
 * Module-free like the other panes: the page is CSP-locked and loads plain scripts. Every decision
 * worth asserting lives in `shared/activity.ts` and is tested there; this file is the drawing, and
 * it is deliberately thin so that "what the pane decided" and "what the pane painted" cannot drift.
 */

interface ActivityBridgeResult<T> {
  ok: boolean;
  data?: T;
  reason?: string;
}

interface ActivityBridge {
  activityEvents(): Promise<
    ActivityBridgeResult<{
      events: ActivityEvent[];
      error: string | null;
      stats: { read: number; skipped: number; recorded: number; dropped: number };
    }>
  >;
  activityExportCsv(): Promise<ActivityBridgeResult<{ path: string }>>;
}

/**
 * Fifty a page, in a list that scrolls inside its card (owner's call after feedback round 1). Nine was the
 * design's drawing, and on a 1440-tall display it left most of the card empty under a pager. Fifty
 * fills a 2560×1440 window and keeps a page cheap to draw; the pager stays for the rest.
 */
const ACTIVITY_PAGE_SIZE = 50;

class ActivityView {
  private fetch: ActivityFetch = { kind: 'idle' };
  private filter: ActivityCategory | 'all' = 'all';
  private page = 0;
  private stats = { read: 0, skipped: 0, recorded: 0, dropped: 0 };
  /**
   * Set while a fetch is in flight so a second caller **joins the run** rather than starting one.
   *
   * The Files pane reached the one state its tagged union existed to make impossible by having a
   * route open and a capability arrive within a frame of each other, both calling `refresh()`.
   * This pane has the same two triggers. `CLAUDE.md`: *anything that can be triggered by more than
   * one event needs its concurrency stated, not just its type.*
   */
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly bridge: ActivityBridge,
    private readonly host: HTMLElement,
  ) {}

  async refresh(): Promise<void> {
    if (this.inFlight) return this.inFlight;
    this.inFlight = this.run();
    try {
      await this.inFlight;
    } finally {
      this.inFlight = null;
    }
  }

  private async run(): Promise<void> {
    // Only the first load shows a spinner. A refresh over a drawn table that blanks it and redraws
    // it is a flicker that reads as a bug, and the table it replaces is not stale enough to matter.
    if (this.fetch.kind === 'idle') {
      this.fetch = { kind: 'loading' };
      this.draw();
    }
    const result = await this.bridge.activityEvents();
    if (!result.ok || !result.data) {
      this.fetch = { kind: 'failed', reason: result.reason ?? 'The activity log could not be read.' };
    } else if (result.data.error) {
      // The store's own read error, carried beside the events rather than instead of them. This is
      // the branch that keeps A2 apart from A3 at the IPC boundary.
      this.fetch = { kind: 'failed', reason: result.data.error };
    } else {
      this.fetch = { kind: 'ready', events: result.data.events };
      this.stats = result.data.stats;
    }
    this.draw();
  }

  private setFilter(next: ActivityCategory | 'all'): void {
    this.filter = next;
    this.page = 0;
    this.draw();
  }

  private draw(): void {
    const events = this.fetch.kind === 'ready' ? this.fetch.events : [];
    const paged = activityPage(events, this.filter, this.page, ACTIVITY_PAGE_SIZE);
    this.page = paged.page;
    const view = activityPaneView(this.fetch, this.filter, paged.matched);

    const layout = document.createElement('div');
    layout.className = 'activity-layout';

    const main = document.createElement('section');
    main.className = 'card activity-main';

    // The chip row is drawn in every state except the two that have nothing to filter. In A4 it is
    // the way out — a card that says "no Calls activity" above a row with no All chip would be a
    // dead end, which is one of the four differences A3 and A4 are asserted to have.
    if (this.fetch.kind === 'ready' && events.length > 0) main.appendChild(this.chips(events));

    if (view.showsTable) {
      main.appendChild(this.table(paged.rows));
      main.appendChild(this.pager(paged));
    } else {
      main.appendChild(this.stateCard(view));
    }

    layout.appendChild(main);
    if (view.showsTable) layout.appendChild(this.rail(events));
    this.host.replaceChildren(layout);

    /*
     * The clipped-text tooltips, set **after** the rows are in the document, because until then
     * `scrollWidth` and `clientWidth` are both zero and every row reads as fitting. One pass over
     * the drawn rows rather than a call per row: the widths are read together, so the layout is
     * flushed once instead of once per detail cell.
     */
    for (const cell of Array.from(this.host.querySelectorAll<HTMLElement>('.activity-detail'))) {
      titleWhenClipped(cell, cell.dataset.fullText ?? cell.textContent ?? '');
    }
  }

  /**
   * The filter chips, with counts.
   *
   * A chip is drawn for a category **only when the log contains one**, plus `All` always. A chip
   * that is permanently empty is a filter offering a state the user cannot reach anything through,
   * and the count is what stops the chip itself becoming another empty/absent ambiguity: `Calls 0`
   * would be indistinguishable from a Calls chip over a log this Mac has never recorded a call in.
   */
  private chips(events: ActivityEvent[]): HTMLElement {
    const row = document.createElement('div');
    row.className = 'activity-chips';
    row.setAttribute('role', 'tablist');
    row.setAttribute('aria-label', 'Filter activity');

    const present = ACTIVITY_CATEGORIES.filter((c) => events.some((e) => e.category === c));
    const options: { id: ActivityCategory | 'all'; label: string; count: number }[] = [
      { id: 'all', label: 'All', count: events.length },
      ...present.map((c) => ({
        id: c,
        label: CATEGORY_LABELS[c],
        count: events.filter((e) => e.category === c).length,
      })),
    ];

    for (const option of options) {
      // Drawn by the shared filter tab (UI polish plan S6): a tab in a tablist, like Messages and
      // Clipboard, rather than a pressed toggle. Every option is counted, as before.
      const chip = filterTab({
        label: option.label,
        count: option.count,
        selected: option.id === this.filter,
        hook: 'activity-chip',
        onSelect: () => this.setFilter(option.id),
      });
      row.appendChild(chip);
    }
    return row;
  }

  private table(rows: ActivityEvent[]): HTMLElement {
    const table = document.createElement('div');
    table.className = 'activity-table';

    const head = document.createElement('div');
    head.className = 'activity-head';
    for (const column of ['ACTIVITY', 'DETAILS', 'TIME']) {
      const cell = document.createElement('span');
      cell.textContent = column;
      head.appendChild(cell);
    }
    table.appendChild(head);
    // The rows scroll; the column heads do not. A fresh element each draw, so a new page starts at its top.
    const list = document.createElement('div');
    list.className = 'activity-rows';
    table.appendChild(list);

    const now = Date.now();
    for (const event of rows) {
      const line = document.createElement('div');
      line.className = 'activity-row';

      const kind = document.createElement('span');
      kind.className = 'activity-kind';
      const dot = document.createElement('span');
      dot.className = 'activity-dot';
      // The **event's** tone, not its category's (D23). Most rows are neutral; lime, amber and red
      // are earned by a connection coming up, a refusal and a real failure.
      dot.dataset.tone = activityTone(event);
      const kindText = document.createElement('span');
      kindText.textContent = event.kind;
      kind.append(dot, kindText);

      const detail = document.createElement('span');
      detail.className = 'activity-detail';
      // textContent, never innerHTML: a detail can carry a file name somebody else chose.
      detail.textContent = event.detail;
      // The tooltip is set after this row is in the document — see the `titleWhenClipped` pass at
      // the foot of this render. Setting it here put the element's own visible text under the
      // pointer on every row that fitted, 9 of 9 in the sweep that found it.
      detail.dataset.fullText = event.detail;

      const when = document.createElement('span');
      when.className = 'activity-time mono';
      when.textContent = activityWhen(event.at, now);
      // The relative label is what the design draws; the absolute one is what somebody comparing
      // this against the phone's log needs, and it costs a tooltip rather than a column. It is
      // written for a person: `new Date(at).toString()` put a runtime's debug representation,
      // timezone spelled out twice, under the pointer on nine rows.
      when.title = activityExactWhen(event.at);

      line.append(kind, detail, when);
      list.appendChild(line);
    }
    return table;
  }

  private pager(paged: ActivityPage): HTMLElement {
    const foot = document.createElement('div');
    foot.className = 'activity-foot';

    const count = document.createElement('span');
    count.className = 'activity-count';
    const filtered = this.filter === 'all' ? '' : ` ${CATEGORY_LABELS[this.filter]}`;
    // "Showing 9 of 48" with a filter on is a claim about the wrong denominator — this says which.
    count.textContent =
      `Showing ${paged.rows.length} of ${paged.matched}${filtered} event${paged.matched === 1 ? '' : 's'}` +
      (paged.matched === paged.total ? '' : ` · ${paged.total} in all`);
    foot.appendChild(count);

    if (paged.pageCount > 1) {
      // A fixed number of controls whatever the history's length — `activityPager` decides which.
      const pager = activityPager(paged.pageCount, paged.page);
      const pages = document.createElement('div');
      pages.className = 'activity-pages';
      pages.setAttribute('role', 'navigation');
      pages.setAttribute('aria-label', 'Activity pages');
      const go = (index: number) => () => {
        this.page = index;
        this.draw();
      };
      const step = (label: string, glyph: string, target: number | null): HTMLButtonElement => {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'activity-step';
        button.textContent = glyph;
        button.setAttribute('aria-label', label);
        button.disabled = target === null;
        if (target !== null) button.addEventListener('click', go(target));
        return button;
      };
      pages.appendChild(step('Previous page', '‹', pager.prev));
      for (const item of pager.items) {
        if (item.kind === 'gap') {
          const gap = document.createElement('span');
          gap.className = 'activity-gap';
          gap.textContent = '…';
          gap.setAttribute('aria-hidden', 'true');
          pages.appendChild(gap);
          continue;
        }
        const button = document.createElement('button');
        button.type = 'button';
        button.className = `activity-page${item.current ? ' is-active' : ''}`;
        button.textContent = String(item.index + 1);
        button.setAttribute('aria-current', item.current ? 'page' : 'false');
        button.addEventListener('click', go(item.index));
        pages.appendChild(button);
      }
      pages.appendChild(step('Next page', '›', pager.next));
      foot.appendChild(pages);
    }
    return foot;
  }

  /**
   * The summary rail — **a compact list of counts and the busiest hour as a sentence** (D9).
   *
   * It held a donut and a seven-day sparkline. The brief rules out analytics-dashboard styling, and
   * both were charts of the same counts printed beside them: the donut's arcs needed six category
   * hues, which are gone (D2), and a sparkline with no scale is a shape rather than a measurement —
   * its own comment said so and printed the peak underneath to compensate. The counts, the
   * denominator and the peak all survive; only the chart chrome goes.
   */
  private rail(events: ActivityEvent[]): HTMLElement {
    const rail = document.createElement('aside');
    rail.className = 'activity-rail';

    const now = Date.now();
    const midnight = new Date(now);
    midnight.setHours(0, 0, 0, 0);
    const summary = activitySummary(events, midnight.getTime());

    const today = document.createElement('section');
    today.className = 'card activity-summary';
    const title = document.createElement('h3');
    title.textContent = 'Today';
    today.appendChild(title);

    const total = document.createElement('p');
    total.className = 'activity-total';
    const totalValue = document.createElement('span');
    totalValue.className = 'activity-total-value mono';
    totalValue.textContent = String(summary.total);
    total.append(totalValue, document.createTextNode(summary.total === 1 ? ' event' : ' events'));
    today.appendChild(total);

    if (summary.total === 0) {
      const none = document.createElement('p');
      none.className = 'activity-empty-note';
      none.textContent = 'Nothing yet today. The table below covers everything on record.';
      today.appendChild(none);
    } else {
      const counts = document.createElement('div');
      counts.className = 'activity-counts';
      for (const slice of summary.slices) {
        const row = document.createElement('div');
        // `activity-cat-count`, not `activity-count` — the pager's "Showing 9 of 2000" line already
        // owns that name, and the first version of this list silently matched it in a test.
        row.className = 'activity-cat-count';
        const name = document.createElement('span');
        name.textContent = slice.label;
        const value = document.createElement('span');
        value.className = 'mono';
        value.textContent = String(slice.count);
        row.append(name, value);
        counts.appendChild(row);
      }
      today.appendChild(counts);

      const busiest = activityBusiestHour(events, midnight.getTime());
      if (busiest) {
        const line = document.createElement('p');
        line.className = 'activity-busiest';
        const from = String(busiest.hour).padStart(2, '0');
        const to = String((busiest.hour + 1) % 24).padStart(2, '0');
        line.textContent = `Busiest between ${from}:00 and ${to}:00 — ${busiest.count} ${busiest.count === 1 ? 'event' : 'events'}.`;
        today.appendChild(line);
      }
    }
    rail.appendChild(today);

    const exportButton = document.createElement('button');
    exportButton.type = 'button';
    exportButton.className = 'button activity-export';
    exportButton.textContent = 'Export log as CSV';
    exportButton.addEventListener('click', () => {
      void this.bridge.activityExportCsv().then((result) => {
        // A cancelled save dialog is not a failure and must not report one.
        if (result.ok && result.data) exportButton.textContent = 'Exported';
        else if (result.reason && result.reason !== 'cancelled') exportButton.textContent = 'Export failed';
        setTimeout(() => {
          exportButton.textContent = 'Export log as CSV';
        }, 2400);
      });
    });
    rail.appendChild(exportButton);

    const foot = document.createElement('p');
    foot.className = 'activity-stats mono';
    // The skipped count with its denominator, per the code rules — on its own it reads as a broken
    // file, and beside the number read it reads as what it usually is: a half-written last line.
    foot.textContent =
      `${this.stats.read} read / ${this.stats.skipped} unreadable · ` +
      `${this.stats.recorded} recorded / ${this.stats.dropped} dropped this session`;
    rail.appendChild(foot);

    return rail;
  }

  /**
   * The pane-level state, as a **full** state block (D67's approved two-layout system).
   *
   * Full rather than compact: this replaces the whole table, so the region it occupies is
   * pane-sized and the centred layout is the one specified for it. Files' and Photos' blocks are
   * compact for the opposite reason — they sit in a narrow column or over a working pane.
   *
   * It was `activity-state`, four rules with its own headline typography and a `--warning`
   * modifier. **A2 changes colour in this migration**: the approved tone map puts an actual
   * operation failure in red, and *the activity log could not be read* is an operation that ran
   * and failed. What amber was carrying — that nothing is lost on the phone — is in its body, in
   * words, where it does not depend on anybody reading a hue.
   */
  private stateCard(view: ActivityPaneView): HTMLElement {
    const block = stateBlock({
      kind: view.kind,
      headline: view.headline,
      body: view.body,
      // A3 and A4 are the pane's own emptiness rather than a generic one, so they keep its glyph.
      icon: view.kind === 'empty' ? 'activity' : undefined,
      action: view.retry
        ? {
            label: 'Try again',
            run: () => {
              this.fetch = { kind: 'idle' };
              void this.refresh();
            },
          }
        : undefined,
    });
    block.dataset.state = view.id;
    return block;
  }
}

// The pure half is in shared/activity.ts and is tested there. The view class is hung on
// `globalThis` the way `ClipboardView` is, so `activityView.test.ts` drives the real class against
// the DOM double rather than a paraphrase of it — the seam rule, applied to the half that draws.
(globalThis as Record<string, unknown>).ActivityView = ActivityView;
(globalThis as Record<string, unknown>).ACTIVITY_PAGE_SIZE = ACTIVITY_PAGE_SIZE;
