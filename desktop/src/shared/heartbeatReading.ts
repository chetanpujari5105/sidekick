/**
 * What the heartbeat currently knows about the link: the last round trip, how many pings are going
 * unanswered, and the route — and the `ping` payload that hands those to the phone
 * (`docs/protocol.md` → Heartbeat → *What `ping` carries*).
 *
 * It is a class of its own because the counting is a state machine and `link.ts` needs a socket to
 * exist. Every write the heartbeat makes is a method here, so a test reaches the transitions and
 * not only the rule that reads them.
 */
// eslint-disable-next-line @typescript-eslint/no-var-requires
const quality = require('./linkQuality') as {
  pingPayload: (reading: { rttMs?: number; missed: number; route?: string | null }) => Record<string, unknown>;
};

export type LinkRoute = 'gateway' | 'lan' | 'tailscale';

export class HeartbeatReading {
  /** The most recent measured round trip in this session. */
  rttMs: number | undefined;
  /** Pings sent a full interval ago or more that are still unanswered. `0` on a healthy link. */
  missed = 0;
  route: LinkRoute | null = null;
  /** Pings sent and not yet answered, the one in flight included. */
  private outstanding = 0;

  /** A new session: nothing measured, nothing missed, no route read yet. */
  reset(): void {
    this.rttMs = undefined;
    this.missed = 0;
    this.route = null;
    this.outstanding = 0;
  }

  /**
   * The heartbeat timer fired. Says whether the link is dead — `deadAfter` pings in a row went
   * unanswered — and otherwise counts the ping about to be sent and returns its payload.
   *
   * `missed` is what was outstanding **before** this ping: the one in flight is not late yet.
   */
  tick(deadAfter: number): { dead: true } | { dead: false; payload: Record<string, unknown>; changed: boolean } {
    if (this.outstanding >= deadAfter) return { dead: true };
    const changed = this.missed !== this.outstanding;
    this.missed = this.outstanding;
    this.outstanding += 1;
    return { dead: false, payload: quality.pingPayload({ rttMs: this.rttMs, missed: this.missed, route: this.route }), changed };
  }

  /** A pong arrived, for any ping: the phone is answering. */
  answered(): void {
    this.outstanding = 0;
    this.missed = 0;
  }

  /** The round trip of the ping that pong answered. */
  measured(rttMs: number): void {
    this.rttMs = rttMs;
  }
}
