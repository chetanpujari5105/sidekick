/**
 * Enough of the DOM to construct and drive a renderer view class in a test.
 *
 * ### Why this exists — three sightings, one cause
 *
 * `showsState` (Files pane), the missing Restore row, and a watcher send that never reached the
 * list: three breaks, all in the renderer, all with a green suite. The cause is the same each time
 * and it is structural rather than careless — **the view classes are reachable by no test.** The
 * renderer is loaded as plain `<script>` tags, so the seam rule hangs the *pure* halves on
 * `globalThis`, and everything that actually draws was left outside. `clipboard.test.ts` went
 * further and deleted `class ClipboardView` from the source before evaluating it.
 *
 * Two of the three defects were in that class.
 *
 * ### What this is, said plainly, because it is a model
 *
 * **This is a model of the DOM, and `CLAUDE.md` is right that a test which models the thing under
 * test can stop being able to fail.** The mitigation is knowing exactly which half is modelled:
 *
 * - The **view class** is the real one. It is imported and executed, not re-implemented, not
 *   regex-stripped, not paraphrased in the test.
 * - The **DOM** is this double. So a bug in *browser* semantics — cascade order, layout, focus,
 *   event bubbling — is invisible here and always will be.
 *
 * That division is the point rather than a compromise. All three sightings were view-class logic:
 * which element got which text, whether a refresh was triggered, which of two homes drew a line.
 * None needed a browser. The things that *do* need one keep going through `scripts/probe.mjs`
 * against the real page, and the two are not substitutes: this one runs in milliseconds on every
 * commit, that one reads what a person would actually see.
 *
 * When a view starts depending on real layout, this double will not tell you — and the honest
 * response is a probe read, not a bigger double.
 */

type Listener = (event: unknown) => void;

export class FakeElement {
  readonly children: FakeElement[] = [];
  readonly listeners = new Map<string, Listener[]>();

  className = '';
  hidden = false;
  type = '';
  checked = false;
  /** How many times [focus] was called. Storage only — see that method. */
  focusCount = 0;
  /**
   * Storage a view writes (the Files pane's roving tab stop). **No initial value, on purpose:** an element
   * nobody wrote to must read `undefined`, so a test counting `tabIndex === -1` counts writes, not a default.
   *
   * That rule was held only by this comment: with a `-1` default and a view writing only the stop row, the
   * Files tab-stop test stayed green (PKT-010). So writes are counted too — `tabIndexWrites` — and a test
   * can assert a row was written rather than trusting what it reads.
   */
  private tabIndexValue: number | undefined = undefined;
  tabIndexWrites = 0;

  get tabIndex(): number | undefined {
    return this.tabIndexValue;
  }

  set tabIndex(value: number | undefined) {
    this.tabIndexWrites += 1;
    this.tabIndexValue = value;
  }
  /**
   * Layout and scroll numbers, as **storage with no layout behind them**.
   *
   * They are here because views read them — the notifications pane anchors its scroll to a row so
   * an arriving notification does not throw the reader back to the top. A test can set them to
   * construct a scrolled list and assert what the view does with the numbers; what it can never
   * assert is that the numbers are *right*, because nothing here lays anything out. That division
   * is the same one this file states for the DOM as a whole, and it is why the scroll-anchoring
   * behaviour itself belongs to a probe read against the real page.
   */
  scrollTop = 0;
  scrollHeight = 0;
  /**
   * Layout the double does not compute and a caller may set.
   *
   * These are **not** a model of layout — nothing here lays anything out, and a test that sets
   * them is stating a hypothesis about what the browser would do. They exist so a rule that reads
   * *"is this text clipped?"* can be driven in both directions, which is the transition such a
   * rule gets wrong. Whether a given string actually clips at a given width is a browser question
   * and stays one: `scripts/shell-parity-sweep.mjs` counts the real ones.
   */
  scrollWidth = 0;
  clientWidth = 0;
  clientHeight = 0;
  offsetTop = 0;
  offsetHeight = 0;
  selectionStart: number | null = null;
  disabled = false;
  /**
   * `title` is the attribute, not a second field beside it.
   *
   * It was a plain property, and the DOM keeps the two in sync — so a rule that sets `el.title`
   * and clears it with `removeAttribute('title')` behaved in this double in a way it never could
   * in a browser: the field held the old string and the attribute was always absent. A test
   * asserting `getAttribute('title') === null` then passed **for every implementation**, including
   * one that set a tooltip on every row. That is the third test variety in `CLAUDE.md` — the test
   * called the right function, at a layer where the defect could not show.
   *
   * Reflected through the attribute map, which is what the DOM does, so both assertions are the
   * same assertion.
   */
  get title(): string {
    return this.attributes.get('title') ?? '';
  }

