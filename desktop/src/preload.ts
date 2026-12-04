import type { LinkHistorySnapshot } from './shared/linkHistory';
import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type {
  AppEntry,
  ClipEntry,
  LocalClipEntry,
  ConnectionStatus,
  GeometryStamp as InputGeometry,
  InputResult,
  MediaBucket,
  MediaItem,
  PairingQrPayload,
  PhoneAck,
  PhoneContact,
  PhoneNotification,
  PhoneResult,
  CallLogEntry,
  IncomingCall,
  RemoteState,
  SmsMessage,
  SmsThread,
} from './shared/protocol';
import type { PullOutcome, PushOutcome } from './main/files';
import type { FloatState } from './main/float';
import type { ShareCardSnapshot } from './main/share';
import type { SharePagePayload } from './main/shareWindow';
import type { CameraFrameMessage, CameraPaneState, CameraResult } from './main/camera';
import type { WebcamResult, WebcamStatus } from './main/webcam';
import type { SpikeStatus } from './main/webcamSpike';
import type { OfferBannerStatus } from './main/clipOfferNotifier';

type OfferBannerView = OfferBannerStatus & { guidance: string | null };

/**
 * The only bridge between the renderer and the sockets. Everything here is an intent — the
 * renderer never holds a socket, a file handle, or a certificate.
 */
