package com.chetan.connectsuite.core.ui.components

import com.chetan.connectsuite.core.link.LinkQuality
import com.chetan.connectsuite.core.link.MacLinkHealth
import com.chetan.connectsuite.core.link.MacRoute
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Test

/**
 * The pill's words and colour for every health state. The health values are built with
 * [LinkQuality.of] — the production rule — so the pill is checked against what the rule yields at
 * each boundary rather than against a state named by hand. Not reached: the composable.
 */
class LinkHealthPillModelTest {

    private fun health(rttMs: Int?, missed: Int = 0) = MacLinkHealth(
        quality = LinkQuality.of(live = true, missed = missed, rttMs = rttMs),
        rttMs = rttMs,
        route = MacRoute.LAN,
        missed = missed,
    )

    private fun pill(rttMs: Int?, missed: Int = 0) =
        LinkHealthPillModel.of(connected = true, health = health(rttMs, missed), offlineText = "Offline")

    @Test
    fun `optimal and good are the connected pill with the latency`() {
        assertEquals(LinkHealthPillModel.Pill("Connected · 14 ms", StatusKind.Connected), pill(14))
        assertEquals(LinkHealthPillModel.Pill("Connected · 15 ms", StatusKind.Connected), pill(15))
        assertEquals(LinkHealthPillModel.Pill("Connected · 60 ms", StatusKind.Connected), pill(60))
    }

    @Test
    fun `high latency is amber and carries the figure`() {
        assertEquals(LinkHealthPillModel.Pill("High latency · 61 ms", StatusKind.Warning), pill(61))
    }

    @Test
    fun `one missed heartbeat is amber without the latency from before the silence`() {
        assertEquals(LinkHealthPillModel.Pill("High latency", StatusKind.Warning), pill(12, missed = 1))
        assertEquals(LinkHealthPillModel.Pill("High latency", StatusKind.Warning), pill(90, missed = 1))
    }

    @Test
    fun `two missed heartbeats is red`() {
        assertEquals(LinkHealthPillModel.Pill("Unstable", StatusKind.Error), pill(12, missed = 2))
    }

    @Test
    fun `connected with no reading is the plain connected pill`() {
        val drawn = LinkHealthPillModel.of(connected = true, health = MacLinkHealth.NONE, offlineText = "Offline")
        assertEquals(LinkHealthPillModel.Pill("Connected", StatusKind.Connected), drawn)
        assertEquals(LinkHealthPillModel.Pill("Connected", StatusKind.Connected), pill(null))
    }

    @Test
    fun `not connected is the caller's word in the neutral colour whatever health is left over`() {
        for (leftover in listOf(MacLinkHealth.NONE, health(12), health(90), health(12, missed = 2))) {
            val drawn = LinkHealthPillModel.of(connected = false, health = leftover, offlineText = "Waiting")
            assertEquals(LinkHealthPillModel.Pill("Waiting", StatusKind.Neutral), drawn)
            assertFalse(drawn.text.contains("ms"))
        }
    }
}
