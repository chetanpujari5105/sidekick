/**
 * The shell's route table and its ⌘K palette, as data. Nothing here touches the DOM.
 *
 * The shell itself — sidebar, pill, island, palette — is `shell.ts`, and it draws whatever
 * this file says. The split is the testable-seam rule: what the palette *ranks*, which screens
 * exist, and which of them are honest are all decisions with a right answer, and they are asserted
 * in `navModel.test.ts` against this file rather than against a screenshot of the sidebar.
 *
 * ### The `state` field is the load-bearing one
 *
 * Eleven screens are drawn in the sidebar. Five of them have nothing behind them yet — Files and
 * Photos and Clipboard are Phase 5, Camera is unscheduled, Activity has no store. A nav row that
 * opens a blank page is `CLAUDE.md` decision 6 failing exactly where it is easiest to fail: the
 * user cannot tell "nothing has arrived" from "this was never built", and the design cannot tell
 * them because the design assumes all eleven work.
 *
 * So every screen declares its state, [unbuiltReason] is the sentence the empty screen prints, and
 * the sentence is a *reason with a phase in it*, not "coming soon". A screen that is `built` has no
 * reason and the test asserts that both ways round: `built` screens must not carry one, and
 * everything else must.
 *
 * Plain script, not a module — same shape as chips.ts, notifyLabels.ts and icons.ts.
 */

/** Where a screen's content comes from today. */
type ScreenState =
  /** The pane exists, is wired to the phone, and has passed on hardware. */
  | 'built'
  /** Drawn, but the feature behind it is not written yet. Carries a reason naming the phase. */
  | 'unbuilt';

/**
 * `NavScreen`, not `Screen`: these files are plain scripts sharing one global TypeScript scope, and
 * `Screen` is already taken by the DOM lib. A collision there does not fail loudly — it silently
 * structurally-checks every entry below against `window.screen`.
 */
interface NavScreen {
  id: string;
  /** Sidebar row label, and the palette's label for the navigation half. */
  label: string;
  /** Page header, 31px. The handoff's own titles. */
  title: string;
  /** Page subtitle, 13.5px. The handoff's own copy, verbatim where it exists. */
  subtitle: string;
  /**
   * The Overview quick-action tile's second line, and the reason it is a **second** field rather
   * than the subtitle reused.
   *
   * Overview's tiles are half a 1fr column wide. Reusing `subtitle` there put a full sentence into
   * that space and **five of the eight tiles truncated** — *"Control your phone from your Mac…"*,
   * *"View, organise and import photos …"*, *"Send and receive SMS and chat m…"*, *"Copy on either
   * machine, paste on …"*, *"Make and receive phone calls fro…"*. An ellipsis is not a caption; it
   * is a sentence the layout could not afford, and the design's own tiles carry two or three words.
   *
   * It lives **here**, in the table the screen owns, for exactly the reason the subtitle was reused
   * in the first place: a caption written in `overview.ts` would be a claim about a screen, made
   * somewhere that screen cannot correct it. One owner, two lengths.
   */
  tileCaption: string;
  /** A key of ICON_GEOMETRY in icons.ts. `navModel.test.ts` asserts every one of them resolves. */
  icon: string;
  group: 'MENU' | 'SYSTEM';
  /** Displayed in the palette. Not bound — see the note on KEY_BINDINGS below. */
  shortcut: string;
  state: ScreenState;
  /**
   * Why this screen is empty, for an `unbuilt` one. Absent on a `built` one.
   *
   * Written as a fact about this repo, with the phase named. "Coming soon" is the sentence that
   * makes decision 6 useless — it is indistinguishable from a feature that is broken today.
   */
  unbuiltReason?: string;
  /**
   * The one bold line above the reason. 15px/600, per state A in
   * `docs/mac-ui-design-proposals.md` §3.
   *
   * It says *what is missing*, not "Not built yet" — the tag says that. A headline that repeats the
   * tag wastes the one line a reader is guaranteed to take in.
   */
  unbuiltHeadline?: string;
  /**
   * The mono footer: the wire namespace that does not exist, as a machine handle.
   *
   * This is the package-id rule applied in the direction it points — *a handle may appear, never as
   * the only thing a user reads.* The sentence above it is what a person reads; this is what
   * someone grepping `docs/protocol.md` needs. Where no namespace has been proposed at all, it says
   * so rather than inventing a plausible one, because a made-up namespace is worse than none: it
   * would send a reader looking for something that was never designed.
   */
  unbuiltHandle?: string;
  /**
   * The one real control an unbuilt screen may carry: a route to something that works. Handoff §6
   * Camera — *"The one control is a route to Mirror, which is real."* Optional, because a screen
   * with nothing honest to offer draws no button at all rather than a plausible one.
   */
  unbuiltRoute?: { label: string; screen: string };
}