  set title(value: string) {
    this.attributes.set('title', value);
  }

  /** Form-control fields. Storage only: the double has no validation and no range clamping. */
  id = '';
  htmlFor = '';
  min = '';
  max = '';
  value = '';
  /**
   * Attributes, `style` and `dataset` as plain maps.
   *
   * Added when the Activity pane needed them, and added here rather than worked around in that
   * pane's test — this file's own instruction. They are storage and nothing more: the double has
   * no cascade and no layout, so a `style` written here proves the view *set* something, never
   * that anything was painted. That is the same division the header states for the DOM as a whole.
   */
  readonly attributes = new Map<string, string>();
  /**
   * `style` as a plain map, plus the two methods a custom property needs.
   *
   * `el.style.foo = 'x'` covers a named property; a **custom** property has to go through
   * `setProperty`, because `--tint` is not a valid identifier. The notifications pane sets one per
   * row, so without these the whole pane throws rather than drawing. Storage either way: there is
   * no cascade and no layout here, so a `style` written proves the view *set* something and never
   * that anything was painted.
   */
  readonly style: Record<string, string> & {
    setProperty(name: string, value: string): void;
    getPropertyValue(name: string): string;
    removeProperty(name: string): string;
  } = Object.assign(Object.create(null) as Record<string, string>, {
    setProperty(this: Record<string, string>, name: string, value: string) {
      this[name] = value;
    },
    getPropertyValue(this: Record<string, string>, name: string) {
      return this[name] ?? '';
    },
    /**
     * Added 2026-09-16, when the media remote cleared its `--art-rgb` on a track with no cover and
     * every test in that file died on `removeProperty is not a function`.
     *
     * It returns the old value, as the real one does, so a view that reads the return is testable.
     * The gap is worth a line: **a double that is missing a method fails loudly and a double that
     * is missing a *behaviour* does not** — this one was the loud kind, which is why it cost a
     * minute rather than a session. `setProperty` recording into a plain map is the quiet kind, and
     * it is already labelled above as proving a write and never a paint.
     */
    removeProperty(this: Record<string, string>, name: string) {
      const had = this[name] ?? '';
      delete this[name];
      return had;
    },
  });
  readonly dataset: Record<string, string> = {};
  /** Set by `createElementNS`, so a test can tell an `<svg>` subtree from an HTML one. */
  namespace: string | null = null;

  /**
   * This element's own text, when it has no element children.
   *
   * Declared explicitly, and the reason is worth a line: it was **accidentally deleted** while this
   * file was being extended for the Activity pane, and `tsc` never noticed — `tsconfig.json`
   * excludes `*.testkit.ts` from the project, so the harness every view test runs through is the
   * one file in `src/` that is not typechecked. The symptom was `textContent` returning `undefined`
   * from a fresh element where a real one returns `''`, which is the sort of thing a test asserts
   * around rather than reports.
   */
  private ownText = '';

  constructor(readonly tagName: string) {}

