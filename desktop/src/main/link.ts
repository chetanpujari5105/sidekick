import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { connect as tlsConnect, type TLSSocket } from 'node:tls';
import {
  MAX_CONTROL_FRAME,
  MISSED_PONGS_BEFORE_DEAD,
  PING_INTERVAL_MS,
  PROTOCOL_MAJOR,
  MessageType,
  normalizeFingerprint,
  type ConnectionStatus,
  type Envelope,
  type ErrorPayload,
  type HelloAckPayload,
  type PairingQrPayload,
  type PhoneRequestError,
  type LimitedCapability,
  type UnavailableCapability,
  type PairRejected,
} from '../shared/protocol';
import { classifyLinkError, pairingHealth, type LinkFailure } from '../shared/linkHealth';
import { diagnoseReach, reachSummary, type ReachAttempt, type ReachDiagnosis } from '../shared/reachDiagnosis';
import { clearedSession, SESSION_ENDED_EVENT, type SessionEnded, type SessionScoped } from '../shared/session';
import { MAC_EXT, negotiateAll, parseExt } from '../shared/extensions';
import { HeartbeatReading } from '../shared/heartbeatReading';
import { debugSwitches } from './debugSwitches';
import { CANDIDATE_TIMEOUT_MS, defaultGateway, discoverCandidates, type Candidate } from './discovery';
import { fingerprintOfDer, type Identity } from './identity';
import { log } from './logger';

// Script-safe, so it is required and not imported — the renderer loads the same file as a <script>.
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { linkRouteOf } = require('../shared/linkQuality') as {
  linkRouteOf: (facts: { address: string | undefined; gateway: string | null; via?: string }) => 'gateway' | 'lan' | 'tailscale' | null;
};
import { FrameReader, writeFrame } from './framing';
import { store } from './store';
import { isHex64, newNonceHex, newSecretHex, PAIRING_VERSION, verifyProof, proof as pairingProof } from '../shared/pairingV2';

const BACKOFF_START_MS = 1_000;
const BACKOFF_MAX_MS = 30_000;
/** A QR code is only worth scanning for this long; matches Link.PAIR_TOKEN_TTL_MS on the phone. */
const PAIR_TOKEN_TTL_MS = 5 * 60 * 1000;
/**
 * The least time between two dials started by pairing-intent sightings (B15). Equal to the backoff cap, so
 * sightings — however many arrive, and the watch is replaced with every re-arm — add at most one dial per
 * 30 s to the ladder, which is the rate the capped ladder already runs at.
 */
export const PAIR_INTENT_MIN_GAP_MS = BACKOFF_MAX_MS;
/** Failed phone proofs one pairing code survives before it is retired (docs/protocol.md → Pairing (version 2)). */
export const PAIR_MAX_FAILURES = 8;

/**
 * How long the TLS handshake gets once TCP has connected.
 *
 * `CANDIDATE_TIMEOUT_MS` (2 s) used to cover TCP connect **and** the handshake. The first is a
 * question about the network and 2 s is generous; the second is the phone signing with a
 * hardware-backed Keystore key, measured on exactly one handset (`docs/single-device-audit.md`). A
 * phone that needs longer than the remainder of 2 s was indistinguishable from one that is not there,
 * on every retry, forever. Separate clocks: a wrong address still costs 2 s, a slow phone gets 8.
 */
export const HANDSHAKE_TIMEOUT_MS = 8_000;

/** Test seams. The product passes nothing: discovery is `discoverCandidates`, the clock is `Date.now`. */
export interface LinkClientOptions {
  candidates?: () => AsyncIterable<Candidate>;
  now?: () => number;
  /** HANDSHAKE_TIMEOUT_MS, shortened so a test of a stalled handshake does not take eight seconds. */
  handshakeTimeoutMs?: number;
}

/**
 * One connection's pairing v2 exchange — set while a `hello` with `pair` is outstanding, and the only
 * state that may make an unpinned peer trusted. `verified` turns true only when `pair.proof` checked
 * out against the certificate this socket actually presented.
 */
interface PairingAttempt {
  helloId: string;
  secret: string;
  macNonce: string;
  peerFingerprint: string;
  host: string;
  verified: boolean;
}

interface Pending {
  resolve: (envelope: Envelope) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * Emitted once, with no payload, on the connect at which this Mac stores a new pairing — before that
 * connect's first `connected` status. Never on a reconnect. Carries nothing, so nothing can leak.
 */
export const PAIRED_THIS_CONNECT_EVENT = 'paired-this-connect';

/**
 * The Mac's half of the link: find the phone, connect, stay connected.
 *
 * The phone is the server, so all the reconnect logic lives here. Everything is driven off one
 * state machine rather than per-socket callbacks, because the failure that matters — "we think we
 * are connected and we are not" — is exactly what ad-hoc socket handling gets wrong.
 */
export class LinkClient extends EventEmitter {
  private socket: TLSSocket | null = null;
  private reader: FrameReader | null = null;
  private pending = new Map<string, Pending>();
  /** Defect 248: every `mirror.state` decoded, so a missing one is a count and not a feeling. */
  private mirrorStatesReceived = 0;