/**
 * The eleven screens, in sidebar order. This array *is* the sidebar order and the palette's
 * navigation order; there is no second list to keep in step with it.
 */
const SCREENS: NavScreen[] = [
  {
    id: 'overview',
    label: 'Overview',
    // Filled in at runtime by `overviewTitle`. The literal here is a fallback for anything that
    // reads SCREENS without a clock; the handoff's own string was `Good morning, Chetan`, which
    // greeted every user of this app by the author's name, at every hour of the day (D1).
    title: 'Overview',
    subtitle: 'Your phone and Mac are in sync.',
    tileCaption: 'Everything at a glance',
    icon: 'overview',
    group: 'MENU',
    shortcut: '⌘1',
    state: 'built',
  },
  {
    id: 'mirror',
    label: 'Mirror',
    title: 'Screen mirror',
    subtitle: 'Control your phone from your Mac in real time.',
    tileCaption: 'Mirror & control',
    icon: 'mirror',
    group: 'MENU',
    shortcut: '⌘2',
    state: 'built',
  },
  {
    id: 'files',
    label: 'Files',
    title: 'Files',
    subtitle: 'Browse and move files between your phone and Mac.',
    tileCaption: 'Browse & transfer',
    icon: 'files',
    group: 'MENU',
    shortcut: '⌘3',
    state: 'built',
  },
  {
    id: 'photos',
    label: 'Photos',
    title: 'Photos',
    // The handoff's line was *"View, organise and import photos from your phone."* — and nothing organises:
    // `media.*` is buckets, list, thumb and original. "organise" was dropped by the 2026-10-14 parity audit
    // (G4, design-departures P7) rather than left as a promise; view and import (Save to Mac) are real.
    subtitle: 'View and import photos and videos from your phone.',
    tileCaption: 'View & import',
    icon: 'photos',
    group: 'MENU',
    shortcut: '⌘4',
    // Built on three verbs of four, 2026-08-31. The pane works and the `photos` capability is
    // still not advertised, because `media.original` needs the bulk channel — so this row is
    // `built` while its chip is grey, which is the one combination the four-state model names and
    // the app had never drawn. The pane says which half is missing; see renderer/photos.ts.
    //
    // The copy this replaced said *"It has no wire messages yet, so the Mac cannot ask the phone
    // for a thumbnail"*, which stopped being true the moment media.thumb shipped. User-visible
    // text describing the build is a claim like any other and goes stale the same way.
    state: 'built',
  },
  {
    id: 'messages',
    label: 'Messages',
    title: 'Messages',
    // Frame 32:4382, verbatim. The old line promised "chat messages" — RCS, which nothing here reads.
    subtitle: 'SMS and MMS threads from the phone. Replies go out over the phone’s own network.',
    tileCaption: 'Send & receive',
    icon: 'messages',
    group: 'MENU',
    shortcut: '⌘5',
    state: 'built',
  },
  {
    id: 'notifications',
    label: 'Notifications',
    title: 'Notifications',
    subtitle: 'Mirror and reply to phone notifications.',
    tileCaption: 'Mirror & reply',
    icon: 'notifications',
    group: 'MENU',
    shortcut: '⌘6',
    state: 'built',
  },
  {
    id: 'clipboard',
    label: 'Clipboard',
    title: 'Clipboard',
    // The old copy here said background reads are blocked "unless the app holds an enabled
    // AccessibilityService, which Phase 3 gives us — so this is scheduled work, not a platform
    // wall." That was inherited from documentation and it is **wrong on this device**: measured
    // 2026-09-01, reads are refused with the service bound and with it disabled alike. It is a
    // platform wall, it is one-directional, and the pane says so in standing copy.
    // Says what you get, then the limit — in that order. The previous line
    // ("Send from this Mac any time; the phone sends when you open it") was accurate and described
    // the *mechanism*: two clauses about which machine may transmit when, and nothing about the
    // thing a person actually wants, which is that ⌘V works.
    subtitle: 'Copy on either machine, paste on the other — the phone sends while it is open.',
    tileCaption: 'Copy on either side',
    icon: 'clipboard',
    group: 'MENU',
    shortcut: '⌘7',
    state: 'built',
  },
  {
    id: 'calls',
    label: 'Calls',
    title: 'Calls',
    subtitle: 'Make and receive phone calls from your Mac.',
    tileCaption: 'Make & receive',
    icon: 'calls',
    group: 'MENU',
    shortcut: '⌘8',
    state: 'built',
  },
  {
    id: 'camera',
    label: 'Camera',
    title: 'Camera',
    // Camera v1 (docs/protocol.md → Camera): a live preview **in this pane**, approved on the phone
    // for each stream. Not a webcam other apps can use — that still needs a signed Camera Extension,
    // and the pane's footer says so. The subtitle used to promise the webcam; it says what is built.
    subtitle: "See your phone's camera live — you allow it on the phone each time.",
    tileCaption: 'Live preview',
    icon: 'camera',
    group: 'MENU',
    shortcut: '⌘9',
    state: 'built',
  },
  {
    id: 'apps',
    label: 'Apps',
    title: 'Apps',
    // Says what it does and does not overstate it. "Launch phone apps from your Mac" would be the
    // obvious subtitle and would be the same lie the wire name refuses: the Mac cannot launch
    // anything, it can ask, and a person taps. The subtitle is the first place a user learns which
    // of the two this is, four screens before they meet the notification.
    subtitle: 'Send an app to your phone — one tap on the phone opens it.',
    tileCaption: 'Open on the phone',
    icon: 'apps',
    group: 'MENU',
    // The twelfth row, and appended rather than inserted. Every existing shortcut and every
    // existing row position is untouched, which makes this the smallest departure that can carry a
    // new screen: additive, not a re-order of nine rows of muscle memory. Recorded in
    // docs/design-departures.md, because a row the designer did not draw is a decision, not a bug.
    shortcut: '⌘0',
    state: 'built',
  },
  {
    id: 'activity',
    label: 'Activity',
    title: 'Activity',
    subtitle: 'Every sync, transfer and session, logged.',
    tileCaption: 'What happened',
    icon: 'activity',
    group: 'SYSTEM',
    shortcut: '',
    // Built 2026-09-02. The reason this row carried — *"Nothing stores a session history yet. The
    // rotating log file behind Settings → Advanced is the closest thing that exists, and it is a
    // log, not a timeline."* — was accurate and is now false, so it goes rather than being left to
    // describe a screen that no longer matches it. Photos' comment in this file records the same
    // lesson: user-visible text describing the build is a claim like any other and goes stale the
    // same way.
    //
    // `main/activity.ts` is the store and it is deliberately *not* a parser over that log file.
    state: 'built',
  },
  {
    id: 'settings',
    label: 'Settings',
    title: 'Settings',
    subtitle: 'Tune Sidekick to your workflow.',
    tileCaption: 'Tune this Mac',
    icon: 'settings',
    group: 'SYSTEM',
    shortcut: '⌘,',
    state: 'built',
  },
];