  setAttribute(name: string, value: string): void {
    this.attributes.set(name, value);
    /*
     * `data-*` reaches `dataset`, because in the DOM they are one store seen two ways.
     *
     * The second time this double has held one thing in two places — `title` was the first — and
     * the failure is identical: a view that writes `setAttribute('data-state', …)` and a test that
     * reads `dataset.state` disagree here and agree in every browser. Both directions are covered:
     * `dataset` is a live proxy below.
     */
    if (name.startsWith('data-')) {
      const key = name
        .slice(5)
        .replace(/-([a-z])/g, (_, c: string) => c.toUpperCase());
      Reflect.set(this.dataset, key, value);
    }
    // `class` and `className` are the same thing in a browser, and an SVG element can only be
    // classed the first way — `className` on an SVGElement is a read-only SVGAnimatedString. A
    // double that kept them apart would make `queryAll('.foo')` silently miss every SVG node, which
    // is the hidden-grid failure rebuilt inside the harness.
    if (name === 'class') this.className = value;
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    this.attributes.delete(name);
    if (name === 'class') this.className = '';
  }

  /** Concatenates children like the real one, so a container's text is its subtree's text. */
  get textContent(): string {
    if (this.children.length === 0) return this.ownText;
    return this.children.map((child) => child.textContent).join('');
  }

  set textContent(value: string) {
    this.children.length = 0;
    this.ownText = value;
  }

  /**
   * Turn this element's own text into a leading text node, so appending after setting keeps both.
   *
   * The double used to drop it: `el.textContent = 'why'` followed by `el.appendChild(hint)` read
   * back as just the hint, because the getter preferred children over `ownText`. A real DOM keeps
   * the text node and returns `'why hint'`. That is exactly the shape `RemoteView.showNotice`
   * writes — a reason, then a fix hint appended beside it — so the double was silently deleting the
   * more important half of a refusal message and a test asserting on it would have failed for a
   * reason that had nothing to do with the pane.
   */
  private absorbOwnText(): void {
    if (this.ownText === '' || this.children.length > 0) return;
    const node = new FakeElement('#text');
    node.ownText = this.ownText;
    this.children.push(node);
    this.ownText = '';
  }

  get classList() {
    const write = (mutate: (names: Set<string>) => void) => {
      const names = new Set(this.className.split(' ').filter(Boolean));
      mutate(names);
      this.className = [...names].join(' ');
    };
    return {
      toggle: (name: string, on: boolean) => write((names) => (on ? names.add(name) : names.delete(name))),
      add: (...added: string[]) => write((names) => added.forEach((n) => names.add(n))),
      remove: (...removed: string[]) => write((names) => removed.forEach((n) => names.delete(n))),
      contains: (name: string) => this.className.split(' ').includes(name),
    };
  }

  /** Set by every insertion, so [closest] has a chain to walk. */
  parent: FakeElement | null = null;

  /**
   * As `Element.append()` does, an element already in a tree is **moved**, not copied — so a view that
   * re-appends its cards to put them in order leaves one of each (added for the share queue list).
   */
  append(...kids: FakeElement[]): void {
    this.absorbOwnText();
    for (const kid of kids) {
      kid.remove();
      kid.parent = this;
    }
    this.children.push(...kids);
  }

  /** The single-child form. Real elements have both and views use whichever reads better. */
  appendChild(kid: FakeElement): FakeElement {
    this.absorbOwnText();
    kid.remove();
    kid.parent = this;
    this.children.push(kid);
    return kid;
  }

  /** Inserts before the first child, as `Element.prepend()` does for one node. Added for the share tray. */
  prepend(kid: FakeElement): void {
    this.absorbOwnText();
    kid.remove();
    kid.parent = this;
    this.children.unshift(kid);
  }

  /** Detaches this element from its parent, as `Element.remove()` does. Added for the share tray. */
  remove(): void {
    const p = this.parent;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children.splice(i, 1);
    this.parent = null;
  }