  private phase: ConnectionStatus['phase'] = 'idle';
  private via: ConnectionStatus['via'] | undefined;
  private address: string | undefined;
  private deviceName: string | undefined;
  /**
   * Everything that is only true while a session is up. Cleared as a unit in `teardown()` — see
   * SessionScoped for why it is one object and not three fields.
   */
  private session: SessionScoped = clearedSession();
  /** The heartbeat's reading of the link: latency, unanswered pings, route. One writer per field. */
  private readonly heartbeat = new HeartbeatReading();
  /**
   * The last failure, classified — **one field, and the only one.**
   *
   * `LinkFailure` already carries `raw` beside `message` and `kind`, so this holds everything the
   * three status fields are built from: the sentence for a person, the original text for the log
   * and the debug HUD, and the kind for surfaces with no room for a sentence.
   *
   * ### Why it is one field now, which is the fix rather than a tidy-up
   *
   * It used to be two — `lastError` for the raw text and this for the classified form — and
   * `status()` returned `lastFailure?.message ?? lastError`. A successful handshake cleared the
   * raw one and **not this one**, so it cleared nothing any user-facing surface reads: `lastFailure`
   * was assigned in four places and cleared in none, and after a single failure every subsequent
   * status carried that sentence forever, `phase: 'connected'` included. The status island narrated
   * it beside a live latency, which is what sent me looking; `pairingHealth` reads it too, so one
   * certificate refusal also left `pairing` at `repudiated` **through a successful re-pair**, and
   * the shell's `mustPair` then pinned the user to the pairing screen while connected.
   *
   * Adding the missing `this.lastFailure = null` would have fixed the instance. Two fields that
   * must be cleared together, in a class with six assignment sites, is the *defect*, and the second
   * time somebody forgets one there is no symptom to notice — so there is one field, and [failed]
   * and [succeeded] are the only two things that write it.
   *
   * Three of those six sites set only the raw field, so they produced a status whose `lastError`
   * was an unclassified fragment (`no pong in 15s`) with no `kind` beside it. They go through
   * [failed] now and are classified like everything else.
   */
  private lastFailure: LinkFailure | null = null;

  /** Record a failure. The one way this state is entered — see [lastFailure]. */
  private failed(raw: string, reach?: ReachDiagnosis): void {
    this.lastFailure = classifyLinkError(raw, { rePairPending: this.rePairPending(), reach });
  }

  /**
   * Retire the failure. The one way this state is left.
   *
   * Called from exactly one place — a completed handshake — because that is the only event that
   * *proves* the failure is over. Clearing on a retry would be the same bug pointed the other way:
   * an optimistic clear over a link that is still broken.
   */
  private succeeded(): void {
    this.lastFailure = null;
    this.lastRoundReach = null;
  }

  /** How the last finished round of addresses failed. Written at a round's end, retired only by [succeeded]. */
  private lastRoundReach: ReachDiagnosis | null = null;

  /**
   * How far the phone's monotonic clock is behind this Mac's `Date.now()`, in milliseconds.
   *
   * Video frames are stamped with a PTS from the phone's clock. Without this offset that PTS is
   * unusable for latency — it is a reading of a different machine's clock with an arbitrary
   * origin. Estimated from each pong the usual NTP way, assuming the two legs of the round trip
   * are symmetric; on a LAN they are close enough that the error is under a millisecond or two.
   */
  private clockOffsetMs: number | undefined;

  private pingTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private backoffMs = BACKOFF_START_MS;
  private running = false;
  private connecting = false;
  /** A sighting arrived while a round was in flight: dial once more the moment that round fails (B15). */
  private intentDialQueued = false;
  /** When the last sighting-started dial began, for [PAIR_INTENT_MIN_GAP_MS]. */
  private lastIntentDialAt = Number.NEGATIVE_INFINITY;

  /** Non-null while a pairing QR is on screen; consumed by the next successful handshake. */
  /**
   * The pairing secret `K` and its lifetime. Memory only: never logged, persisted, or handed to the
   * renderer (docs/protocol.md → Pairing (version 2) → Lifetime).
   */
  private armedPairing: { secret: string; expiresAt: number; failures: number } | null = null;
  private pairingAttempt: PairingAttempt | null = null;
  /** Frames a peer sent before authentication completed, dropped unread. Published on the log line. */
  private droppedBeforeAuth = 0;