/**
 * The pairing screen, which is not in [SCREENS] and deliberately has no sidebar row.
 *
 * The handoff has no drawn state for an unpaired Mac at all — its first screen assumes a paired
 * phone (`docs/design-departures.md`, row X5, "pairing is the urgent one"). Rather than invent a
 * twelfth nav row the designer did not draw, pairing is a *route without a row*: the shell forces
 * it whenever `paired` is false and lets go the moment the phone is trusted. That keeps the
 * sidebar the design's eleven and still means a fresh Mac cannot land on a dashboard describing a
 * phone it has never met.
 */
const PAIRING_SCREEN: NavScreen = {
  id: 'pairing',
  label: 'Pair a phone',
  title: 'Pair your phone',
  subtitle: 'Scan this code once. After that the Mac reconnects on its own.',
  // Never drawn as a quick-action tile — pairing replaces the whole nav rather than appearing
  // beside it — but the field is required so a screen cannot exist without one.
  tileCaption: 'Scan the code once',
  icon: 'link',
  group: 'MENU',
  shortcut: '',
  state: 'built',
};

interface Command {
  id: string;
  label: string;
  group: string;
  shortcut: string;
}

/**
 * The four commands, in the handoff's order.
 *
 * The handoff is explicit that these rank **above** navigation in the palette, and the reason is
 * worth keeping: a palette that lists eleven screens before "Stop mirroring" makes the fastest way
 * to stop a live capture slower than the sidebar, which is the opposite of what a palette is for.
 */