  replaceChildren(...kids: FakeElement[]): void {
    for (const gone of this.children) gone.parent = null;
    this.children.length = 0;
    this.ownText = '';
    for (const kid of kids) kid.parent = this;
    this.children.push(...kids);
  }

  addEventListener(type: string, fn: Listener): void {
    const existing = this.listeners.get(type) ?? [];
    existing.push(fn);
    this.listeners.set(type, existing);
  }

  /** Fires a listener the way a person would. Used by tests as `click()` / `change()`. */
  /**
   * Fires the listeners for `type`, with `init` merged into the event object.
   *
   * `init` exists for keyboard handlers, which are decisions about *which* key — the first
   * listener in this app that reads one is the New-conversation panel's Escape. Without it a test
   * could only assert that a keydown handler was attached, which is the registration-line mistake
   * one layer down: a handler that is wired and a handler that acts on the right key are different
   * claims.
   *
   * `stopPropagation` and `preventDefault` are recorders, not behaviour — nothing here bubbles, so
   * a handler that calls them works, and a test may assert that it did.
   */
  dispatch(type: string, init: Record<string, unknown> = {}): void {
    const event = {
      type,
      target: this,
      stopPropagationCount: 0,
      defaultPreventedCount: 0,
      stopPropagation(): void {
        event.stopPropagationCount += 1;
      },
      preventDefault(): void {
        event.defaultPreventedCount += 1;
      },
      ...init,
    };
    for (const fn of this.listeners.get(type) ?? []) fn(event);
  }

  click(): void {
    this.dispatch('click');
  }

  /**
   * Records that focus was asked for; it does not model focus.
   *
   * Added when the Calls dialler started calling it — the double's own instruction is to extend it
   * rather than work around it. What a test may assert is that a view *asked* for focus. Whether
   * anything is focused, whether a `focus` event fired, and what `:focus-visible` then paints are
   * browser semantics this file does not have and never claims to.
   */
  focus(): void {
    this.focusCount += 1;
  }

  /** How many times [scrollIntoView] was called. Storage only — the double has no layout. */
  scrollCount = 0;

  /**
   * Records that a scroll was asked for; it moves nothing. Added for the ⌘K palette's arrow keys,
   * which keep the active option in view. Whether anything actually scrolled is layout, which this
   * file does not have.
   */
  scrollIntoView(_options?: unknown): void {
    this.scrollCount += 1;
  }

  /**
   * A client rect, as **storage with no layout behind it** — all zeros unless a test sets [rect].
   * Added for the receive window's F4 rule (is a card inside the list's visible band?). A test that
   * sets it is stating a hypothesis about layout, exactly like `scrollTop`; the real band is a probe
   * read against the page.
   */
  rect = { top: 0, bottom: 0, left: 0, right: 0, width: 0, height: 0 };

  getBoundingClientRect(): { top: number; bottom: number; left: number; right: number; width: number; height: number } {
    return { ...this.rect };
  }

  /** Storage, like the layout numbers. The double has no selection model. */
  setSelectionRange(start: number, _end: number): void {
    this.selectionStart = start;
  }

  /**
   * `closest`, over the same tiny grammar as [queryAll], walking up through [parent].
   *
   * Added for the notifications pane, which asks whether the focused input is inside its reply box.
   * It needs a parent chain, which is why [parent] exists — the double had none until now, and a
   * `closest` that always answered `null` would have made the pane's focus rule untestable *and*
   * silently green.
   */
  closest(selector: string): FakeElement | null {
    let node: FakeElement | null = this;
    while (node) {
      if (node.matches(selector)) return node;
      node = node.parent;
    }
    return null;
  }