contextBridge.exposeInMainWorld('connect', {
  status: (): Promise<ConnectionStatus | null> => ipcRenderer.invoke('status'),
  /** Roadmap row 1: the session link history — counts and timings, held in memory by main. */
  linkHistory: (): Promise<LinkHistorySnapshot> => ipcRenderer.invoke('link-history'),
  pairingQr: (
    rotate?: boolean,
  ): Promise<
    | { payload: Pick<PairingQrPayload, 'host' | 'name'>; dataUrl: string; reachable: boolean }
    | { remembered: { phoneName: string | null } }
  > =>
    ipcRenderer.invoke('pairing-qr', rotate === true),
  /**
   * The nav list, handed to the main process so the macOS menu bar is a **view** of
   * `navModel.SCREENS` rather than a second copy of it. See `main/appMenu.ts`.
   */
  menuSetRoutes: (
    routes: { id: string; label: string; shortcut: string }[],
    commands: { id: string; label: string; shortcut: string }[] = [],
  ): Promise<void> => ipcRenderer.invoke('menu-routes', routes, commands),
  /**
   * A menu item was chosen. `__palette__` is the ⌘K item, `command:<id>` one of the palette's
   * commands (defect 122), and everything else is a screen id.
   */
  onMenuRoute: (callback: (id: string) => void) =>
    ipcRenderer.on('menu-route', (_event, payload: { id: string }) => callback(payload.id)),
  /**
   * Incoming shares (the receive card). Snapshots are display data; a decision is an `offerId` and a
   * word, and the main process looks up everything else itself — see main/shareDecision.ts.
   */
  shareOffers: (): Promise<ShareCardSnapshot[]> => ipcRenderer.invoke('share-offers'),
  onShareOffers: (callback: (offers: ShareCardSnapshot[]) => void) =>
    ipcRenderer.on('share-offers', (_event, offers: ShareCardSnapshot[]) => callback(offers)),
  shareWindowShow: (offerId: string): Promise<{ ok: boolean; reason?: string }> =>
    ipcRenderer.invoke('share-window-show', { offerId }),
  connect: () => ipcRenderer.invoke('connect'),
  disconnect: () => ipcRenderer.invoke('disconnect'),
  retryNow: () => ipcRenderer.invoke('retry-now'),
  openLocalNetworkSettings: () => ipcRenderer.invoke('open-local-network-settings'),
  copyDiagnostics: () => ipcRenderer.invoke('copy-diagnostics') as Promise<{ file: string }>,
  setManualAddress: (address: string) => ipcRenderer.invoke('set-manual-address', address),
  setTailscaleAddress: (address: string) => ipcRenderer.invoke('set-tailscale-address', address),
  forgetDevice: () => ipcRenderer.invoke('forget-device'),
  settings: () => ipcRenderer.invoke('settings'),
  logTail: (lines?: number): Promise<string[]> => ipcRenderer.invoke('log-tail', lines),

  mirrorStart: (options?: Record<string, unknown>) => ipcRenderer.invoke('mirror-start', options ?? {}),
  mirrorStop: () => ipcRenderer.invoke('mirror-stop'),
  /** `reason` is carried so the log can say which of the three callers asked, and why. */
  mirrorKeyframe: (reason?: string) => ipcRenderer.invoke('mirror-keyframe', reason),
  /** Main → this window: "summarise the stages around now." See renderer/markWindow.ts. */
  onMarkRequested: (callback: (label: string) => void) =>
    ipcRenderer.on('mark-requested', (_event, label: string) => callback(label)),
  /** This window → main: the summary, for the log file. */
  markMoment: (summary: unknown) => ipcRenderer.invoke('mark-moment', summary),
  mirrorStats: () => ipcRenderer.invoke('mirror-stats'),
  /** `mirror.config` at runtime: raise the resolution cap or change bitrate without a restart. */
  mirrorConfig: (options: Record<string, unknown>) => ipcRenderer.invoke('mirror-config', options),
  mirrorCapture: (dataUrl: string) => ipcRenderer.invoke('mirror-capture', dataUrl),
  /** Roadmap item 14: a recording of the mirror. Main owns the file; these hand it the chunks. */
  mirrorRecordBegin: (options: { ext: string }) => ipcRenderer.invoke('mirror-record-begin', options),
  mirrorRecordChunk: (id: string, data: Uint8Array) => ipcRenderer.invoke('mirror-record-chunk', id, data),
  mirrorRecordEnd: (id: string, ended: string) => ipcRenderer.invoke('mirror-record-end', id, ended),
  /** Main reached a cap on its own clock and asks the page to stop. */
  onMirrorRecordCap: (callback: (reason: 'length' | 'size') => void) =>
    ipcRenderer.on('mirror-record-cap', (_event, reason) => callback(reason)),

  /**
   * Input, as intents. The renderer works out *where on the picture* it clicked and nothing more;
   * the main process owns the socket, the rate limit, and the one-request-at-a-time rule.
   *
   * Every one of these resolves to an [InputResult] and none of them rejects. A tap that did not
   * happen still has to say so — the user is looking at a phone that did not react — but it says
   * so as `{ ok: false, reason, fixHint }` rather than as a rejection, because `invoke` rewraps a
   * rejection as `Error invoking remote method 'input-key': Error: …` and puts nine words of
   * Electron internals in front of a sentence the phone wrote for a person to read. Defect 22.
   */
  inputTap: (point: {
    x: number;
    y: number;
    durationMs?: number;
    geom: InputGeometry;
  }): Promise<InputResult> => ipcRenderer.invoke('input-tap', point),
  inputSwipe: (swipe: {
    points: Array<{ x: number; y: number }>;
    durationMs?: number;
    geom: InputGeometry;
  }): Promise<InputResult> => ipcRenderer.invoke('input-swipe', swipe),
  inputScroll: (scroll: {
    x: number;
    y: number;
    dx: number;
    dy: number;
    durationMs?: number;
    geom: InputGeometry;
  }): Promise<InputResult> => ipcRenderer.invoke('input-scroll', scroll),
  inputKey: (key: string): Promise<InputResult> => ipcRenderer.invoke('input-key', key),
  inputText: (text: string, mode?: 'replace' | 'append'): Promise<InputResult> =>
    ipcRenderer.invoke('input-text', { text, mode }),
  inputGlobal: (action: string): Promise<InputResult> => ipcRenderer.invoke('input-global', action),

  /*
   * Camera v1 (docs/protocol.md → Camera). `cameraRequest` asks the phone and opens nothing — the
   * phone's owner allows it there or not. Frames arrive one at a time: the renderer acks each one it
   * has drawn and the main process sends the newest waiting, so a slow page costs frames, not memory.
   */
  cameraRequest: (facing: 'back' | 'front'): Promise<CameraResult> => ipcRenderer.invoke('camera-request', facing),
  cameraStop: (): Promise<CameraResult> => ipcRenderer.invoke('camera-stop'),
  cameraSwitch: (facing: 'back' | 'front'): Promise<CameraResult> => ipcRenderer.invoke('camera-switch', facing),
  cameraCurrent: (): Promise<CameraPaneState> => ipcRenderer.invoke('camera-current'),
  cameraFrameAck: (streamId: string, outcome: string): void => ipcRenderer.send('camera-frame-ack', streamId, outcome),
  onCameraState: (callback: (state: CameraPaneState) => void) =>
    ipcRenderer.on('camera-state', (_event, state) => callback(state)),
  onCameraFrame: (callback: (frame: CameraFrameMessage) => void) =>
    ipcRenderer.on('camera-frame', (_event, frame) => callback(frame)),

  /**
   * Camera v2, "Use as webcam" (docs/protocol.md → Webcam). A separate namespace from Camera v1 above:
   * `webcamAsk` **asks** the phone (its owner taps there), `webcamStop` ends the one session, and
   * `webcamSwitch` changes the camera inside it. Nothing here enumerates or opens a device.
   */
  webcamCurrent: (): Promise<WebcamStatus> => ipcRenderer.invoke('webcam-current'),
  webcamAsk: (facing: 'front' | 'back'): Promise<WebcamResult> => ipcRenderer.invoke('webcam-ask', facing),
  webcamStop: (): Promise<WebcamResult> => ipcRenderer.invoke('webcam-stop'),
  webcamSwitch: (facing: 'front' | 'back'): Promise<WebcamResult> => ipcRenderer.invoke('webcam-switch', facing),
  onWebcamState: (callback: (status: WebcamStatus) => void) =>
    ipcRenderer.on('webcam-state', (_event, status) => callback(status)),
  /**
   * The Camera v2 encoder spike (docs/camera-v2-encoder-spike.md). Development only: main registers these
   * channels only when the spike is armed, so in every other build `webcamSpikeRun` rejects with "no
   * handler". There is no button for it; the runbook's driver calls it. Back camera only, once per launch.
   */
  webcamSpikeCurrent: (): Promise<SpikeStatus> => ipcRenderer.invoke('webcam-spike-current'),
  webcamSpikeRun: (): Promise<{ ok: boolean; reason?: string }> => ipcRenderer.invoke('webcam-spike-run'),
  onWebcamSpike: (callback: (status: SpikeStatus) => void) =>
    ipcRenderer.on('webcam-spike-state', (_event, status) => callback(status)),

  /** Encoded H.264 access units. The renderer decodes; the main process never touches pixels. */
  onVideoFrame: (
    callback: (frame: {
      keyframe: boolean;
      config: boolean;
      ptsUs: number;
      data: Uint8Array;
      arrivedAt: number;
    }) => void,
  ) => ipcRenderer.on('video-frame', (_event, frame) => callback(frame)),
  /**
   * The phone's stats plus the measured clock offset, pushed as they arrive.
   *
   * The renderer needs the clock anchor to time every frame it paints, which is why this is a
   * push and not part of the once-a-second stats poll.
   */
  onMirrorTelemetry: (
    callback: (telemetry: { clockOffsetMs?: number; phone: Record<string, number> }) => void,
  ) => ipcRenderer.on('mirror-telemetry', (_event, telemetry) => callback(telemetry)),
  /**
   * Phase changes from the phone: waiting on the user, prompting, starting, running, stopped.
   *
   * `mirror.start` acks before consent is even asked for, so these are the only thing that says
   * what is happening between the click and the first frame. The canvas shows the newest one.
   */
  onMirrorState: (
    callback: (state: {
      state?: string;
      message?: string;
      fixHint?: string;
      width?: number;
      height?: number;
      bitrate?: number;
      frameRate?: number;
    }) => void,
  ) => ipcRenderer.on('mirror-state', (_event, state) => callback(state)),
  /**
   * The phone turned, with the geometry it now captures at.
   *
   * Separate from `onMirrorState` because a rotation is not a phase change: the session never
   * stopped running. It arrives just before the new parameter sets on the video channel.
   */
  onMirrorRotate: (
    callback: (rotate: { width?: number; height?: number; dpi?: number; rotation?: number }) => void,
  ) => ipcRenderer.on('mirror-rotate', (_event, rotate) => callback(rotate)),
  /**
   * Carries the phone's own reason string, which is what goes on the canvas.
   *
   * `transient` is true only for a secure surface — the one failure that leaves the session
   * running. It is here because the renderer cannot tell the two apart from the frame stream: a
   * blanked screen keeps producing frames, so "frames are still arriving" means nothing. See
   * defect 23 and [OverlayEnds] in renderer/mirror.ts.
   */
  onMirrorStopped: (
    callback: (info: { reason?: string; fixHint?: string; transient?: boolean }) => void,
  ) => ipcRenderer.on('mirror-stopped', (_event, info) => callback(info)),

  /**
   * Notifications: a live set the phone pushes, and three things you can do to one.
   *
   * `notifList` exists for a window that opens after notifications have already arrived — the
   * events are pushed, so a late subscriber would otherwise see an empty pane until something new
   * happened. It is a read of state the main process already holds, not a request to the phone.
   *
   * The three verbs resolve to `{ ok }` or `{ ok: false, reason, fixHint }` and never reject, for
   * the reason in the input block above.
   */
  notifList: (): Promise<PhoneNotification[]> => ipcRenderer.invoke('notif-list'),
  notifReply: (key: string, text: string): Promise<PhoneAck> =>
    ipcRenderer.invoke('notif-reply', { key, text }),
  notifAction: (key: string, index: number): Promise<PhoneAck> =>
    ipcRenderer.invoke('notif-action', { key, index }),
  notifDismiss: (key: string): Promise<PhoneAck> => ipcRenderer.invoke('notif-dismiss', key),
  onNotifChanged: (callback: (list: PhoneNotification[]) => void) =>
    ipcRenderer.on('notif-changed', (_event, list) => callback(list)),

  /**
   * The renderer's current route, told to the main process.
   *
   * The native notifier needs it to answer one question precisely: a banner is suppressed only when
   * the window is focused **and** the notifications pane is open. Focused on Files is not the same
   * situation and must still notify — docs/phase-7-native-notifications.md §4.
   */
  onPairRejected: (callback: (info: unknown) => void) =>
    ipcRenderer.on('pair-rejected', (_event, info) => callback(info)),
  routeChanged: (screen: string): void => {
    ipcRenderer.send('route-changed', screen);
  },
  /**
   * A phone has published this Mac's fingerprint over mDNS — it has **scanned the code** (F6 / P3).
   *
   * **A sighting only.** There is no "nobody scanned" event and there must not be one: mDNS is the
   * least reliable of the three discovery paths, so an absence here is not evidence of anything and
   * a screen that rendered one would be making a confident wrong claim in the place a stranger has
   * no way to check it.
   */
  onPairScanned: (callback: (payload: { deviceName: string | null }) => void): void => {
    ipcRenderer.on('pair-scanned', (_event, payload) => callback(payload));
  },

  /** A native notification was clicked: route there, then reveal and flash that row. */
  onRevealNotification: (callback: (key: string) => void) =>
    ipcRenderer.on('reveal-notification', (_event, payload) => callback(payload?.key)),
  /** Whether macOS has refused a notification. Reactive — nothing is claimed before a failure. */
  notifPermission: (): Promise<{
    refused: boolean;
    headline: string | null;
    body: string | null;
    actionable: boolean;
    message: string | null;
  }> => ipcRenderer.invoke('notif-permission'),
  /**
   * Appearance. `appearance` is what the user chose; `theme` is what that resolves to right now.
   *
   * Both are returned together, always, because they answer different questions and a renderer
   * that has one has to guess the other — `system` says nothing about what is on screen. The
   * listener fires on a user change *and* when macOS flips under a running app.
   */
  appearanceGet: (): Promise<{
    ok: boolean;
    data: { appearance: 'system' | 'light' | 'dark'; theme: 'light' | 'dark' };
  }> => ipcRenderer.invoke('appearance-get'),
  appearanceSet: (
    value: 'system' | 'light' | 'dark',
  ): Promise<{
    ok: boolean;
    data: { appearance: 'system' | 'light' | 'dark'; theme: 'light' | 'dark' };
  }> => ipcRenderer.invoke('appearance-set', value),
  onAppearance: (
    callback: (state: { appearance: 'system' | 'light' | 'dark'; theme: 'light' | 'dark' }) => void,
  ) => ipcRenderer.on('appearance', (_event, state) => callback(state)),

  notifSoundGet: (): Promise<boolean> => ipcRenderer.invoke('notif-sound-get'),
  notifSoundSet: (on: boolean): Promise<boolean> => ipcRenderer.invoke('notif-sound-set', on),

  /**
   * Contacts: a search the phone runs, and one contact fetched in full.
   *
   * Both resolve to `{ ok: true, data }` or `{ ok: false, reason, fixHint }` and neither rejects,
   * for the reason in the input block above — `invoke` would rewrap a rejection and put Electron
   * internals in front of a sentence the phone wrote for a person to read (defect 22).
   *
   * There is no `contactsRefresh` and no local book: the `query` goes to the phone because the
   * phone has the indexes, and the number matching that makes `+1 555-123-4567` and `5551234567`
   * the same person lives there and only there.
   */
  /**
   * Clipboard, and the asymmetry is in the method names as much as in the docs.
   *
   * `clipSend` is the **manual override** now: copying on this Mac sends on its own, because macOS
   * gates nothing and the watcher in `clipboardWatcher.ts` polls for it. The button remains for the
   * case the interlock has suppressed something, or somebody just wants to be sure.
   *
   * `clipRequest` is answerable only while
   * ConnectSuite is focused on the phone and otherwise resolves `{ ok: false }` with
   * `PHONE_NOT_FOREGROUND`'s sentence — a live pane, not a grey one, because there is no permission
   * for the user to go and grant.
   *
   * **`clipUse` writes this Mac's clipboard from a click** — an older history row, or Restore on
   * the `displaced` entry that auto-apply pushed aside. Arriving entries no longer come through it:
   * they are applied on arrival, and `onClipArrived` carries `applied` so the pane can say which
   * happened rather than guessing.
   */
  clipSend: (answer?: { confirmMarked: string }): Promise<PhoneResult<{ bytes: number }>> => ipcRenderer.invoke('clip-send', answer),
  /** Whether this Mac is watching its own clipboard. The phone has no equivalent and cannot. */
  clipWatching: (): Promise<PhoneResult<{ watching: boolean }>> => ipcRenderer.invoke('clip-watching'),
  clipSetWatching: (on: boolean): Promise<PhoneResult<{ watching: boolean }>> =>
    ipcRenderer.invoke('clip-set-watching', on),
  /** Phase D, D6: whether the watcher may send images too. Off by default; the button ignores it. */
  clipSyncImages: (): Promise<PhoneResult<{ on: boolean }>> => ipcRenderer.invoke('clip-sync-images'),
  clipSetSyncImages: (on: boolean): Promise<PhoneResult<{ on: boolean }>> => ipcRenderer.invoke('clip-set-sync-images', on),
  clipRequest: (): Promise<PhoneResult<ClipEntry>> => ipcRenderer.invoke('clip-request'),
  clipHistory: (): Promise<PhoneResult<LocalClipEntry[]>> => ipcRenderer.invoke('clip-history'),

  /** This Mac's own name and short key, for the sidebar's account block. Side-effect-free. */
  selfIdentity: (): Promise<{ name: string | null; fingerprint: string | null }> =>
    ipcRenderer.invoke('self-identity'),

  /**
   * The Activity screen's log.
   *
   * `error` travels beside `events` rather than replacing them, because an empty list on a failed
   * read is the one shape that makes A2 and A3 indistinguishable — see `shared/activity.ts`.
   */
  activityEvents: (): Promise<
    PhoneResult<{
      events: ActivityEvent[];
      error: string | null;
      stats: { read: number; skipped: number; recorded: number; dropped: number };
    }>
  > => ipcRenderer.invoke('activity-events'),

  /**
   * One activity event as it is recorded, for the status island's rota (S6).
   *
   * Not how the Activity pane gets its rows — that reads the whole list on open. This is a
   * narration channel, and a renderer that missed one loses a line in a pill.
   */
  onActivityRecorded: (callback: (event: ActivityEvent) => void): void => {
    ipcRenderer.on('activity-recorded', (_event, recorded) => callback(recorded));
  },

  /** Opens a save dialog and writes the whole log as CSV. Resolves `ok: false` on cancel. */
  activityExportCsv: (): Promise<PhoneResult<{ path: string }>> =>
    ipcRenderer.invoke('activity-csv'),
  clipPhoneHistory: (limit?: number): Promise<PhoneResult<ClipEntry[]>> =>
    ipcRenderer.invoke('clip-phone-history', limit),
  clipUse: (text: string): Promise<PhoneResult<null>> => ipcRenderer.invoke('clip-use', text),
  /** S7: Copy on an offer — by id; the main process holds the text and applies it once. */
  clipOfferCopy: (offerId: string): Promise<PhoneResult<{ bytes: number }>> =>
    ipcRenderer.invoke('clip-offer-copy', { offerId }),
  /** S7: Dismiss an offer. The clipboard is not touched. */
  clipOfferDismiss: (offerId: string): Promise<PhoneResult<{ dismissed: boolean }>> =>
    ipcRenderer.invoke('clip-offer-dismiss', { offerId }),
  /** S7: what the offer banner has done since launch — counts only, and the pane's guidance when one failed. */
  clipOfferBanner: (): Promise<PhoneResult<OfferBannerView>> => ipcRenderer.invoke('clip-offer-banner'),
  onClipOfferBanner: (callback: (status: OfferBannerView) => void): void => {
    ipcRenderer.on('clip-offer-banner', (_event, status: OfferBannerView) => callback(status));
  },
  /** Restore a displaced entry by id — refused if the clipboard changed since it was replaced. */
  clipRestore: (id: string): Promise<PhoneResult<null>> => ipcRenderer.invoke('clip-restore', { id }),
  /** D10: Copy on a kept image row, by its handle — the image's bytes never cross IPC. */
  clipUseImage: (id: string): Promise<PhoneResult<{ bytes: number }>> => ipcRenderer.invoke('clip-use-image', { id }),
  /** Empties the list. Not the pasteboard, and not the echo interlock — see `clearHistory`. */
  clipClear: (): Promise<PhoneResult<{ cleared: number }>> => ipcRenderer.invoke('clip-clear'),
  /**
   * Opens an entry that is a web link.
   *
   * The renderer decides whether to *draw* the button; the main process decides whether to *open*,
   * with the same function. A string that arrived from a phone is not this Mac's, and `openExternal`
   * opens whatever a scheme is registered to.
   */
  clipOpen: (text: string): Promise<PhoneResult<null>> => ipcRenderer.invoke('clip-open', text),

  /**
   * Settings → General and → File transfer.
   *
   * `loginItemSet` answers with what macOS **reports afterwards**, not with what was asked for:
   * `setLoginItemSettings` returns `void` and there are real conditions in which it does not take.
   * `honoured` is that comparison, made where the answer is, so the pane cannot draw its own
   * intention as a state.
   */
  loginItemGet: (): Promise<PhoneResult<{ openAtLogin: boolean }>> =>
    ipcRenderer.invoke('login-item-get'),
  loginItemSet: (on: boolean): Promise<PhoneResult<{ openAtLogin: boolean; honoured: boolean }>> =>
    ipcRenderer.invoke('login-item-set', on),
  /**
   * The receive folder. `chosen` is false while it is the default `~/Downloads/Sidekick`.
   * `legacyPath` is `~/Downloads/ConnectSuite` when it exists, else `null`.
   */
  downloadsFolder: (): Promise<
    PhoneResult<{ path: string; chosen: boolean; defaultPath: string; legacyPath: string | null }>
  > => ipcRenderer.invoke('downloads-folder'),
  /** The folder picker. `reason: 'cancelled'` when the person closed it; nothing changed. */
  downloadsChoose: (): Promise<PhoneResult<{ path: string }>> => ipcRenderer.invoke('downloads-choose'),
  downloadsUseDefault: (): Promise<PhoneResult<{ path: string }>> =>
    ipcRenderer.invoke('downloads-use-default'),
  downloadsReveal: (): Promise<PhoneResult<{ path: string }>> =>
    ipcRenderer.invoke('downloads-reveal'),
  /** The pairing screen's rename notice, or `null` once the rename re-pair is no longer owed. */
  renameNotice: (): Promise<PhoneResult<{ notice: string | null }>> => ipcRenderer.invoke('rename-notice'),
  onRenameNotice: (callback: (notice: string | null) => void) =>
    ipcRenderer.on('rename-notice', (_event, payload) => callback(payload?.notice ?? null)),
  /** Reveal the ConnectSuite downloads folder. Never creates or modifies anything. */
  downloadsRevealLegacy: (): Promise<PhoneResult<{ path: string }>> =>
    ipcRenderer.invoke('downloads-reveal-legacy'),
  onClipArrived: (callback: (entry: LocalClipEntry & { applied: boolean }) => void) =>
    ipcRenderer.on('clip-arrived', (_event, entry) => callback(entry)),
  /** The history moved for a reason the renderer did not initiate — a watcher send, or a clear. */
  onClipChanged: (callback: () => void) => ipcRenderer.on('clip-changed', () => callback()),

  contactsList: (options: { query?: string; limit?: number } = {}): Promise<
    PhoneResult<{ contacts: PhoneContact[]; hasMore: boolean }>
  > => ipcRenderer.invoke('contacts-list', options),
  contactsGet: (
    options: { id?: string; number?: string; withPhoto?: boolean },
  ): Promise<PhoneResult<PhoneContact>> => ipcRenderer.invoke('contacts-get', options),

  /**
   * Files, both directions.
   *
   * `fsPush` landed with the phone's receiver; until then this comment said there was deliberately
   * no push method, because a bridge call that always failed is what a drop tile would have been
   * wired to. The affordance is still gated — on the phone's own `push` field in the roots ack, not
   * on this method existing.
   */
  fsRoots: (): Promise<PhoneResult<{ roots: FsRootRow[]; grantHint: string | null }>> =>
    ipcRenderer.invoke('fs-roots'),
  fsList: (options: {
    rootId: string;
    path?: string;
    limit?: number;
    afterName?: string;
    afterId?: string;
  }): Promise<PhoneResult<{ entries: FsEntryRow[]; hasMore: boolean }>> =>
    ipcRenderer.invoke('fs-list', options),
  /**
   * Sends one local file to the phone, **never over an existing name**: a collision is offered
   * again as `name (2).ext` and `sentAs` says which name the phone took. `overwrite` is not
   * exposed at all — nothing on this Mac asks the phone to replace a file.
   */
  fsSend: (options: {
    rootId: string;
    path: string;
    source: string;
  }): Promise<PushOutcome & { sentAs?: string }> => ipcRenderer.invoke('fs-send', options),
  /**
   * The real path behind a dropped `File` — **defect 132**.
   *
   * The drop target read `file.path`, a non-standard property Electron **removed in v32**; this app
   * runs v43, where it is `undefined` on every file, so every drop onto the phone answered *"could not
   * be read from this drop"*. `webUtils.getPathForFile` is the supported replacement and it only
   * works in the preload, which is why it is here. An empty string means the file has no path on
   * disk (a drag from a browser, say), and the pane says so rather than sending zero bytes.
   */
  pathForFile: (file: File): string => {
    // S4: this grants nothing. A dropped path is only a request until the person confirms it in the
    // main process's native sheet (`fsConfirmDrop`).
    return webUtils.getPathForFile(file);
  },
  /**
   * Ask the main process to confirm a drop in a **native** sheet that names every file. Only the
   * person's **Send** there lets `fsSend` read them; `cancelled` and `busy` grant nothing.
   */
  fsConfirmDrop: (paths: string[]): Promise<
    PhoneResult<{ files: Array<{ source: string; name: string; size: number }>; skipped: number }>
  > => ipcRenderer.invoke('fs-confirm-drop', paths),
  /** The multi-file picker for **Send to phone…**. Folders are not offered. */
  fsPickSend: (): Promise<
    PhoneResult<{ files: Array<{ source: string; name: string; size: number }>; skipped: number }>
  > => ipcRenderer.invoke('fs-pick-send'),
  fsCancel: (options: { transferId: string }): Promise<PhoneResult<{ stopped: boolean }>> =>
    ipcRenderer.invoke('fs-cancel', options),
  /** Stop a send that is still being hashed on this Mac (it has no `transferId` yet). */
  fsSendAbort: (options: { source: string }): Promise<{ aborted: boolean }> =>
    ipcRenderer.invoke('fs-send-abort', options),
  /** Bytes of a file this Mac has hashed before sending it — every size is checksummed now. */
  onPushChecking: (callback: (checking: { source: string; hashed: number }) => void) =>
    ipcRenderer.on('fs-push-checking', (_event, checking) => callback(checking)),
  /** The phone acked a send: from here its `fs.transfer.progress`/`done` carry this id. */
  onPushAgreed: (
    callback: (agreed: { source: string; transferId: string; name: string; offset?: number }) => void,
  ) => ipcRenderer.on('fs-push-agreed', (_event, agreed) => callback(agreed)),
  /**
   * Copies one file from the phone to `~/Downloads/Sidekick` and answers with its local path.
   *
   * The path is what [fsDrag] needs: Finder will not accept a promise of a file, only a file, so
   * a row has to be copied before it can be dragged. That ordering is the platform's and it is
   * stated to the user rather than hidden behind a spinner that cannot finish in time.
   */
  fsPull: (options: {
    rootId: string;
    id: string;
    name: string;
    size: number;
  }): Promise<PullOutcome> => ipcRenderer.invoke('fs-pull', options),
  /** `fs.blocks`: Pause keeps the part received and its record; Cancel deletes only those. */
  fsPullStop: (options: { transferId: string; how: 'pause' | 'cancel' }): Promise<{ stopped: boolean }> =>
    ipcRenderer.invoke('fs-pull-stop', options),
  fsPausedPulls: (): Promise<Array<{ rootId: string; id: string; name: string; size: number; verifiedBytes: number; updatedAtMs: number }>> =>
    ipcRenderer.invoke('fs-paused-pulls'),
  /** Defect 249: which remembered copies are still on this Mac (a regular file at the phone file's size). */
  fsLocalPresent: (copies: Array<{ path: string; size: number }>): Promise<boolean[]> =>
    ipcRenderer.invoke('fs-local-present', copies),
  fsCancelPaused: (options: { rootId: string; id: string }): Promise<{ removed: boolean; partial?: string }> =>
    ipcRenderer.invoke('fs-cancel-paused', options),
  /** A pull was agreed; its id is what Pause and Cancel name. */
  onPullAgreed: (callback: (info: { transferId: string; rootId: string; id: string; name: string; resumedFrom: number; blocks: boolean }) => void) =>
    ipcRenderer.on('fs-pull-agreed', (_event, info) => callback(info)),
  /** A pull the Mac resumed by itself after a reconnect has ended. */
  onPullFinished: (callback: (info: { rootId: string; id: string; name: string; result: PullOutcome }) => void) =>
    ipcRenderer.on('fs-pull-finished', (_event, info) => callback(info)),
  /**
   * Hands one or more local files to Finder as a drag.
   *
   * **`send`, not `invoke`, and that is required rather than a style choice.** `webContents.startDrag`
   * must be called while the renderer's `dragstart` is still on the stack; awaiting an `invoke`
   * round trip first lets the drag gesture end before the drag begins, and macOS quietly drops it.
   *
   * An array always, even for one file. The single-path form was the shape before multi-select and
   * keeping both would mean two call paths through the one thing that cannot be retried mid-gesture.
   */
  fsDrag: (paths: string[]): void => ipcRenderer.send('fs-drag', paths),
  /**
   * Thumbnails for `fs.*` ids. Crosses as entries rather than a Map; the renderer rebuilds it.
   *
   * Separate from [mediaThumbs] because `fs.*` and `media.*` are disjoint id spaces — asking the
   * latter for an `fs.*` id answers `ok: true` with zero entries, which is a silent empty.
   */
  fsThumbs: (options: {
    rootId: string;
    ids: string[];
    maxEdge?: number;
  }): Promise<{ ok: boolean; entries?: [string, string][]; reason?: string; code?: string }> =>
    ipcRenderer.invoke('fs-thumb', options),


  /**
   * The photo browser. Three verbs, because the fourth needs a socket nothing serves yet.
   *
   * `mediaThumbs` answers with entries rather than a Map — see the handler for why — and the
   * renderer rebuilds the Map. Batching against the phone's 32-id cap happens in the main process,
   * so a caller here may ask for as many ids as it likes.
   */
  mediaBuckets: (): Promise<PhoneResult<MediaBucket[]>> => ipcRenderer.invoke('media-buckets'),
  mediaList: (
    options: { bucketId?: string; limit?: number; before?: number; beforeId?: string } = {},
  ): Promise<PhoneResult<{ items: MediaItem[]; hasMore: boolean }>> =>
    ipcRenderer.invoke('media-list', options),
  mediaThumbs: (
    options: { ids: string[]; maxEdge?: number },
  ): Promise<PhoneResult<Array<[string, string]>>> => ipcRenderer.invoke('media-thumbs', options),
  /** Debug builds only: exercises resume end to end. Absent from a packaged build's handlers. */
  debugResumeProbe: (options: { id: string }): Promise<unknown> =>
    ipcRenderer.invoke('debug-resume-probe', options),
  debugPushResumeProbe: (options: {
    rootId: string;
    path: string;
    source: string;
    /** Stop after the interruption, so the phone's process can be killed before the resume. */
    stopAfterCut?: boolean;
    /** Resume only — what runs after the process came back. */
    resumeOnly?: boolean;
  }): Promise<unknown> => ipcRenderer.invoke('debug-push-resume-probe', options),
  /** Debug builds only: drives `fs.list`, `fs.stat` and the traversal refusals over the real link. */
  debugFsProbe: (
    options: { rootId?: string; path?: string; limit?: number; pageCap?: number } = {},
  ): Promise<unknown> => ipcRenderer.invoke('debug-fs-probe', options),
  /** Defect 137 — one `fs.stat` by id. Debug builds only; answered by main only when unpackaged. */
  debugFsStat: (options: { rootId: string; id: string }): Promise<unknown> =>
    ipcRenderer.invoke('debug-fs-stat', options),
  /** Debug builds only: one fs pull with a digest agreed in advance, and what it left on disk. */
  debugFsPullProbe: (
    options: { rootId: string; path?: string; name: string },
  ): Promise<unknown> => ipcRenderer.invoke('debug-fs-pull-probe', options),
  /** Debug builds only: cancel an agreed transfer and prove the id can no longer be claimed. */
  debugFsCancelProbe: (
    options: { rootId: string; path?: string; name: string },
  ): Promise<unknown> => ipcRenderer.invoke('debug-fs-cancel-probe', options),
  /** Debug builds only: the compare-and-delete guard, both halves. */
  debugFsDeleteProbe: (
    options: { rootId: string; path?: string; name: string },
  ): Promise<unknown> => ipcRenderer.invoke('debug-fs-delete-probe', options),

  /**
   * The app grid. Three verbs, and the third one **asks** rather than launches.
   *
   * `appsOpenAsk` returns a plain ack. There is no result to read and there must never be one: the
   * phone posts a notification and a person taps it, later, or not at all. Anything on this bridge
   * shaped like `{ opened: boolean }` would be inventing a fact neither machine has.
   *
   * `appsIcons` answers with entries rather than a Map, exactly as `mediaThumbs` does. Batching
   * against the phone's 32-package cap happens in the main process.
   */
  appsList: (): Promise<PhoneResult<{ apps: AppEntry[]; count: number; total: number }>> =>
    ipcRenderer.invoke('apps-list'),
  appsIcons: (
    options: { packages: string[]; maxEdge?: number },
  ): Promise<PhoneResult<Array<[string, string]>>> => ipcRenderer.invoke('apps-icons', options),
  appsOpenAsk: (options: { package: string }): Promise<PhoneAck> =>
    ipcRenderer.invoke('apps-open-ask', options),

  /** Pulls one photo at full size over the bulk channel and answers with where it landed. */
  mediaOriginal: (
    options: { id: string },
  ): Promise<PhoneResult<{ path: string; bytes: number; elapsedMs: number; verified?: boolean }>> =>
    ipcRenderer.invoke('media-original', options),
  /** Feature C: the 512 px preview, from its own cache — never the grid's 256 upscaled. */
  mediaPreviewThumb: (
    options: { id: string },
  ): Promise<PhoneResult<{ data: string | null; error: string | null }>> =>
    ipcRenderer.invoke('media-preview-thumb', options),
  /** The original, for viewing: a `sidekick-media://` URL into the private preview cache. */
  mediaPreviewOriginal: (
    options: { id: string },
  ): Promise<PhoneResult<{ url: string; name: string; bytes: number; mime: string }>> =>
    ipcRenderer.invoke('media-preview-original', options),
  /**
   * Drags photos already fetched for viewing to Finder, named by media id; main resolves each to a
   * file it cached and refuses the whole drag if any is missing (feedback round 1, item 5).
   */
  mediaDrag: (options: { ids: string[] }): Promise<{ ok: boolean; missing?: string[] }> =>
    ipcRenderer.invoke('media-drag', options),
  onMediaPreviewAgreed: (
    callback: (ticket: { id: string; transferId: string; size: number; name: string; mime: string }) => void,
  ) => ipcRenderer.on('media-preview-agreed', (_event, ticket) => callback(ticket)),
  /** A Save to Mac the phone agreed: its `transferId`, so the pane can draw that save's progress. */
  onMediaSaveAgreed: (
    callback: (ticket: { id: string; transferId: string; size: number; name: string; mime: string }) => void,
  ) => ipcRenderer.on('media-save-agreed', (_event, ticket) => callback(ticket)),
  /** Reveal a saved file in Finder — refused for anything outside the receive folder. */
  revealSaved: (options: { path: string }): Promise<PhoneResult<{ path: string }>> =>
    ipcRenderer.invoke('reveal-saved', options),

  /**
   * The media remote: one state the phone pushes, and one verb.
   *
   * `remoteState` reads the state the main process already holds — like `notifList`, it is for a
   * window that opened after the phone connected, not a request to the phone. The state carries
   * `receivedAtMs`, this Mac's clock at arrival, which is the anchor the progress bar runs from;
   * see remote.ts for why the phone's own `positionAtMs` is not used as one.
   */
  remoteState: (): Promise<RemoteState & { receivedAtMs: number }> =>
    ipcRenderer.invoke('remote-state'),
  remoteCommand: (action: string, extra: Record<string, unknown> = {}): Promise<PhoneAck> =>
    ipcRenderer.invoke('remote-command', { action, extra }),
  /**
   * The current track's cover.
   *
   * `data: null` with `ok: true` is a real answer and the common one — a podcast, a browser tab or
   * a game holds a perfectly good session with no art in it. Only a link or protocol problem comes
   * back `ok: false`, which is what lets the card tell "there is no cover" from "we could not ask".
   */
  remoteArtwork: (key: string, maxEdge?: number): Promise<PhoneResult<string | null>> =>
    ipcRenderer.invoke('remote-artwork', { key, maxEdge }),
  onRemoteChanged: (callback: (state: RemoteState & { receivedAtMs: number }) => void) =>
    ipcRenderer.on('remote-changed', (_event, state) => callback(state)),

  /**
   * O4's Device status card: the phone's battery and storage.
   *
   * Both a fetch and a subscription, for the reason `remoteState` is: a pane that routes in after
   * the phone reported would otherwise sit at "waiting" until the next tick — a minute for storage,
   * and for a stationary battery an hour. `null` means never reported, which the card draws
   * differently from reported-as-unknown.
   */
  deviceVitals: (): Promise<{
    battery: Record<string, unknown> | null;
    storage: Record<string, unknown> | null;
  }> => ipcRenderer.invoke('device-vitals'),
  onDeviceVitals: (
    callback: (state: {
      battery: Record<string, unknown> | null;
      storage: Record<string, unknown> | null;
    }) => void,
  ) => ipcRenderer.on('device-vitals', (_event, state) => callback(state)),

  /**
   * SMS: a thread list, a page of messages, and one send.
   *
   * `smsSend` takes a thread id and a body and **no recipient**, which is the send rule expressed
   * as a signature: the renderer is the layer most likely to be stale, so it is the layer that
   * cannot name who a message goes to. The main process resolves the addresses from the thread
   * rows the phone sent it, and the phone re-checks them against the provider before the radio
   * sees anything. See docs/protocol.md, "The send rule".
   */
  smsThreads: (options: { limit?: number; before?: number } = {}): Promise<
    PhoneResult<{ threads: SmsThread[]; hasMore: boolean }>
  > => ipcRenderer.invoke('sms-threads', options),
  smsMessages: (
    threadId: string,
    options: { limit?: number; before?: number } = {},
  ): Promise<PhoneResult<{ threadId: string; messages: SmsMessage[]; hasMore: boolean }>> =>
    ipcRenderer.invoke('sms-messages', { threadId, options }),
  smsSend: (threadId: string, body: string): Promise<PhoneAck> =>
    ipcRenderer.invoke('sms-send', { threadId, body }),
  /**
   * Defect 30. The *only* call that names a recipient, and it names no thread — shape two of
   * `sms.send`, for a conversation that does not exist yet. `smsSend` above still takes no
   * recipient, so the send rule cannot be bypassed by passing one for an existing thread.
   */
  smsSendNew: (addresses: string[], body: string): Promise<PhoneAck & { threadId?: string }> =>
    ipcRenderer.invoke('sms-send-new', { addresses, body }),
  onSmsReceived: (
    callback: (event: { threadId: string; message: SmsMessage }) => void,
  ) => ipcRenderer.on('sms-received', (_event, payload) => callback(payload)),

  /**
   * Calls: the one call that can be acted on, the log, and dialling.
   *
   * `callAnswer` and `callReject` take **no arguments**. The call they act on is the one the main
   * process is holding, and it sends that call's id explicitly rather than the protocol's
   * "whatever is in progress" shape — see calls.ts and step 61. A renderer that could name a call
   * could name the wrong one, so it cannot name one at all.
   */
  callCurrent: (): Promise<IncomingCall | null> => ipcRenderer.invoke('call-current'),
  callLog: (options: { limit?: number; before?: number } = {}): Promise<
    PhoneResult<{ calls: CallLogEntry[]; hasMore: boolean }>
  > => ipcRenderer.invoke('call-log', options),
  callAnswer: (): Promise<PhoneAck> => ipcRenderer.invoke('call-answer'),
  callReject: (): Promise<PhoneAck> => ipcRenderer.invoke('call-reject'),
  callDial: (number: string): Promise<PhoneAck> => ipcRenderer.invoke('call-dial', number),
  onCallChanged: (callback: (call: IncomingCall | null) => void) =>
    ipcRenderer.on('call-changed', (_event, call) => callback(call)),
  floatOpen: () => ipcRenderer.invoke('float-open'),
  floatClose: () => ipcRenderer.invoke('float-close'),
  floatSetWidth: (width: number) => ipcRenderer.invoke('float-set-width', width),
  floatState: (): Promise<FloatState> => ipcRenderer.invoke('float-state'),
  onFloatChanged: (callback: (state: FloatState) => void) =>
    ipcRenderer.on('float-changed', (_event, state) => callback(state)),

  onStatus: (callback: (status: ConnectionStatus) => void) =>
    ipcRenderer.on('status', (_event, status) => callback(status)),
  onPhoneError: (callback: (payload: unknown) => void) =>
    ipcRenderer.on('phone-error', (_event, payload) => callback(payload)),
  onMessage: (callback: (envelope: unknown) => void) =>
    ipcRenderer.on('message', (_event, envelope) => callback(envelope)),
});