const COMMANDS: Command[] = [
  { id: 'mirror.start', label: 'Mirror phone', group: 'Mirror', shortcut: '⌘⇧M' },
  { id: 'mirror.stop', label: 'Stop mirroring', group: 'Mirror', shortcut: '⌘⇧.' },
  { id: 'float.toggle', label: 'Toggle floating window', group: 'Mirror', shortcut: '⌘⇧T' },
  // No shortcut printed, and that is a decision (defect 122): the handoff draws ⌘⇧4, and macOS takes
  // ⌘⇧4 for its own screenshot before any app sees the key. A printed key that captures the Mac
  // instead of the phone is a promise this app cannot keep. The command stays in the palette.
  { id: 'mirror.capture', label: 'Take screenshot', group: 'Mirror', shortcut: '' },
];

/**
 * Keys macOS keeps for itself by default — the screenshot family. No command may print one: the
 * key never reaches the window, so the hint would be decoration (`navModel.test.ts` holds this).
 */
const OS_RESERVED_SHORTCUTS = ['⌘⇧3', '⌘⇧4', '⌘⇧5'];

/**
 * A feature that lives **inside** another screen, and the palette entry that reaches it.
 *
 * ### The measurement that produced this list
 *
 * Three shipped features have no sidebar row and no dock tile, and — this is the part that was
 * measured rather than assumed — **the app's own search finds none of them.** Read through
 * `scripts/homeless-features-probe.mjs` on 2026-09-02, with the control that the same palette
 * returns six rows for `mirror`:
 *
 * ```
 * palette results for "music"   → []
 * palette results for "playing" → []
 * palette results for "remote"  → []
 * palette results for "contact" → []
 * ```
 *
 * The same run corrected the impression that produced the search: the media remote card is drawn
 * on Overview at `top: 534` in an 865px viewport, and the contacts card on Messages at `top: 233`.
 * **Neither is buried.** They are perfectly visible to somebody who already knows where they are,
 * and unreachable to everybody else — which is a different problem with a different fix, and is
 * why nothing below moves a card.
 *
 * ### Why a third kind rather than a twelfth nav row
 *
 * The same reasoning `PAIRING_SCREEN` records: the sidebar is the design's eleven, and inventing
 * rows the designer did not draw is how a shell stops matching its own handoff. A deep link is a
 * palette row that routes to a real screen and then **reveals** the card — `docs/design-departures.md`
 * has the request for a drawn treatment; this is what ships until there is one.
 *
 * `reveal` is a DOM id in the target screen. `navModel.test.ts` asserts each one is an id the app
 * actually has, because a deep link that scrolls to nothing is a palette row that swallows a
 * keystroke — the failure `runSelected` already refuses to have for commands.
 */
interface DeepLink {
  id: string;
  label: string;
  /** The screen this lives inside. Must be a real screen id. */
  screen: string;
  /** The element to bring into view and flash once the route has landed. */
  reveal: string;
  /**
   * For a destination inside Settings: which of the six panes holds it.
   *
   * Settings is the one screen whose body is swapped rather than scrolled, so routing to it and
   * stopping lands on whichever pane was open last — a deep link that flashes a pane the card is
   * not in is the silent no-op this mechanism exists to prevent, wearing a successful route.
   */
  settingsPane?: string;
  /** Extra words the palette should match on, for the names a person would actually type. */
  keywords: string[];
}