  /**
   * `matches` for the handful of selectors views actually use.
   *
   * `:active` is answered **false**, always, and that is a real limitation rather than a stub: the
   * double has no pointer, so a view that branches on `:active` is untested on that branch here.
   * `RemoteView.tick` does exactly that — it skips redrawing a slider the user is dragging — so the
   * dragging half of that behaviour belongs to a probe read and not to this file. Saying so is the
   * point; a `matches` that silently returned false for everything would look like coverage.
   */
  matches(selector: string): boolean {
    if (selector === ':active') return false;
    if (selector.startsWith('.')) return this.className.split(' ').includes(selector.slice(1));
    return this.tagName === selector;
  }

  /** First match, or null. Same tiny grammar as [queryAll], and the same refusal on anything else. */
  querySelector(selector: string): FakeElement | null {
    return this.queryAll(selector)[0] ?? null;
  }

  /**
   * The DOM's own name for [queryAll], because production code calls the DOM's name.
   *
   * It returns an array rather than a `NodeList`, which is a real difference and a deliberate one:
   * a caller that iterates or `Array.from`s it behaves identically, and a caller that reaches for
   * `NodeList`-only behaviour will fail here loudly rather than be quietly modelled. The double
   * models what the view classes use, not the DOM.
   */
  querySelectorAll(selector: string): FakeElement[] {
    return this.queryAll(selector);
  }

  /** Every descendant, self excluded — the walk `queryAll` is built on. */
  descendants(): FakeElement[] {
    return this.children.flatMap((child) => [child, ...child.descendants()]);
  }

  /**
   * A deliberately tiny selector engine: `tag`, `#id`, `.class`, `tag.class`, `[attr]`, and a **descendant
   * chain** of those separated by spaces (`.notif-reply input`). Nothing else — no `>`, no
   * attribute *values*, no commas.
   *
   * `[attr]` is presence only, added for the Calls pane's `[data-app-call]` strip. Presence rather
   * than `[attr="value"]` on purpose: a test that matches the value is asserting the value twice,
   * once in the selector and once in the assertion, and the selector half fails by matching
   * nothing — which is the silent-absence shape this whole engine refuses.
   *
   * It refuses anything it does not understand rather than returning `[]`, because a selector this
   * cannot parse silently matching nothing is the *hidden grid* failure from `CLAUDE.md` rebuilt
   * inside the test harness — a query that cannot see its target reporting an absence.
   *
   * The descendant form was added for the notifications pane, which reaches its reply input as
   * `.notif-reply input`. It is a **descendant** match and not a child match, which is what the
   * space means in CSS; anyone adding `>` should add it explicitly rather than letting this stand
   * in for it.
   */
  queryAll(selector: string): FakeElement[] {
    const steps = selector.trim().split(/\s+/);
    if (steps.length === 0) {
      throw new Error(`domDouble: unsupported selector ${JSON.stringify(selector)} — extend the double rather than working around it`);
    }
    let scope: FakeElement[] = [this];
    for (const step of steps) {
      // `#id` added 2026-09-30 for the Files pane's named controls (`#files-pull-pause`): a view that
      // gives a control a stable id should be testable by that id, the name a driver would use.
      const match = /^([a-z]+)?(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)\])?$/.exec(step);
      if (!match || (!match[1] && !match[2] && !match[3] && !match[4])) {
        throw new Error(`domDouble: unsupported selector ${JSON.stringify(selector)} — extend the double rather than working around it`);
      }
      const [, tag, id, className, attribute] = match;
      const next: FakeElement[] = [];
      for (const root of scope) {
        for (const el of root.descendants()) {
          if (
            (!tag || el.tagName === tag) &&
            (!id || el.id === id) &&
            (!className || el.className.split(' ').includes(className)) &&
            (!attribute || el.getAttribute(attribute) !== null)
          ) {
            if (!next.includes(el)) next.push(el);
          }
        }
      }
      scope = next;
    }
    return scope;
  }
}

/**
 * The document double. Views build their own subtrees, so only the two factories are needed.
 *
 * `createElementNS` is here because a pane that draws a chart draws SVG, and a double that silently
 * had no `createElementNS` would fail with a `TypeError` in the test rather than covering the pane
 * — which is the same outcome as not testing it, arrived at more confusingly.
 */