  constructor(
    private readonly identity: Identity,
    /**
     * Read at the moment of each failure, not once: the rename re-pair clears while the app runs,
     * and a refusal after that must get the ordinary sentence.
     */
    private readonly rePairPending: () => boolean = () => false,
    /**
     * What this Mac advertises in `hello.ext`. `MAC_EXT` (share.file 1) unless `shareActivation.ts`
     * has passed every condition for a development version-2 session.
     */
    private readonly advertised: () => Readonly<Record<string, number>> = () => MAC_EXT,
    private readonly options: LinkClientOptions = {},
  ) {
    super();
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  // ---- public API ---------------------------------------------------------------------

  start(): void {
    if (this.running) return;
    this.running = true;
    this.backoffMs = BACKOFF_START_MS;
    void this.attempt();
  }

  stop(reason = 'stopped by user'): void {
    this.running = false;
    this.intentDialQueued = false;
    this.clearTimers();
    this.teardown(reason, true);
    this.setPhase('idle');
  }

  /** Called on wake from sleep and on network changes: retry now instead of waiting out backoff. */
  retryNow(reason: string): void {
    if (!this.running || this.isConnected()) return;
    log.info('link', `Immediate retry: ${reason}`);
    this.clearTimers();
    this.backoffMs = BACKOFF_START_MS;
    void this.attempt();
  }

  /**
   * A phone published this Mac's pairing intent (`watchForPairIntent`): it has scanned the code on screen
   * and is waiting for this Mac to dial. Dial now rather than at the ladder's next step — **through the same
   * `attempt()` and the same candidate order as every other dial**, so this is a discovery hint and never
   * authority: the phone still has to prove the code over the connection (`pair.proof`) before anything is
   * trusted or stored.
   *
   * Unlike [retryNow] it does **not** reset the backoff, and it is bounded three ways so a burst of sightings
   * cannot become a dial storm: nothing while a round is in flight (one dial is queued for the moment that
   * round fails instead), nothing within [PAIR_INTENT_MIN_GAP_MS] of the last sighting-started dial, and
   * nothing unless this Mac would really ask for a code that is still live. Returns what it did, for the log
   * and the tests.
   */
  pairIntentSighted(): 'dialled' | 'queued' | 'ignored' {
    const why = this.intentIneligible();
    if (why) {
      log.info('link', `Pairing intent seen, not dialling: ${why}`);
      return 'ignored';
    }
    if (this.intentDialQueued) return 'ignored';
    if (this.connecting) {
      this.intentDialQueued = true;
      log.info('link', 'Pairing intent seen while a round is in flight — dialling again as soon as it ends');
      return 'queued';
    }
    this.dialForIntent();
    return 'dialled';
  }

  /** Why a sighting may not dial now, or null when it may. Checked on arrival and again before a queued dial. */
  private intentIneligible(): string | null {
    if (!this.running) return 'the link is stopped';
    if (this.isConnected()) return 'already connected';
    if (!this.codeWouldBeAsked()) return 'this Mac remembers a phone, so it asks for no code';
    if (!this.isPairingArmed()) return 'no live pairing code';
    const since = this.now() - this.lastIntentDialAt;
    if (since < PAIR_INTENT_MIN_GAP_MS) return `dialled for a sighting ${Math.round(since / 1000)} s ago`;
    return null;
  }

  private dialForIntent(): void {
    this.lastIntentDialAt = this.now();
    log.info('link', `Dialling now: a phone published this Mac's pairing intent (backoff kept at ${this.backoffMs}ms)`);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    void this.attempt();
  }

  isConnected(): boolean {
    return this.phase === 'connected';
  }

  /** Add to a phone monotonic reading (ms) to get this Mac's `Date.now()`. */
  clockOffset(): number | undefined {
    return this.clockOffsetMs;
  }

  status(): ConnectionStatus {
    return {
      phase: this.phase,
      via: this.via,
      address: this.address,
      deviceName: this.deviceName,
      capabilities: this.session.capabilities,
      unavailable: this.session.unavailable,
      limited: this.session.limited,
      rttMs: this.heartbeat.rttMs,
      missed: this.heartbeat.missed,
      route: this.heartbeat.route ?? undefined,
      // The classified sentence, never the raw text. `lastErrorRaw` carries the original for the
      // debug HUD and the log, which are the only places it belongs.
      lastError: this.lastFailure?.message,
      lastErrorRaw: this.lastFailure?.raw,
      // The kind, for surfaces with no room for the sentence. The status island reads this and
      // never the message — see `ConnectionStatus.lastFailureKind` for why prose cannot go there.
      lastFailureKind: this.lastFailure?.kind,
      // Row 2: the last finished round's diagnosis as two closed facts, for the guided reconnect and
      // the pairing screen's notice. Kept for the next round's length (2.1.2: each failed address used
      // to overwrite it, so the notice blinked out mid-round) and retired with the failure, in [succeeded].
      lastReach: this.lastRoundReach
        ? { kind: this.lastRoundReach.kind, localNetworkSuspected: this.lastRoundReach.localNetworkSuspected }
        : undefined,
      pairing: pairingHealth(store.get('paired') !== null, this.lastFailure, Date.now()),
      paired: store.get('paired') !== null,
      // Pairing v2: a stored phone without `pairing: 2` was paired by the v1 flow and is legacy —
      // shown, never upgraded by an update (docs/protocol.md → Existing pairings).
      pairedLegacy: (() => { const p = store.get('paired'); return p !== null && p.pairing !== 2; })(),
      /*
       * P5. When the token behind the QR currently on screen stops being accepted.
       *
       * `armedPairing` has held this since pairing was written and the renderer was simply never
       * told — `docs/design-departures.md` P5, *"Mac-side only… Expose it on the status payload. No
       * wire change"*.
       *
       * It is the **absolute** instant, not a remaining duration, and that is load-bearing: a
       * duration computed here is a fact about the moment `status()` ran, and the renderer ticks
       * once a second against it. Sending `remainingMs` would leave the screen counting down from a
       * number that stopped being true the moment it crossed the IPC boundary — and the case this
       * whole feature exists for is a Mac that slept, where exactly that gap is hours wide.
       */
      pairingExpiresAt: this.armedPairing?.expiresAt,
    };
  }

  /**
   * Builds the payload for the pairing QR and arms the one-time token.
   *
   * The token is what stops a QR photographed off someone's screen being replayed from a third
   * machine: the phone will only accept it once, from the fingerprint that was in the code.
   *
   * Re-arming keeps the *same* token unless [rotate] is set, and only pushes the expiry out. A
   * user who takes six minutes to pick up their phone would otherwise scan a code whose token
   * this side had already thrown away, and the handshake would die with nothing on screen to
   * explain it. Rotating is the explicit "show a fresh code" action, which invalidates any code
   * already photographed.
   */
  armPairing(localAddress: string, rotate = false): PairingQrPayload {
    const existing = this.isPairingArmed() ? this.armedPairing : null;
    const secret = !rotate && existing ? existing.secret : newSecretHex();
    this.armedPairing = {
      secret,
      expiresAt: this.now() + PAIR_TOKEN_TTL_MS,
      failures: !rotate && existing ? existing.failures : 0,
    };
    return {
      v: PAIRING_VERSION,
      host: localAddress,
      fp: this.identity.fingerprint,
      secret,
      name: this.identity.deviceName,
    };
  }

  /**
   * Whether this Mac's next hello would ask the phone for the pairing code — true only while no phone
   * is stored. The one home of that rule: the handshake reads it to decide whether to send `pair`, and
   * the pairing screen reads it to decide whether a code may be drawn at all (defect 207 — a code drawn
   * beside a stored phone record is answered `TOKEN_MISSING` however it is scanned).
   */
  codeWouldBeAsked(): boolean {
    return !store.get('paired');
  }

  isPairingArmed(): boolean {
    const armed = this.armedPairing;
    return armed !== null && this.now() < armed.expiresAt;
  }

  /**
   * Discards the pairing secret now — a fresh code replaces it through [armPairing], and this covers
   * leaving the pairing screen and Forget. An exchange in flight is torn down without storing anything.
   */
  cancelPairing(reason: string): void {
    if (!this.armedPairing && !this.pairingAttempt) return;
    this.armedPairing = null;
    log.info('pairing', `Pairing code discarded: ${reason}`);
    if (this.pairingAttempt && !this.isConnected()) this.teardown(`pairing cancelled: ${reason}`, true);
  }

  send(type: string, payload: Record<string, unknown> = {}): void {
    this.write({ v: PROTOCOL_MAJOR, id: randomUUID(), type, ts: Date.now(), payload });
  }

  /**
   * Answers a request the **phone** sent, on its envelope `id` — the one place this Mac acks anything
   * (ruling b, 2026-11-13: the phone's image push). Not [send], which mints a fresh id the phone's
   * `PendingReplies` would never match.
   */
  reply(requestId: string, payload: Record<string, unknown> = {}): void {
    this.write({ v: PROTOCOL_MAJOR, id: requestId, type: MessageType.ACK, ts: Date.now(), payload });
  }

  /** The refusal half of [reply]: `code` for the log, `message` is the sentence the phone shows as it came. */
  replyError(requestId: string, code: string, message: string): void {
    this.write({ v: PROTOCOL_MAJOR, id: requestId, type: MessageType.ERROR, ts: Date.now(), payload: { code, message } });
  }

  /** Sends a request and resolves on the matching ack, or rejects on error/timeout. */
  request(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 10_000,
  ): Promise<Envelope> {
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      if (!this.socket || !this.isConnected()) {
        reject(new Error('Not connected to the phone'));
        return;
      }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`${type} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ v: PROTOCOL_MAJOR, id, type, ts: Date.now(), payload });
    });
  }

  /** The session token the video and bulk sockets must present as their first frame. */
  token(): string | null {
    return this.session.sessionToken;
  }

  /**
   * The certificate fingerprint the **live** session's phone presented on the control socket, or null
   * with no session. Camera v1 pins its stream socket to this — the same phone that holds the control
   * session, not merely any phone that accepts the token.
   */
  peerFingerprint(): string | null {
    return this.session.sessionToken ? this.sessionPeer : null;
  }

  /** Set with the session token, cleared with it. Read only through [peerFingerprint]. */
  private sessionPeer: string | null = null;

  /** Extensions negotiated for the current session; `{}` when disconnected or with an old phone. */
  negotiated(): Readonly<Record<string, number>> {
    return this.session.negotiated;
  }

  // ---- connection ---------------------------------------------------------------------

  private async attempt(): Promise<void> {
    if (!this.running || this.connecting || this.isConnected()) return;
    this.connecting = true;
    this.setPhase(this.lastFailure ? 'reconnecting' : 'searching');

    // How each address failed, kept past the loop. The round's summary used to overwrite every
    // per-address reason with one sentence; see `shared/reachDiagnosis.ts`.
    const attempts: ReachAttempt[] = [];

    try {
      for await (const candidate of (this.options.candidates ?? discoverCandidates)()) {
        if (!this.running) return;
        log.info('link', `Trying ${candidate.host}:${candidate.port} (${candidate.via})`);
        const connected = await this.tryCandidate(candidate, attempts);
        if (connected) {
          this.connecting = false;
          this.intentDialQueued = false;
          return;
        }
      }
      const reach = diagnoseReach(attempts);
      log.warn(
        'link',
        `No phone answered — ${reach.tried} address(es) tried, diagnosis ${reach.kind}: ${reachSummary(attempts)}`,
      );
      this.lastRoundReach = reach;
      this.failed('No phone answered on any known address', reach);
    } catch (error) {
      this.failed(String(error));
      log.error('link', 'Discovery failed', error);
    } finally {
      this.connecting = false;
    }

    if (!this.running || this.isConnected()) return;
    if (this.intentDialQueued) {
      this.intentDialQueued = false;
      if (this.intentIneligible() === null) {
        this.dialForIntent();
        return;
      }
    }
    this.scheduleRetry();
  }

  private tryCandidate(candidate: Candidate, attempts: ReachAttempt[] = []): Promise<boolean> {
    return new Promise((resolve) => {
      this.setPhase('connecting');
      const paired = store.get('paired');
      let settled = false;
      let tcpConnected = false;
      const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? HANDSHAKE_TIMEOUT_MS;
      const finish = (ok: boolean, reason?: string, how: { timedOut?: boolean; code?: string | null } = {}) => {
        if (settled) return;
        settled = true;
        if (!ok) {
          attempts.push({
            host: candidate.host,
            via: candidate.via,
            tcpConnected,
            timedOut: how.timedOut === true,
            code: how.code ?? null,
          });
          // Every failed candidate says why. Without this a refused handshake looks identical to
          // a phone that is simply not there, which is exactly the case that wastes an evening.
          if (reason) {
            this.failed(reason);
          }
          log.warn('link', `${candidate.host} failed: ${reason ?? 'unknown reason'}`);
          socket.destroy();
        }
        resolve(ok);
      };

      const socket = tlsConnect({
        host: candidate.host,
        port: candidate.port,
        cert: this.identity.certPem,
        key: this.identity.keyPem,
        minVersion: 'TLSv1.3',
        // There is no CA in this system. Verification is our own fingerprint pinning below —
        // handing this to the public CA set would reject every legitimate peer we have.
        rejectUnauthorized: false,
        timeout: CANDIDATE_TIMEOUT_MS,
      });

      socket.setTimeout(CANDIDATE_TIMEOUT_MS, () =>
        finish(
          false,
          tcpConnected
            ? `${candidate.host} timed out during the TLS handshake (${handshakeTimeoutMs}ms after TCP connected)`
            : `${candidate.host} timed out`,
          { timedOut: true },
        ),
      );

      // TCP is up: the address is right and the network lets us through. What remains is the phone's
      // half of the handshake, which gets its own, longer clock — see HANDSHAKE_TIMEOUT_MS.
      socket.once('connect', () => {
        tcpConnected = true;
        socket.setTimeout(handshakeTimeoutMs);
      });

      socket.once('error', (error) =>
        finish(false, `${candidate.host}: ${error.message}`, { code: (error as NodeJS.ErrnoException).code ?? null }),
      );

      socket.once('secureConnect', () => {
        socket.setTimeout(0);
        const peer = socket.getPeerX509Certificate?.();
        const der = peer?.raw ?? Buffer.alloc(0);
        if (der.length === 0) {
          finish(false, 'Phone presented no certificate');
          return;
        }
        const fingerprint = fingerprintOfDer(der);

        if (paired) {
          if (normalizeFingerprint(paired.fingerprint) !== normalizeFingerprint(fingerprint)) {
            // Either a different phone answered on this address, or something is intercepting.
            // Neither is a case to retry through: say so and stop.
            finish(
              false,
              `${candidate.host} is not the paired phone (certificate mismatch) — forget the device and re-pair if you reinstalled the app`,
            );
            return;
          }
        } else if (!this.isPairingArmed()) {
          finish(false, 'Not paired yet — show the pairing QR code and scan it with the phone');
          return;
        }
        // Unpaired and armed: this peer is NOT trusted yet. It becomes trusted only if it proves the
        // pairing code over this very connection (pair.proof), and nothing it sends before then is used.

        this.adopt(socket, candidate, fingerprint, () => finish(true), (reason) => finish(false, reason));
      });
    });
  }

  /** Wires up an authenticated socket and runs the hello handshake. */
  private adopt(
    socket: TLSSocket,
    candidate: Candidate,
    peerFingerprint: string,
    onReady: () => void,
    onFail: (reason: string) => void,
  ): void {
    this.socket = socket;
    this.address = candidate.host;
    this.via = candidate.via;
    this.setPhase('handshaking');

    const reader = new FrameReader(
      (frame) => this.onFrame(frame, peerFingerprint, onReady),
      (message) => {
        log.error('link', `Protocol error: ${message}`);
        this.teardown(`protocol error: ${message}`);
      },
      MAX_CONTROL_FRAME,
    );
    this.reader = reader;

    socket.setNoDelay(true);
    socket.on('data', (chunk: Buffer) => reader.push(chunk));
    socket.on('close', () => {
      if (this.socket === socket) {
        this.teardown(this.lastFailure?.raw ?? 'phone closed the connection');
        if (this.running) this.scheduleRetry();
      }
    });
    socket.on('error', (error) => {
      this.failed(error.message);
      log.warn('link', `Socket error: ${error.message}`);
    });

    const hello: Record<string, unknown> = {
      protocolVersion: PROTOCOL_MAJOR,
      appVersion: process.env.npm_package_version ?? '2.1.2',
      deviceName: this.identity.deviceName,
      fingerprint: this.identity.fingerprint,
    };
    const helloId = randomUUID();
    const pairingNow = this.codeWouldBeAsked() && this.isPairingArmed();
    if (pairingNow) {
      // Pairing v2: a fresh nonce and nothing derived from the secret. The raw secret is never sent.
      const macNonce = newNonceHex();
      this.pairingAttempt = {
        helloId,
        secret: this.armedPairing!.secret,
        macNonce,
        peerFingerprint,
        host: candidate.host,
        verified: false,
      };
      hello.pair = { v: PAIRING_VERSION, nonce: macNonce };
    } else {
      this.pairingAttempt = null;
    }
    // docs/protocol.md → Extensions. Optional: an old phone reads hello fields by key and never
    // sees it. `shareOmitExt` (debug only) leaves it out so this Mac is an old peer on purpose.
    if (!debugSwitches().shareOmitExt) hello.ext = { ...this.advertised() };

    const timer = setTimeout(() => {
      this.pending.delete(helloId);
      onFail('Handshake timed out');
    }, 10_000);
    this.pending.set(helloId, {
      resolve: () => clearTimeout(timer),
      reject: (error) => {
        clearTimeout(timer);
        onFail(error.message);
      },
      timer,
    });
    this.write({ v: PROTOCOL_MAJOR, id: helloId, type: MessageType.HELLO, ts: Date.now(), payload: hello });
  }

  private onFrame(frame: Buffer, peerFingerprint: string, onReady: () => void): void {
    let envelope: Envelope;
    try {
      envelope = JSON.parse(frame.toString('utf8')) as Envelope;
    } catch (error) {
      log.error('link', `Undecodable frame: ${String(error)}`);
      this.teardown('undecodable frame');
      return;
    }

    // Before authentication completes only the handshake's own replies are read. An unpinned peer
    // (pairing) or a pinned one that has not answered hello yet can inject nothing into the features.
    if (!this.isConnected()) {
      const handshake =
        envelope.type === MessageType.HELLO_ACK ||
        envelope.type === MessageType.PAIR_PROOF ||
        envelope.type === MessageType.PAIR_REJECTED ||
        envelope.type === MessageType.ERROR ||
        envelope.type === MessageType.PONG;
      if (!handshake) {
        this.droppedBeforeAuth += 1;
        log.warn('link', `Dropped a ${String(envelope.type).slice(0, 40)} before authentication — ${this.droppedBeforeAuth} dropped since launch`);
        return;
      }
    }

    switch (envelope.type) {
      case MessageType.PAIR_PROOF:
        this.onPairProof(envelope);
        return;
      case MessageType.PAIR_REJECTED: {
        /*
         * F7. The phone refused the pair token and is about to close.
         *
         * Reachable only once TLS succeeded, which means the certificate was already pinned — a Mac
         * that is not paired at all fails in the handshake with no channel to be told anything on,
         * and the phone shows that case on its own screen. The two are different failures and this
         * one must not be made to stand for both.
         *
         * **Not a reason to stop retrying**, per docs/protocol.md: the user's next action is to scan
         * the fresh code, and the discovery loop has to be running when they do. So this emits and
         * falls through to the ordinary close — it does not touch the backoff.
         */
        const rejection = envelope.payload as unknown as PairRejected;
        log.warn(
          'pairing',
          `The phone refused this pairing: ${rejection.reason} — ${rejection.message ?? 'no sentence sent'}`,
        );
        this.emit('pair-rejected', rejection);
        return;
      }
      case MessageType.HELLO_ACK:
        this.onHelloAck(envelope as unknown as Envelope<HelloAckPayload>, peerFingerprint, onReady);
        return;
      case MessageType.PONG: {
        this.heartbeat.answered();
        const pending = this.pending.get(envelope.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(envelope.id);
          pending.resolve(envelope);
        }
        return;
      }
      case MessageType.CAPABILITIES_CHANGED:
        {
          const payload = envelope.payload as {
            capabilities?: string[];
            unavailable?: UnavailableCapability[];
            limited?: LimitedCapability[];
          };
          this.session.capabilities = payload.capabilities ?? [];
          this.session.unavailable = payload.unavailable ?? [];
          this.session.limited = payload.limited ?? [];
        }
        // Both halves, on one line. A list of what is on says nothing about the size of what is
        // off, and the reasons are the whole point of sending them — see the log rule in
        // CLAUDE.md.
        log.info(
          'link',
          `Capabilities changed: ${this.session.capabilities.join(', ') || 'none'} ` +
            `(${this.session.unavailable.length} unavailable` +
            `${this.session.unavailable.length > 0 ? ': ' + this.session.unavailable.map((u) => `${u.name} — ${u.reason}`).join('; ') : ''}; ` +
            `${this.session.limited.length} limited` +
            `${this.session.limited.length > 0 ? ': ' + this.session.limited.map((u) => `${u.name} — ${u.reason}`).join('; ') : ''})`,
        );
        this.emitStatus();
        return;
      case MessageType.ACK:
      case MessageType.ERROR: {
        const pending = this.pending.get(envelope.id);
        if (pending) {
          clearTimeout(pending.timer);
          this.pending.delete(envelope.id);
          if (envelope.type === MessageType.ERROR) {
            const payload = envelope.payload as unknown as ErrorPayload;
            // The message keeps its `CODE: sentence` shape because that is what the logs read.
            // The phone's own words are attached separately, for whatever is going to put them
            // in front of a person — see PhoneRequestError.
            const failure: PhoneRequestError = new Error(`${payload.code}: ${payload.message}`);
            failure.code = payload.code;
            failure.phoneMessage = payload.message;
            failure.fixHint = payload.fixHint;
            pending.reject(failure);
          } else {
            pending.resolve(envelope);
          }
          return;
        }
        // An error with no request waiting on it is still worth surfacing — it is how the phone
        // reports SECURE_SURFACE and permission revocations mid-session.
        if (envelope.type === MessageType.ERROR) this.emit('phone-error', envelope.payload);
        return;
      }
      default:
        // Defect 248: where a phone's `mirror.state` reaches this Mac, before any handler. Beside the
        // handler's own *Phone mirror state* line, it tells a frame that never arrived from one that
        // arrived and was not handled.
        if (envelope.type === MessageType.MIRROR_STATE) {
          this.mirrorStatesReceived += 1;
          const state = (envelope.payload as { state?: unknown } | undefined)?.state;
          log.info('link', `mirror.state ${typeof state === 'string' ? state : 'without a state'} received — ${this.mirrorStatesReceived} this run`);
        }
        this.emit('message', envelope);
    }
  }

  private onHelloAck(
    envelope: Envelope<HelloAckPayload>,
    peerFingerprint: string,
    onReady: () => void,
  ): void {
    // Pairing v2: while pairing, a hello.ack is accepted only after this connection's pair.proof
    // verified. A peer that skips the proof — the downgrade the v1 flow allowed — is refused and
    // nothing is stored. Checked before the pending hello is settled, so the
    // teardown below rejects it and the discovery loop moves on to the next candidate.
    const attempt = this.pairingAttempt;
    if (attempt && (!attempt.verified || envelope.id !== attempt.helloId)) {
      this.pairingFailed(attempt, 'it answered without proving the pairing code');
      return;
    }

    const pending = this.pending.get(envelope.id);
    if (pending) {
      clearTimeout(pending.timer);
      this.pending.delete(envelope.id);
    }

    const payload = envelope.payload;
    if (payload.protocolVersion !== PROTOCOL_MAJOR) {
      const message = `Phone speaks protocol v${payload.protocolVersion}, this Mac speaks v${PROTOCOL_MAJOR}. Update the older app.`;
      this.failed(message);
      log.error('link', message);
      this.teardown(message);
      return;
    }

    this.session.sessionToken = payload.sessionToken;
    this.sessionPeer = peerFingerprint;
    this.deviceName = payload.deviceName;
    this.session.capabilities = payload.capabilities ?? [];
    this.session.unavailable = payload.unavailable ?? [];
    this.session.limited = payload.limited ?? [];
    // Rules 1-4: an old phone sends no `ext`, which parses to {} and negotiates nothing. What this
    // Mac advertised is what it sent: nothing, under the debug `shareOmitExt`.
    const advertised = debugSwitches().shareOmitExt ? {} : this.advertised();
    const phoneExt = parseExt((payload as { ext?: unknown }).ext);
    this.session.negotiated = negotiateAll(advertised, phoneExt);
    log.info(
      'link',
      `ext: phone advertises ${JSON.stringify(phoneExt)}; negotiated ${JSON.stringify(this.session.negotiated)}`,
    );
    // A second line rather than a longer first one: the 3e runbook quotes the line above byte for byte.
    // This one says what this Mac advertised, so a development share.file 3 is visible on every handshake.
    log.info('link', `ext: this Mac advertised ${JSON.stringify(advertised)}`);
    this.heartbeat.reset();
    this.backoffMs = BACKOFF_START_MS;
    // The handshake completed, so whatever failed before it is over. See [lastFailure] for what
    // this line's absence cost — it is the reason there is one field here instead of two.
    this.succeeded();

    // Pairing v2: trust is stored only here, only for the certificate this connection presented, and
    // only when this connection's pair.proof verified (checked at the top of this function).
    if (!store.get('paired') && attempt?.verified) {
      store.set('paired', {
        deviceId: payload.deviceId,
        deviceName: payload.deviceName,
        fingerprint: peerFingerprint,
        pairedAt: Date.now(),
        pairing: PAIRING_VERSION,
      });
      log.info('link', `Paired with ${payload.deviceName} (${peerFingerprint.slice(0, 23)}…) — pairing v2, both sides proved the code`);
      this.armedPairing = null;
      // DEC-02 A (docs/protocol.md → The echo → The connect that completes pairing). Emitted here, on
      // this connect only and synchronously BEFORE `setPhase('connected')` below, so a listener runs
      // before the first `connected` status and before any clipboard poll on this connection. A
      // reconnect never reaches this branch: `paired` is already stored.
      this.emit(PAIRED_THIS_CONNECT_EVENT);
    }
    this.pairingAttempt = null;
    const stored = store.get('paired');
    log.info('link', `pairing: ${stored?.pairing === PAIRING_VERSION ? 'v2' : 'legacy (v1, not authenticated) — forget and pair again to verify'}`);

    if (this.address) store.set('lastAddress', this.address);
    if (this.via) store.set('lastDiscoveryVia', this.via);

    this.setPhase('connected');
    this.startHeartbeat();
    void this.readRoute();
    onReady();
    log.info('link', `Connected to ${payload.deviceName} at ${this.address} via ${this.via}`);
    // What the phone actually promised. Without this the only way to answer "why is that pane
    // still grey" is to read the phone's log over adb, which is exactly the question the
    // capability contract makes worth asking.
    log.info(
      'link',
      `Phone advertises: ${this.session.capabilities.length > 0 ? this.session.capabilities.join(', ') : 'nothing'}`,
    );
  }

  /**
   * `pair.proof` — the phone's proof that it scanned this code, over this connection's certificates
   * and nonces. Verified in constant time; only then does this Mac send its own proof.
   */
  private onPairProof(envelope: Envelope): void {
    const attempt = this.pairingAttempt;
    if (!attempt || attempt.verified || envelope.id !== attempt.helloId) {
      if (attempt) this.pairingFailed(attempt, 'it sent a pairing proof out of turn');
      else this.teardown('protocol error: pair.proof with no pairing in progress');
      return;
    }
    const armed = this.armedPairing;
    if (!armed || this.now() >= armed.expiresAt || armed.secret !== attempt.secret) {
      // The code was rotated, cancelled or expired under this exchange: nothing from it may be trusted.
      this.teardown('pairing code no longer current');
      return;
    }
    const p = (envelope.payload ?? {}) as { v?: unknown; nonce?: unknown; proof?: unknown };
    const transcript = {
      macFingerprint: this.identity.fingerprint,
      phoneFingerprint: attempt.peerFingerprint,
      macNonce: attempt.macNonce,
      phoneNonce: typeof p.nonce === 'string' ? p.nonce : '',
    };
    if (p.v !== PAIRING_VERSION || !isHex64(p.nonce) || !verifyProof(attempt.secret, 'phone', transcript, p.proof)) {
      this.pairingFailed(attempt, 'it could not prove it scanned this code');
      return;
    }
    attempt.verified = true;
    log.info('pairing', `${attempt.host} proved the pairing code — sending this Mac's proof`);
    this.write({
      v: PROTOCOL_MAJOR,
      id: attempt.helloId,
      type: MessageType.PAIR_CONFIRM,
      ts: Date.now(),
      payload: { v: PAIRING_VERSION, proof: pairingProof(attempt.secret, 'mac', transcript) },
    });
  }

  /**
   * A peer failed the pairing exchange. The secret is **kept** (an impostor answering first must not
   * burn the code for the real phone) unless this was the [PAIR_MAX_FAILURES]th failure.
   */
  private pairingFailed(attempt: PairingAttempt, why: string): void {
    const armed = this.armedPairing;
    let tally = '';
    if (armed && armed.secret === attempt.secret) {
      armed.failures += 1;
      tally = `${armed.failures} of ${PAIR_MAX_FAILURES} failed`;
      if (armed.failures >= PAIR_MAX_FAILURES) {
        this.armedPairing = null;
        tally += ' — code retired';
      }
    }
    log.warn('pairing', `A device at ${attempt.host} was not trusted: ${why}${tally ? ` (${tally})` : ''}`);
    this.emit('pair-proof-failed', { host: attempt.host, retired: this.armedPairing === null });
    this.pairingAttempt = null;
    this.teardown(`pairing: a device at ${attempt.host} ${why}`);
  }

  // ---- heartbeat and retries ----------------------------------------------------------

  private startHeartbeat(): void {
    this.clearPing();
    this.pingTimer = setInterval(() => {
      if (!this.isConnected()) return;
      const beat = this.heartbeat.tick(MISSED_PONGS_BEFORE_DEAD);
      if (beat.dead) {
        const reason = `no pong in ${(PING_INTERVAL_MS * MISSED_PONGS_BEFORE_DEAD) / 1000}s`;
        log.warn('link', `Heartbeat lost: ${reason}`);
        this.failed(reason);
        this.teardown(reason);
        if (this.running) this.scheduleRetry();
        return;
      }
      // An unanswered ping is a change in the link's health with no pong to announce it.
      if (beat.changed) {
        log.warn('link', `Heartbeat: ${this.heartbeat.missed} ping(s) unanswered`);
        this.emitStatus();
      }
      const sentAt = Date.now();
      this.request(MessageType.PING, beat.payload, PING_INTERVAL_MS * MISSED_PONGS_BEFORE_DEAD)
        .then((pong) => {
          const receivedAt = Date.now();
          const rttMs = receivedAt - sentAt;
          this.heartbeat.measured(rttMs);
          this.updateClockOffset(pong, receivedAt, rttMs);
          // Roadmap row 1: each round trip, once, for the session link history. Emitted before the
          // status so a history read on that status already holds this reading. `status` is not
          // used for this — it repeats the last `rttMs` on every other tick, and would double-count.
          this.emit('rtt', rttMs);
          this.emitStatus();
        })
        .catch(() => {
          /* counted by the heartbeat's own tally */
        });
    }, PING_INTERVAL_MS);
  }

  /**
   * How this Mac reaches the phone, read once per session from the routing table. The route cannot
   * change under a live session: a Mac that changes network loses the socket and reads it again.
   */
  private async readRoute(): Promise<void> {
    const address = this.address;
    const gateway = await defaultGateway();
    if (!this.isConnected() || this.address !== address) return;
    this.heartbeat.route = linkRouteOf({ address, gateway, via: this.via });
    log.info('link', `route: ${this.heartbeat.route ?? 'unknown'} (phone ${address}, default gateway ${gateway ?? 'none'})`);
    this.emitStatus();
  }

  /**
   * One NTP-style offset sample per pong, smoothed.
   *
   * The phone stamped `monoUs` somewhere inside the round trip; the best estimate of when is half
   * an RTT before the pong landed. Smoothing matters because a single sample inherits whatever
   * scheduling delay that one packet met, and a jittery offset would show up as latency that
   * swings by tens of milliseconds while nothing about the link has changed. A fast-moving
   * average over the 5-second heartbeat settles within about three samples.
   */
  private updateClockOffset(pong: Envelope, receivedAt: number, rttMs: number): void {
    const monoUs = (pong.payload as { monoUs?: number } | undefined)?.monoUs;
    if (typeof monoUs !== 'number' || monoUs <= 0) return;
    const sample = receivedAt - rttMs / 2 - monoUs / 1000;
    this.clockOffsetMs =
      this.clockOffsetMs === undefined ? sample : this.clockOffsetMs * 0.7 + sample * 0.3;
  }

  private scheduleRetry(): void {
    if (!this.running || this.retryTimer) return;
    const delay = this.backoffMs;
    this.backoffMs = Math.min(this.backoffMs * 2, BACKOFF_MAX_MS);
    this.setPhase('reconnecting', delay);
    log.info('link', `Retrying in ${delay}ms`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.attempt();
    }, delay);
  }