const DEEP_LINKS: DeepLink[] = [
  {
    id: 'deep.remote',
    label: 'Now playing',
    screen: 'overview',
    reveal: 'remote-card',
    // "Media remote" is what this repo calls it and is not what anyone searching for it types.
    keywords: ['media', 'remote', 'music', 'playing', 'playback', 'pause', 'skip', 'track'],
  },
  {
    id: 'deep.contacts',
    label: 'Contacts',
    /*
     * Calls, not Messages, as of 2026-09-05.
     *
     * The contacts *directory* used to be the third column of Messages, where the design puts the
     * open conversation's own person; it is the recipient picker inside New conversation now, which
     * is only on screen while you are composing. A palette row cannot usefully reveal something
     * that is usually hidden.
     *
     * The Calls pane's Contacts tab is a permanent, built surface over the same `contacts.list`,
     * and placing a call or filling the dialler is what a person browsing a directory is usually
     * about to do. So the row points at a screen where the list is always reachable.
     */
    screen: 'calls',
    reveal: 'calls-card',
    keywords: ['contacts', 'people', 'address book', 'phone book', 'number'],
  },
  {
    /*
     * The clipboard's undo. Auto-apply overwrites this Mac's clipboard on arrival and keeps what it
     * displaced as a `displaced` row that **Restore** puts back — the condition on which §5 of the
     * clipboard proposal was reversed, and the reason the reversal was allowed at all.
     *
     * It has been shipped and unfindable since Slice 12: `restore`, `displaced` and `history` all
     * returned nothing from this palette, measured 2026-09-15 with a control of 6.
     * `docs/phase-7-state.md` §3 lists it as the seventh homeless feature, and the observation
     * there is the one worth keeping — **X5 is a snapshot, and every feature shipped since has been
     * added to a pane without anyone re-asking whether search can find it.**
     *
     * Reveals the list rather than the detail column: the detail is empty until a row is selected,
     * and flashing an empty column is a deep link that arrives nowhere.
     */
    id: 'deep.restore',
    label: 'Restore a replaced clip',
    screen: 'clipboard',
    reveal: 'clip-list',
    keywords: ['restore', 'undo', 'displaced', 'replaced', 'overwrote', 'history', 'put back'],
  },
  {
    /*
     * The trust controls — *Forget this phone*, and the sentence saying what forgetting costs.
     * Defects 73-76 built the repudiated state behind it. Unfindable the same way: `forget`,
     * `trust` and `unpair` all returned nothing.
     *
     * The only deep link that names a settings pane, and the reason the field exists. It reveals
     * `settings-body` — the pane host — because the rows inside it are built at draw time and have
     * no static ids; `navModel.test.ts` asserts every reveal against `index.html`, and an id that
     * only exists after a build is an assertion nobody can make. The pane's own heading names it.
     */
    id: 'deep.trust',
    label: 'Trusted device',
    screen: 'settings',
    settingsPane: 'connection',
    reveal: 'settings-body',
    keywords: ['forget', 'trust', 'trusted', 'unpair', 'pairing', 'certificate', 'repair'],
  },
];

interface PaletteResult {
  id: string;
  label: string;
  group: string;
  shortcut: string;
  /**
   * `'command'`, `'navigation'` or `'deep'`. The shell uses it to pick the tile and what activation
   * does; the tests use it to assert ranking.
   */
  kind: 'command' | 'navigation' | 'deep';
  /** For a navigation result whose screen is unbuilt, so the palette can dim it honestly. */
  unbuilt: boolean;
  /** Deep links only: where to go and what to reveal when this row is chosen. */
  screen?: string;
  reveal?: string;
  /** Deep links into Settings only: which of the six panes the reveal target is inside. */
  settingsPane?: string;
}