export function installFakeDocument(options: { byId?: boolean } = {}): {
  restore: () => void;
  /** Every element `getElementById` has handed out, by id. Empty unless `byId` was asked for. */
  ids: Map<string, FakeElement>;
  /** Register an element for `document.querySelector`, which otherwise finds nothing. */
  register: (element: FakeElement) => void;
} {
  const before = (globalThis as Record<string, unknown>).document;
  /**
   * The id registry, for a view that reaches elements by `document.getElementById` rather than
   * taking them as constructor arguments.
   *
   * `ShellView` is the only one, and it is the reason this exists: it is the file that owns the
   * status island and the connected-device strip — the two surfaces that must agree — so a test
   * that cannot construct it can only ever check the *decision* and never the **write**. That
   * distinction is defect 67 exactly, and the island was that shape: a pure rule with tests, and a
   * write in `setStatus` that no test could see.
   *
   * Ids **auto-vivify**, and that is a deliberate modelling choice with a cost. A real
   * `getElementById` returns null for an id that is not in the page, so this double cannot catch a
   * typo'd id or an element the HTML does not have — `check-renderer-scripts.mjs` and a probe read
   * against the real page are what cover that. What it can do is let the view run, and then be
   * asked what it wrote to which id, which is the half the missing tests were missing.
   */
  const ids = new Map<string, FakeElement>();
  const registered: FakeElement[] = [];
  (globalThis as Record<string, unknown>).document = {
    getElementById: options.byId
      ? (id: string) => {
          let element = ids.get(id);
          if (!element) {
            element = new FakeElement('div');
            element.id = id;
            ids.set(id, element);
            registered.push(element);
          }
          return element;
        }
      : undefined,
    querySelector: (selector: string) => {
      for (const root of registered) {
        const hit = [root, ...root.descendants()].find((el) => matchesSimple(el, selector));
        if (hit) return hit;
      }
      return null;
    },
    querySelectorAll: (selector: string) => {
      const out: FakeElement[] = [];
      for (const root of registered) {
        for (const el of [root, ...root.descendants()]) {
          if (matchesSimple(el, selector) && !out.includes(el)) out.push(el);
        }
      }
      return out;
    },
    createElement: (tag: string) => new FakeElement(tag),
    createElementNS: (ns: string, tag: string) => {
      const element = new FakeElement(tag);
      element.namespace = ns;
      return element;
    },
    // A text node is an element with no tag as far as this double is concerned — `textContent`
    // concatenation up the tree is the only property any view reads it for.
    createTextNode: (text: string) => {
      const node = new FakeElement('#text');
      node.textContent = text;
      return node;
    },
    /**
     * **Always null unless a test sets it.** The double has no focus model — nothing here can take
     * focus, and [FakeElement.focus] only records that it was asked for.
     *
     * It exists because a view reading `document.activeElement` would otherwise get `undefined` and
     * die on the `instanceof` below. A test that wants the focused-input branch assigns this
     * directly, which is the honest shape: the branch is exercised, and the *focus* is a fiction the
     * test is declaring rather than a state the harness produced.
     */
    activeElement: null as FakeElement | null,
  };
  /*
   * `HTMLInputElement` exists so `active instanceof HTMLInputElement` is answerable at all.
   * `FakeElement` extends it, so **every** double element passes that check — the double cannot
   * tell an input from a div, and a view relying on the distinction alone is untested here. The
   * notifications pane does not: it narrows with `closest('.notif-reply')` immediately after, which
   * this double does model.
   */
  if (!(globalThis as Record<string, unknown>).HTMLInputElement) {
    (globalThis as Record<string, unknown>).HTMLInputElement = FakeElement;
  }
  return {
    restore: () => {
      (globalThis as Record<string, unknown>).document = before;
    },
    ids,
    register: (element: FakeElement) => {
      registered.push(element);
    },
  };
}

