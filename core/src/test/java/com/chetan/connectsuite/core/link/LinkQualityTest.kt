package com.chetan.connectsuite.core.link

import com.chetan.connectsuite.core.data.TrustedDeviceEntity
import com.chetan.connectsuite.core.model.DeviceType
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The Mac's reading of the link on the phone: `docs/protocol.md` → Heartbeat.
 *
 * Every [LinkState] here is reached through its own transitions — the calls [LinkServer] and
 * [ControlSession] make — and every reading is parsed from payload text by the function the
 * session calls, so nothing below supplies by hand a field the product fills in.
 *
 * Not reached: `ControlSession` calling `LinkServer.onPing` (one line, needs a socket), and the
 * Compose screens that draw the result. Neither has been seen on a device.
 */
class LinkQualityTest {

    private fun ping(json: String, at: Long = T0): MacLinkReading =
        MacLinkReading.fromPing(Json.parseToJsonElement(json).jsonObject, at)

    private val listening = LinkState().afterListeningStarted(nowMillis = 1_000)
    private val connected = listening.afterSessionReady(key = 1, peerName = "Mac")
    private fun healthAfter(json: String, readAt: Long = T0): MacLinkHealth =
        MacLinkHealth.of(connected.afterPing(ping(json)), readAt)

    // ---- the four states ---------------------------------------------------------------------

    @Test
    fun `14 ms is optimal and 15 ms is good`() {
        assertEquals(LinkQuality.OPTIMAL, LinkQuality.of(live = true, missed = 0, rttMs = 14))
        assertEquals(LinkQuality.GOOD, LinkQuality.of(live = true, missed = 0, rttMs = 15))
    }

    @Test
    fun `60 ms is good and 61 ms is high`() {
        assertEquals(LinkQuality.GOOD, LinkQuality.of(live = true, missed = 0, rttMs = 60))
        assertEquals(LinkQuality.HIGH, LinkQuality.of(live = true, missed = 0, rttMs = 61))
    }

    @Test
    fun `0 ms is optimal`() {
        assertEquals(LinkQuality.OPTIMAL, LinkQuality.of(live = true, missed = 0, rttMs = 0))
    }

    @Test
    fun `one missed heartbeat is high whatever the latency was`() {
        for (rtt in listOf(5, 40, 90)) {
            assertEquals("rtt $rtt", LinkQuality.HIGH, LinkQuality.of(live = true, missed = 1, rttMs = rtt))
        }
    }

    @Test
    fun `two missed heartbeats is unstable and so is every count above`() {
        assertEquals(LinkQuality.UNSTABLE, LinkQuality.of(live = true, missed = 2, rttMs = 5))
        assertEquals(LinkQuality.UNSTABLE, LinkQuality.of(live = true, missed = 3, rttMs = 5))
    }

    @Test
    fun `a missed heartbeat needs no latency to count`() {
        assertEquals(LinkQuality.HIGH, LinkQuality.of(live = true, missed = 1, rttMs = null))
        assertEquals(LinkQuality.UNSTABLE, LinkQuality.of(live = true, missed = 2, rttMs = null))
    }

    @Test
    fun `no latency and nothing missed draws no health`() {
        assertNull(LinkQuality.of(live = true, missed = 0, rttMs = null))
    }

    @Test
    fun `a link that is not live has no health`() {
        assertNull(LinkQuality.of(live = false, missed = 0, rttMs = 5))
        assertNull(LinkQuality.of(live = false, missed = 3, rttMs = 90))
    }

    // ---- parsing a ping ----------------------------------------------------------------------

    @Test
    fun `a full ping is read as sent`() {
        val reading = ping("""{"rttMs":12,"missed":0,"route":"gateway"}""")
        assertEquals(12, reading.rttMs)
        assertEquals(0, reading.missed)
        assertEquals(MacRoute.GATEWAY, reading.route)
        assertEquals(T0, reading.receivedAtMillis)
    }

    @Test
    fun `the empty ping an older Mac sends is valid and draws nothing`() {
        val reading = ping("{}")
        assertNull(reading.rttMs)
        assertEquals(0, reading.missed)
        assertNull(reading.route)
        val health = healthAfter("{}")
        assertNull(health.quality)
        assertNull(health.rttMs)
        assertNull(health.route)
    }

    @Test
    fun `each known route is read and an unknown one is no route`() {
        assertEquals(MacRoute.GATEWAY, ping("""{"route":"gateway"}""").route)
        assertEquals(MacRoute.LAN, ping("""{"route":"lan"}""").route)
        assertEquals(MacRoute.TAILSCALE, ping("""{"route":"tailscale"}""").route)
        for (unknown in listOf("\"usb\"", "\"\"", "\"LAN\"", "7", "null", "{}")) {
            assertNull("route $unknown", ping("""{"rttMs":12,"route":$unknown}""").route)
        }
    }

    @Test
    fun `an unknown route leaves the latency and the health untouched`() {
        val health = healthAfter("""{"rttMs":12,"missed":0,"route":"usb"}""")
        assertNull(health.route)
        assertEquals(12, health.rttMs)
        assertEquals(LinkQuality.OPTIMAL, health.quality)
    }