/**
 * The Overview screen's title, which is the one that changes with the clock.
 *
 * ### Why there is no name in it
 *
 * The handoff draws **"Good morning, Chetan"**, and it shipped with that string in it — so every
 * user of this build was greeted by the author's name, at every hour (`docs/phase-9-distribution-audit.md`
 * D1). The obvious repair is to substitute a name, and the app has no honest source for one:
 *
 * - There is **no account** — `CLAUDE.md`'s first line is *no cloud, no account, no relay server* —
 *   so nothing has ever asked the user what they are called.
 * - `os.userInfo().username` is a login name. On this machine it happens to read `chetan`, which is
 *   why it looks like a solution; on a machine where it reads `jsmith` or `admin` it produces
 *   *"Good morning, Jsmith"*, and a greeting that gets somebody's name wrong is worse than one that
 *   does not use it.
 * - `hostname()` is the **machine's** name, not the person's. *"Good morning, MacBook-Pro-3"* is
 *   the same mistake wearing a different string.
 *
 * So the greeting is the time of day and nothing else, and the departure is recorded rather than
 * papered over. This is the same reasoning as departures row X2, which cut the account email and
 * the PRO tier from the sidebar for the same reason: the design draws an account, and there is
 * none.
 *
 * The hour boundaries are the ordinary ones and are deliberately not localised — a build that has
 * no i18n anywhere else should not grow half of it here.
 */
function overviewTitle(now: Date = new Date()): string {
  const hour = now.getHours();
  if (hour < 12) return 'Good morning';
  if (hour < 18) return 'Good afternoon';
  return 'Good evening';
}

/**
 * Overview's subtitle, from the link's tone — the same `live / working / down / idle` the chip and
 * the island read. It was the static `SCREENS` sentence *"Your phone and Mac are in sync."*, which
 * the header kept saying beside a red `Disconnected` chip: a claim about the link from a surface
 * that never asked the link.
 */
function overviewSubtitle(tone: string): string {
  switch (tone) {
    case 'live':
      return 'Your phone and Mac are in sync.';
    case 'working':
      return 'Connecting to your phone. Nothing has been sent yet.';
    case 'down':
      return 'Your phone is not connected. What you see is from the last session.';
    default:
      return 'Pair a phone to get started.';
  }
}

/**
 * Pairing's subtitle, from whether a code can exist at all (`34:12152`).
 *
 * The same defect `overviewSubtitle` above was written for, on the screen where it is worse: the
 * static `SCREENS` sentence is *"Scan this code once. After that the Mac reconnects on its own."*,
 * and with no network it sat two lines above a card explaining that there is nothing to scan. A
 * header that never asks the thing it describes will contradict it eventually, and this is the
 * first screen a stranger sees.
 */
function pairingSubtitle(reachable: boolean): string {
  return reachable
    ? 'Scan this code once. After that the Mac reconnects on its own.'
    : 'Join a network and the code appears here.';
}

/**
 * Up to two initials for an avatar, from whatever the machine calls itself.
 *
 * Deliberately conservative about what counts as a word. `Chetans-MacBook-Pro` and
 * `Chetan's MacBook Pro` should both read `CM`, and `macbook-pro-3` should read `MP` rather than
 * `M3` — a digit is not an initial. An empty or unparseable name answers `''` and the avatar draws
 * blank, which is the honest outcome; the hardcoded `CP` this replaces was the author's initials on
 * every machine that ran the app (D2).
 */