/**
 * One tag / `.class` / `#id` / `[attr]` term, matched against one element.
 *
 * Deliberately smaller than the selector engine in [FakeQuery]: `document.querySelector` here is
 * used for the app frame's one or two landmark elements, and a full parser reachable two ways is
 * two implementations of one rule. Anything more complicated throws rather than silently missing,
 * which is this file's standing rule about extending the double instead of working around it.
 */
function matchesSimple(el: FakeElement, selector: string): boolean {
  const term = selector.trim();
  if (term.startsWith('.')) return el.className.split(' ').includes(term.slice(1));
  if (term.startsWith('#')) return el.id === term.slice(1);
  if (term.startsWith('[') && term.endsWith(']')) {
    return el.getAttribute(term.slice(1, -1)) !== null;
  }
  if (/^[a-z][a-z0-9-]*$/i.test(term)) return el.tagName === term;
  throw new Error(
    `domDouble: document.querySelector(${JSON.stringify(selector)}) is beyond this double — extend it rather than working around it`,
  );
}

/**
 * A `window` with timers that **do not fire**, and one that says so.
 *
 * Views schedule work on `setInterval` and `setTimeout` — a progress bar that ticks, a notice that
 * clears itself after six seconds. Letting those run under `node --test` makes a test's result
 * depend on how long the process happened to take, which is a flake generator; letting them be
 * `undefined` makes the constructor throw.
 *
 * So they are recorded and never run, and the recording is exposed: a test can assert *that* a
 * timer was scheduled, and can run one deliberately with [fireTimer]. What it cannot do is wait for
 * one, which is the honest division — anything that genuinely needs wall-clock behaviour is a probe
 * read against the real window.
 */
export function installFakeWindow(): {
  restore: () => void;
  timers: { id: number; kind: 'timeout' | 'interval'; delay: number; fn: () => void }[];
  fireTimer: (id: number) => void;
  /** Window-level listeners, recorded and never fired on their own. Same division as the timers. */
  listeners: Map<string, Listener[]>;
} {
  const before = (globalThis as Record<string, unknown>).window;
  const listeners = new Map<string, Listener[]>();
  const timers: { id: number; kind: 'timeout' | 'interval'; delay: number; fn: () => void }[] = [];
  let next = 1;
  const schedule = (kind: 'timeout' | 'interval') => (fn: () => void, delay = 0) => {
    const id = next++;
    timers.push({ id, kind, delay, fn });
    return id;
  };
  const cancel = (id: number) => {
    const at = timers.findIndex((t) => t.id === id);
    if (at >= 0) timers.splice(at, 1);
  };
  (globalThis as Record<string, unknown>).window = {
    setTimeout: schedule('timeout'),
    setInterval: schedule('interval'),
    clearTimeout: cancel,
    clearInterval: cancel,
    requestAnimationFrame: (fn: () => void) => {
      fn();
      return 0;
    },
    /*
     * Recorded, never fired. A view binds `resize` and `keydown` on the window; letting the double
     * dispatch them on its own would make a test's result depend on what the harness happened to
     * do, which is the same reason the timers here do not run.
     */
    addEventListener: (type: string, fn: Listener) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, fn: Listener) => {
      const list = listeners.get(type);
      if (!list) return;
      const at = list.indexOf(fn);
      if (at >= 0) list.splice(at, 1);
    },
  };
  return {
    restore: () => {
      (globalThis as Record<string, unknown>).window = before;
    },
    timers,
    fireTimer: (id: number) => timers.find((t) => t.id === id)?.fn(),
    listeners,
  };
}

/** One element, ready to be handed to a view constructor. */
export function el(tagName = 'div', className = ''): FakeElement {
  const element = new FakeElement(tagName);
  element.className = className;
  return element;
}