    @Test
    fun `the route chip is the named route, Local network when none is named, and absent for an unknown one`() {
        assertEquals("Phone hotspot", healthAfter("""{"rttMs":12,"route":"gateway"}""").routeChip)
        assertEquals("Tailscale", healthAfter("""{"rttMs":12,"route":"tailscale"}""").routeChip)
        assertEquals("Local network", healthAfter("""{"rttMs":12,"route":"lan"}""").routeChip)
        // No route named: the older Mac's empty ping, an explicit null, a stale reading, no Mac.
        assertEquals("Local network", healthAfter("{}").routeChip)
        assertEquals("Local network", healthAfter("""{"rttMs":12,"route":null}""").routeChip)
        assertEquals("Local network", healthAfter("""{"route":"gateway"}""", readAt = T0 + 10_000).routeChip)
        assertEquals("Local network", MacLinkHealth.NONE.routeChip)
        // A route this phone does not know: no chip, never the default.
        for (unknown in listOf("\"usb\"", "\"\"", "7", "{}")) {
            assertNull("route $unknown", healthAfter("""{"rttMs":12,"route":$unknown}""").routeChip)
        }
    }

    @Test
    fun `the three routes have their three names`() {
        assertEquals("Phone hotspot", MacRoute.GATEWAY.label)
        assertEquals("Local network", MacRoute.LAN.label)
        assertEquals("Tailscale", MacRoute.TAILSCALE.label)
    }

    @Test
    fun `a field that is not a non-negative integer is treated as absent`() {
        for (bad in listOf("-1", "12.5", "\"12\"", "true", "null", "[12]")) {
            assertNull("rttMs $bad", ping("""{"rttMs":$bad}""").rttMs)
            assertEquals("missed $bad", 0, ping("""{"missed":$bad}""").missed)
        }
        // Control: the same shape with a valid value is read.
        assertEquals(12, ping("""{"rttMs":12}""").rttMs)
        assertEquals(2, ping("""{"missed":2}""").missed)
    }

    // ---- what a screen may draw --------------------------------------------------------------

    @Test
    fun `a fresh reading on a live session is drawn`() {
        val health = healthAfter("""{"rttMs":40,"missed":0,"route":"lan"}""", readAt = T0 + 5_000)
        assertEquals(LinkQuality.GOOD, health.quality)
        assertEquals(40, health.rttMs)
        assertEquals(MacRoute.LAN, health.route)
    }

    @Test
    fun `the reading is dropped ten seconds after the last ping and not before`() {
        val json = """{"rttMs":12,"missed":0,"route":"gateway"}"""
        assertEquals(LinkQuality.OPTIMAL, healthAfter(json, readAt = T0 + 9_999).quality)
        assertEquals(MacLinkHealth.NONE, healthAfter(json, readAt = T0 + 10_000))
        assertEquals(MacLinkHealth.NONE, healthAfter(json, readAt = T0 + 60_000))
    }

    @Test
    fun `a newer ping renews the reading`() {
        val first = connected.afterPing(ping("""{"rttMs":12}""", at = T0))
        val renewed = first.afterPing(ping("""{"rttMs":70}""", at = T0 + 5_000))
        val health = MacLinkHealth.of(renewed, T0 + 12_000)
        assertEquals(70, health.rttMs)
        assertEquals(LinkQuality.HIGH, health.quality)
    }

    @Test
    fun `the reading is dropped when the session ends`() {
        val withReading = connected.afterPing(ping("""{"rttMs":12,"route":"gateway"}"""))
        val ended = withReading.afterSessionEnded(key = 1, closeReason = null, nowMillis = T0 + 1)
        assertNull(ended.macReading)
        assertEquals(MacLinkHealth.NONE, MacLinkHealth.of(ended, T0 + 1))
        // Control: before the session ended, the same clock drew it.
        assertEquals(12, MacLinkHealth.of(withReading, T0 + 1).rttMs)
    }

    @Test
    fun `a new session does not inherit the last one's reading`() {
        val withReading = connected.afterPing(ping("""{"rttMs":12}"""))
        // A second session arriving while the first is still counted: its reading starts empty too.
        assertNull(withReading.afterSessionReady(key = 2, peerName = "Mac").macReading)
        assertNull(withReading.afterStopped().macReading)
    }

    @Test
    fun `a reading with no session on the link is not drawn`() {
        val orphan = listening.afterPing(ping("""{"rttMs":12,"route":"lan"}"""))
        assertFalse(orphan.isConnected)
        assertEquals(MacLinkHealth.NONE, MacLinkHealth.of(orphan, T0))
    }

    @Test
    fun `the Mac view carries the health only when it is given a clock`() {
        val mac = TrustedDeviceEntity(
            deviceId = "mac-1", name = "Mac", type = DeviceType.DESKTOP, certificate = "",
            fingerprint = "fp", pairedAtMillis = 1L, lastSeenAtMillis = 1L, lastAddress = "10.0.0.5",
        )
        val state = connected.afterPing(ping("""{"rttMs":12,"missed":0,"route":"gateway"}"""))
        val drawn = MacLinkView.of(state, listOf(mac), nowMillis = T0 + 1_000)
        assertEquals(LinkQuality.OPTIMAL, drawn.health.quality)
        assertEquals(MacRoute.GATEWAY, drawn.health.route)
        assertTrue(drawn.connected)
        assertEquals(MacLinkHealth.NONE, MacLinkView.of(state, listOf(mac), nowMillis = T0 + 10_000).health)
        assertEquals(MacLinkHealth.NONE, MacLinkView.of(state, listOf(mac)).health)
    }

    private companion object {
        const val T0 = 1_000_000L
        @Suppress("unused") val EMPTY = JsonObject(emptyMap())
    }
}
