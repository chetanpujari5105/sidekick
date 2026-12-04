/**
 * Link health and the route, as `docs/protocol.md` → Heartbeat states them.
 *
 * One function for the four health states, called by everything on this Mac that draws one, and
 * mirrored on the phone by `LinkQuality.kt` from the same table. The contract owns the rule; this
 * file is its Mac spelling.
 *
 * Script-safe: the renderer loads it as a classic `<script>`, so there is no `export` here. The
 * declarations reach the page as globals and reach tests and the main process through
 * `module.exports` at the bottom.
 */

type LinkQuality = 'optimal' | 'good' | 'high' | 'unstable';

/** The closed set a `ping` may carry in `route`. */
type LinkRoute = 'gateway' | 'lan' | 'tailscale';

/** Below this the link is `optimal`. Exactly this value is `good`. */
const OPTIMAL_BELOW_MS = 15;
/** Above this the link is `high`. Exactly this value is `good`. */
const HIGH_ABOVE_MS = 60;
/** This many unanswered heartbeats, or more, is `unstable`. One fewer is `high`. */
const UNSTABLE_AT_MISSED = 2;

/**
 * The health of a link, or `null` when none may be drawn.
 *
 * Read top to bottom, first match wins — the same order as the contract's table:
 * not live → none; `missed` ≥ 2 → unstable; `missed` = 1 → high; no latency yet → none; then the
 * latency decides.
 */
function linkQualityOf(reading: { live: boolean; missed?: number; rttMs?: number }): LinkQuality | null {
  if (!reading.live) return null;
  const missed = reading.missed ?? 0;
  if (missed >= UNSTABLE_AT_MISSED) return 'unstable';
  if (missed >= 1) return 'high';
  if (reading.rttMs === undefined) return null;
  if (reading.rttMs > HIGH_ABOVE_MS) return 'high';
  return reading.rttMs < OPTIMAL_BELOW_MS ? 'optimal' : 'good';
}

/** The word for a health state. `optimal` and `good` are both green and are told apart here. */
function linkQualityLabel(quality: LinkQuality): string {
  switch (quality) {
    case 'optimal':
      return 'Optimal';
    case 'good':
      return 'Good';
    case 'high':
      return 'High latency';
    case 'unstable':
      return 'Unstable';
  }
}

/** Tailscale hands out addresses in 100.64.0.0/10 (CGNAT space). */
function isTailscaleAddress(address: string): boolean {
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1]! >= 64 && parts[1]! <= 127;
}

/**
 * How this Mac reaches the phone, from the Mac's own routing facts.
 *
 * `gateway` is a comparison, not a guess: the phone's address *is* this Mac's default gateway, so
 * the phone is providing the network. Without an address there is no route to name.
 */
function linkRouteOf(facts: {
  address: string | undefined;
  /** This Mac's default gateway, or `null` when there is no default route. */
  gateway: string | null;
  /** Which discovery rung found the phone. Only `tailscale` is read. */
  via?: string;
}): LinkRoute | null {
  if (!facts.address) return null;
  if (facts.via === 'tailscale' || isTailscaleAddress(facts.address)) return 'tailscale';
  if (facts.gateway !== null && facts.gateway === facts.address) return 'gateway';
  return 'lan';
}

/** What a screen calls a route. An unknown value has no name and draws no badge. */
function linkRouteLabel(route: string | null | undefined): string | null {
  switch (route) {
    case 'gateway':
      return 'Phone hotspot';
    case 'lan':
      return 'Local network';
    case 'tailscale':
      return 'Tailscale';
    default:
      return null;
  }
}

/**
 * The `ping` payload. Fields with nothing to say are left out, so a session's first ping is the
 * empty payload every older Mac sends.
 */
function pingPayload(reading: { rttMs?: number; missed: number; route?: LinkRoute | null }): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (reading.rttMs !== undefined) payload.rttMs = Math.max(0, Math.round(reading.rttMs));
  if (reading.rttMs !== undefined || reading.missed > 0) payload.missed = reading.missed;
  if (reading.route) payload.route = reading.route;
  return payload;
}

{
  const g = globalThis as Record<string, unknown>;
  g.linkQualityOf = linkQualityOf;
  g.linkQualityLabel = linkQualityLabel;
  g.linkRouteOf = linkRouteOf;
  g.linkRouteLabel = linkRouteLabel;
}

if (typeof module !== 'undefined') {
  module.exports = { linkQualityOf, linkQualityLabel, linkRouteOf, linkRouteLabel, isTailscaleAddress, pingPayload };
}
