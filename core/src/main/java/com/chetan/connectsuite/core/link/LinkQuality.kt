package com.chetan.connectsuite.core.link

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.longOrNull

/**
 * Link health and the route, as `docs/protocol.md` → Heartbeat states them. The phone's spelling of
 * the same table the Mac reads in `desktop/src/shared/linkQuality.ts`.
 *
 * The phone times no pings of its own. Everything here is the **Mac's** reading, handed over on
 * each `ping`, and it is kept only as long as the heartbeat that carried it.
 */
enum class LinkQuality(val label: String) {
    OPTIMAL("Optimal"),
    GOOD("Good"),
    HIGH("High latency"),
    UNSTABLE("Unstable");

    companion object {
        /** Below this the link is [OPTIMAL]. Exactly this value is [GOOD]. */
        const val OPTIMAL_BELOW_MS = 15

        /** Above this the link is [HIGH]. Exactly this value is [GOOD]. */
        const val HIGH_ABOVE_MS = 60

        /** This many unanswered heartbeats, or more, is [UNSTABLE]. One fewer is [HIGH]. */
        const val UNSTABLE_AT_MISSED = 2

        /**
         * The health of a link, or null when none may be drawn. Read top to bottom, first match
         * wins — the contract's order: not live; `missed` ≥ 2; `missed` = 1; no latency yet; then
         * the latency decides.
         */
        fun of(live: Boolean, missed: Int, rttMs: Int?): LinkQuality? {
            if (!live) return null
            if (missed >= UNSTABLE_AT_MISSED) return UNSTABLE
            if (missed >= 1) return HIGH
            if (rttMs == null) return null
            if (rttMs > HIGH_ABOVE_MS) return HIGH
            return if (rttMs < OPTIMAL_BELOW_MS) OPTIMAL else GOOD
        }
    }
}

/** How the Mac reaches this phone: the closed set a `ping` may carry in `route`. */
enum class MacRoute(val wire: String, val label: String) {
    GATEWAY("gateway", "Phone hotspot"),
    LAN("lan", "Local network"),
    TAILSCALE("tailscale", "Tailscale");

    companion object {
        /** Null for anything outside the set: an unknown route draws no badge, never a default one. */
        fun fromWire(value: String?): MacRoute? = entries.firstOrNull { it.wire == value }
    }
}

/** One `ping`'s payload, and when it arrived. */
data class MacLinkReading(
    val rttMs: Int?,
    val missed: Int,
    val route: MacRoute?,
    val receivedAtMillis: Long,
    /**
     * The ping carried a `route` this phone does not know. Different from carrying none: a Mac that
     * names a route this build has never heard of has said something, and a default chip would
     * contradict it.
     */
    val routeUnrecognised: Boolean = false,
) {
    /** False once two heartbeat intervals have passed with no newer ping. */
    fun isFresh(nowMillis: Long): Boolean = nowMillis - receivedAtMillis < EXPIRES_AFTER_MS

    companion object {
        /** Two heartbeat intervals. After this the figure describes a link nobody is measuring. */
        const val EXPIRES_AFTER_MS = 10_000L

        /**
         * Reads a `ping` payload. Every field is optional and an empty payload is valid — it is what
         * a Mac older than these fields sends — so nothing here throws: a field that is absent or
         * not what the contract says is treated as absent.
         */
        fun fromPing(payload: JsonObject, nowMillis: Long): MacLinkReading = MacLinkReading(
            rttMs = wholeNumber(payload, "rttMs"),
            missed = wholeNumber(payload, "missed") ?: 0,
            route = MacRoute.fromWire((payload["route"] as? JsonPrimitive)?.takeIf { it.isString }?.content),
            receivedAtMillis = nowMillis,
            routeUnrecognised = payload["route"].let { it != null && it !is kotlinx.serialization.json.JsonNull } &&
                MacRoute.fromWire((payload["route"] as? JsonPrimitive)?.takeIf { it.isString }?.content) == null,
        )

        /** A JSON number that is a non-negative integer, or null. A quoted "12" is not a number. */
        private fun wholeNumber(payload: JsonObject, key: String): Int? {
            val primitive = payload[key] as? JsonPrimitive ?: return null
            if (primitive.isString) return null
            val value = primitive.longOrNull ?: return null
            return value.takeIf { it in 0..Int.MAX_VALUE }?.toInt()
        }
    }
}

/**
 * What a screen may draw about the Mac link right now: the health, the latency behind it, and the
 * route. All three are null unless a Mac is connected **and** its last ping is fresh.
 */
data class MacLinkHealth(
    val quality: LinkQuality?,
    val rttMs: Int?,
    val route: MacRoute?,
    /** Heartbeats the Mac reports unanswered. Zero when there is no reading. */
    val missed: Int = 0,
    /** The Mac named a route this phone does not know: no route chip of any kind is drawn. */
    val routeUnrecognised: Boolean = false,
) {
    /**
     * The route chip's text, or null for no chip.
     *
     * A route the Mac named is drawn by its name. A route it named that this phone does not know is
     * no chip. Otherwise — a Mac that named none, a reading gone stale, or no Mac at all — the chip
     * is the standing *Local network*, which is how every route but Tailscale is carried and was
     * on this screen before the Mac could say more.
     */
    val routeChip: String?
        get() = when {
            route != null -> route.label
            routeUnrecognised -> null
            else -> MacRoute.LAN.label
        }

    companion object {
        val NONE = MacLinkHealth(quality = null, rttMs = null, route = null)

        fun of(link: LinkState, nowMillis: Long): MacLinkHealth {
            val reading = link.macReading ?: return NONE
            if (!link.isConnected || !reading.isFresh(nowMillis)) return NONE
            return MacLinkHealth(
                quality = LinkQuality.of(live = true, missed = reading.missed, rttMs = reading.rttMs),
                rttMs = reading.rttMs,
                route = reading.route,
                missed = reading.missed,
                routeUnrecognised = reading.routeUnrecognised,
            )
        }
    }
}