  private clearPing(): void {
    if (this.pingTimer) clearInterval(this.pingTimer);
    this.pingTimer = null;
  }

  private clearTimers(): void {
    this.clearPing();
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private teardown(reason: string, byThisMac = false): void {
    this.clearPing();
    for (const [, pending] of this.pending) {
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
    this.pending.clear();
    // Which session is ending, read before it is cleared: work that claimed a socket with this token
    // (a bulk pull) stops on it, and a replacement session's work carries a different token (defect 157).
    const endedToken = this.session.sessionToken;
    // One assignment, so a session-scoped fact added later cannot be left behind the way the
    // capability list was (defect 25) — the claim must not outlive the connection that made it.
    this.session = clearedSession();
    this.sessionPeer = null;
    this.pairingAttempt = null;
    this.reader?.reset();
    const socket = this.socket;
    this.socket = null;
    if (socket) {
      socket.removeAllListeners('close');
      socket.destroy();
    }
    if (endedToken) this.emit(SESSION_ENDED_EVENT, { token: endedToken, reason, byThisMac } satisfies SessionEnded);
    if (this.phase === 'connected' || this.phase === 'handshaking') {
      log.info('link', `Disconnected: ${reason}${byThisMac ? ' (chosen on this Mac, not a failure)' : ''}`);
      // A stop chosen here — Disconnect, Quit, Forget, a cancelled pairing — is not a failure, and
      // recording it as one put "The connection to your phone failed" under the menu bar's
      // Disconnected (defect 242). Every end this Mac did not choose still goes through `failed`.
      if (!byThisMac) this.failed(reason);
      this.setPhase(this.running ? 'reconnecting' : 'idle');
    }
  }

  private write(envelope: Envelope): void {
    const socket = this.socket;
    if (!socket || socket.destroyed) return;
    // The cap is named rather than defaulted: this channel reads at MAX_CONTROL_FRAME, and a
    // write side silently defaulting to MAX_FRAME would refuse frames the phone would happily
    // have accepted. A write cap that disagrees with its own read cap is the bug the write side
    // is there to catch.
    writeFrame(socket, Buffer.from(JSON.stringify(envelope), 'utf8'), MAX_CONTROL_FRAME);
  }

  private setPhase(phase: ConnectionStatus['phase'], nextRetryInMs?: number): void {
    this.phase = phase;
    this.emitStatus(nextRetryInMs);
  }

  private emitStatus(nextRetryInMs?: number): void {
    this.emit('status', { ...this.status(), nextRetryInMs });
  }
}