function initialsFor(name: string | null | undefined): string {
  if (!name) return '';
  const words = name
    .replace(/['’]s\b/gi, '')
    .split(/[\s\-_.]+/)
    .map((word) => word.trim())
    .filter((word) => /^[\p{L}]/u.test(word));
  return words
    .slice(0, 2)
    .map((word) => word[0]!.toUpperCase())
    .join('');
}

/** Case- and accent-insensitive enough for a two-word query. Not a fuzzy matcher, on purpose. */
function matches(haystack: string, query: string): boolean {
  return haystack.toLowerCase().includes(query.toLowerCase());
}

/**
 * The palette's rows for a query, commands before navigation.
 *
 * Ordering is the assertion `navModel.test.ts` leads with, because it is the handoff's one explicit
 * instruction about this control and it is the kind of thing a later refactor silently reverses by
 * concatenating the arrays the other way round.
 *
 * An unbuilt screen still appears — it is a real screen with a real explanation on it, and hiding
 * it from the palette would make the palette disagree with the sidebar about which screens exist.
 * It is marked instead.
 */
function paletteResults(query: string): PaletteResult[] {
  const q = query.trim();
  const commands: PaletteResult[] = COMMANDS.filter(
    (c) => q.length === 0 || matches(c.label, q) || matches(c.group, q),
  ).map((c) => ({ ...c, kind: 'command' as const, unbuilt: false }));

  const navigation: PaletteResult[] = SCREENS.filter(
    (s) => q.length === 0 || matches(s.label, q) || matches(s.title, q) || matches(s.subtitle, q),
  ).map((s) => ({
    id: s.id,
    label: s.label,
    group: 'Go to',
    shortcut: s.shortcut,
    kind: 'navigation' as const,
    unbuilt: s.state === 'unbuilt',
  }));

  /*
   * Deep links rank **last**, and that is deliberate rather than an accident of concatenation.
   * Typing `c` should not put *Contacts* above *Calls* and *Clipboard*, which are whole screens; a
   * deep link is a destination inside one, and it earns its place when the query is specific.
   * `navModel.test.ts` asserts the order, because a later refactor reverses it by joining the
   * arrays the other way round — which is exactly what the commands-before-navigation comment
   * above this one was written for.
   */
  const deep: PaletteResult[] = DEEP_LINKS.filter(
    (d) =>
      q.length === 0 ||
      matches(d.label, q) ||
      d.keywords.some((keyword) => matches(keyword, q)),
  ).map((d) => ({
    id: d.id,
    label: d.label,
    group: `In ${screenById(d.screen)?.label ?? d.screen}`,
    shortcut: '',
    kind: 'deep' as const,
    unbuilt: false,
    screen: d.screen,
    reveal: d.reveal,
    settingsPane: d.settingsPane,
  }));

  return [...commands, ...navigation, ...deep];
}

/** The screen with this id, or undefined. Pairing is included: it is a route, just not a row. */
function screenById(id: string): NavScreen | undefined {
  return id === PAIRING_SCREEN.id ? PAIRING_SCREEN : SCREENS.find((s) => s.id === id);
}


/**
 * The Mirror tool rail, and the six global actions under the stage.
 *
 * These live here rather than in `renderer.ts` for one reason: **the icons that shipped as empty
 * rings were Capture and Refresh**, and an icon name that is not in an enumeration is an icon name
 * no test can check. `navModel.test.ts` asserts that every name in [iconNamesUsedByTheShell]
 * resolves in `icons.ts`, and that assertion is only worth its green if the two glyphs the defect
 * was actually about are inside it.
 *
 * `action` is the wire value for `input.global`; `renderer.ts` reads it and this file never sends
 * anything. The rail's two entries carry no action because they are not global actions — Capture is
 * Mac-side and Refresh is `mirror.keyframe`.
 */
const TOOL_RAIL: { id: string; label: string; icon: string }[] = [
  { id: 'capture', label: 'Capture', icon: 'capture' },
  { id: 'refresh', label: 'Refresh', icon: 'refresh' },
  // **Record**, added 2026-11-15 (roadmap item 14). Mac-side, from the decoded canvas, like Capture:
  // no phone command and no wire message. The rail button's label changes to *Stop recording* while
  // one runs; the black-frames and no-sound statements sit under the stage at rest.
  { id: 'record', label: 'Record', icon: 'record' },
  // **Transfer**, added 2026-09-04. Departure M5's blocker — *"`fs.*` has no payload spec yet"* —
  // was removed when Files shipped on 2026-09-01. It routes to the Files pane rather than opening
  // its own picker: a second push path is the second expression of a rule that stops matching, and
  // the Files pane is where both directions, the resume logic and the destination copy already
  // live. Recorded as a reshape rather than presented as the design's version.
  { id: 'transfer', label: 'Transfer', icon: 'files' },
];

const GLOBAL_ACTIONS: { id: string; label: string; icon: string; action: string }[] = [
  { id: 'back', label: 'Back', icon: 'back', action: 'back' },
  { id: 'home', label: 'Home', icon: 'home', action: 'home' },
  { id: 'recents', label: 'Recents', icon: 'recents', action: 'recents' },
  { id: 'notifications', label: 'Alerts', icon: 'alerts', action: 'notifications' },
  { id: 'quick-settings', label: 'Quick settings', icon: 'quick-settings', action: 'quick_settings' },
  { id: 'lock', label: 'Lock', icon: 'lock', action: 'lock_screen' },
];

/**
 * Every icon name the shell asks `icons.ts` for, in one array.
 *
 * The enumeration is the enforcement point for the empty-ring defect, in the same way
 * `userVisibleStringsOf` is the enforcement point for defect 28: a test over the whole list catches
 * an icon added tomorrow, where a test over the names somebody remembered catches only today's.
 *
 * The toolbar and utility marks are listed literally because they are drawn from `shell.ts` rather
 * than from a table — if that changes, they move into their own table and this function reads it.
 */
function iconNamesUsedByTheShell(): string[] {
  return [
    ...SCREENS.map((s) => s.icon),
    PAIRING_SCREEN.icon,
    ...TOOL_RAIL.map((t) => t.icon),
    ...GLOBAL_ACTIONS.map((g) => g.icon),
    'search',
    'device-settings',
    'detach',
    'phone',
    'close',
    'check',
    'chevron',
    // Settings' third column. It draws it directly rather than
    // through a table, which is exactly the shape that shipped two empty rings — so the name is in
    // here, where `navModel.test.ts` asserts it resolves.
    'shield',
    // The media remote's transport, badge fallback and output chip. Drawn from `remote.ts`, which
    // is a pane and not the shell — they are listed here for the same reason 'shield' is, one
    // paragraph up: this array is the only enforcement point that an icon name resolves, and an
    // icon reachable from no enumeration is the empty-ring defect with a different glyph missing.
    'play',
    'pause',
    'skip-back',
    'skip-forward',
    'music',
    'volume-low',
    'volume-high',
    'airpods',
    'headphones',
    // The Overview hero's six detail rows, its overflow button and its two actions. Drawn from
    // `shell.ts`, which is a table-less surface — exactly the shape that shipped two empty rings —
    // so the names live in here where `navModel.test.ts` asserts they resolve.
    'wifi',
    'battery',
    'storage',
    'info',
    'network',
    // Overview's Connection & security card and the hero phone's state marks, drawn from
    // `overview.ts` and `shell.ts` with no table in between.
    'lock',
    'link',
    'link-minus',
    'spinner',
    'refresh',
    'wrench',
    // The state block's default glyphs (`stateBlock.ts` STATE_ICONS) that were not already above,
    // and the Messages person column's two actions. Drawn with no table in between — the shape
    // this list exists for.
    'alert',
    'x-circle',
    'external',
    'send',
    // Files: **Send to phone…**, drawn from `files.ts` (2026-09-23 feature pass, Feature B).
    'upload',
    // Files' List / Grid toggle (Feature D).
    'list',
    'grid',
  ];
}

/**
 * The nav pill's Y offset and height, from a row that has already been measured.
 *
 * The handoff is emphatic about this and gives the reason: group headers and badges change the
 * row rhythm, so a pill positioned from an assumed pitch desynchronises. This function therefore
 * takes an `offsetTop` that the caller read from the live DOM — it cannot compute one, which is
 * the point. It exists as a function at all so the clamp is testable: a row scrolled out of the
 * nav's viewport must not drag the pill off the top of the sidebar.
 */
function pillOffsetFor(rowOffsetTop: number): number {
  return Math.max(0, rowOffsetTop);
}

// The same names on `globalThis`, for the reason `shared/activity.ts` carries this block: in the
// renderer these are already global, and under `node --test` this file is a CommonJS module whose
// declarations are module-scoped — so `OverviewView.drawQuickActions` would throw
// `SCREENS is not defined` the moment a view test mounted the pane.
{
  const g = globalThis as Record<string, unknown>;
  g.SCREENS = SCREENS;
  g.DEEP_LINKS = DEEP_LINKS;
  g.GLOBAL_ACTIONS = GLOBAL_ACTIONS;
}

if (typeof module !== 'undefined') {
  module.exports = {
    SCREENS,
    PAIRING_SCREEN,
    COMMANDS,
    OS_RESERVED_SHORTCUTS,
    DEEP_LINKS,
    TOOL_RAIL,
    GLOBAL_ACTIONS,
    iconNamesUsedByTheShell,
    initialsFor,
    overviewTitle,
    overviewSubtitle,
    pairingSubtitle,
    paletteResults,
    screenById,
    pillOffsetFor,
  };
}
