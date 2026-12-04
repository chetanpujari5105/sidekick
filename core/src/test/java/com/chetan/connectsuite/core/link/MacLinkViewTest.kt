package com.chetan.connectsuite.core.link

import com.chetan.connectsuite.core.data.TrustedDeviceEntity
import com.chetan.connectsuite.core.model.DeviceType
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Defect 145: the phone's Mac screens read one projection of the v2 link.
 *
 * Every state here is reached through [LinkState]'s own transitions — the ones [LinkServer] calls —
 * rather than built by hand, so a drop or a reconnect that the server writes wrongly is a drop or
 * reconnect this test sees wrongly too. What it does not reach: the Compose collection that
 * redraws Devices when the flow emits. That was checked on the SM-S938B.
 */
class MacLinkViewTest {

    private val mac = TrustedDeviceEntity(
        deviceId = "mac-1",
        name = "Chetans-MacBook-Pro",
        type = DeviceType.DESKTOP,
        certificate = "",
        fingerprint = "fp",
        pairedAtMillis = 1L,
        lastSeenAtMillis = 1L,
        lastAddress = "10.0.0.5",
    )
    private val otherPhone = mac.copy(deviceId = "phone-2", name = "Pixel", type = DeviceType.PHONE)

    private val listening = LinkState().afterListeningStarted(nowMillis = 1_000)

    @Test
    fun `paired and waiting is paired, not connected`() {
        val view = MacLinkView.of(listening, listOf(mac))
        assertTrue(view.paired)
        assertFalse(view.connected)
        assertEquals("Chetans-MacBook-Pro", view.name)
    }

    @Test
    fun `connect, drop and reconnect each change the view, through the server's own transitions`() {
        val up = listening.afterSessionReady(key = 1, peerName = "Chetans-MacBook-Pro")
        assertTrue("connect", MacLinkView.of(up, listOf(mac)).connected)

        val down = up.afterSessionEnded(key = 1, closeReason = "socket closed", nowMillis = 2_000)
        assertFalse("drop", MacLinkView.of(down, listOf(mac)).connected)

        val again = down.afterSessionReady(key = 3, peerName = "Chetans-MacBook-Pro")
        assertTrue("reconnect", MacLinkView.of(again, listOf(mac)).connected)
    }

    /*
     * Defect 235, read on the SM-S938B 2026-11-12: the dev build was live and the packaged app on the
     * same Mac — same identity, same name — was refused NOT_ARMED every few seconds. Each refusal
     * ended a session that never finished its handshake, and the phone read "Offline · waiting for
     * it to connect" over a link that was carrying a 59-byte push.
     */
    @Test
    fun `a refused attempt under the live Mac's name leaves the live Mac connected`() {
        val up = listening.afterSessionReady(key = 1, peerName = "Chetans-MacBook-Pro")
        val refused = up.afterSessionEnded(
            key = 2,
            closeReason = "protocol error: pairing refused: NOT_ARMED",
            nowMillis = 2_000,
        )
        assertTrue(MacLinkView.of(refused, listOf(mac)).connected)
        assertEquals("a session that never joined changes nothing while a Mac is live", up, refused)

        // Control: the live session's own end does drop it.
        val ended = up.afterSessionEnded(key = 1, closeReason = "socket closed", nowMillis = 2_000)
        assertFalse(MacLinkView.of(ended, listOf(mac)).connected)
    }

    /*
     * Defect 235's gap. `ControlSession` sets `isHandshakeComplete` before it builds and queues
     * `hello.ack`, and joins only after; an exception in between ended a session the first fix
     * counted as ready, which removed one live entry of that name. Whether a session joined is now a
     * fact the state holds, by key, so no flag at the call site can be wrong about it.
     */
    @Test
    fun `a session whose hello-ack failed never joined, so its end leaves the live Mac`() {
        val up = listening.afterSessionReady(key = 1, peerName = "Chetans-MacBook-Pro")
        val failedAck = up.afterSessionEnded(
            key = 2,
            closeReason = "unexpected IllegalStateException: capabilities could not be listed",
            nowMillis = 2_000,
        )
        assertEquals(listOf("Chetans-MacBook-Pro"), failedAck.clients)
        assertEquals(up, failedAck)
    }

    @Test
    fun `a refusal with no Mac live is still the explanation`() {
        val refused = listening.afterSessionEnded(
            key = 2,
            closeReason = "protocol error: pairing refused: NOT_ARMED",
            nowMillis = 2_000,
        )
        assertEquals("protocol error: pairing refused: NOT_ARMED", refused.lastError)
    }

    @Test
    fun `two live sessions under one name - one ending leaves the other, by key`() {
        val two = listening
            .afterSessionReady(key = 1, peerName = "Chetans-MacBook-Pro")
            .afterSessionReady(key = 2, peerName = "Chetans-MacBook-Pro")
        val one = two.afterSessionEnded(key = 1, closeReason = "socket closed", nowMillis = 2_000)
        assertTrue(MacLinkView.of(one, listOf(mac)).connected)
        assertEquals("the survivor is the session that did not end", listOf(2L), one.sessions.map { it.key })
        val none = one.afterSessionEnded(key = 2, closeReason = "socket closed", nowMillis = 3_000)
        assertFalse(MacLinkView.of(none, listOf(mac)).connected)
    }

    @Test
    fun `the live session's name wins over the stored one`() {
        val up = listening.afterSessionReady(key = 1, peerName = "Renamed Mac")
        assertEquals("Renamed Mac", MacLinkView.of(up, listOf(mac)).name)
        assertEquals("10.0.0.5", MacLinkView.of(up, listOf(mac)).address)
    }

    @Test
    fun `only a desktop row is the Mac, and nothing paired and nothing live is not paired`() {
        assertFalse(MacLinkView.of(listening, listOf(otherPhone)).paired)
        assertEquals(null, MacLinkView.of(listening, listOf(otherPhone)).name)
        assertFalse(MacLinkView.of(listening, emptyList()).paired)
    }

    /*
     * Changed deliberately 2026-10-10 (UX batch, section 3). This asserted that Send files stays off
     * even on a live link, under "isn't available yet" — true when the only send path was v1's, false
     * since phone → Mac sharing shipped (B6/B7). The button now hands picks to the share flow.
     */
    @Test
    fun `send files is offered while a Mac is connected, and says why when none is`() {
        val up = listening.afterSessionReady(key = 1, peerName = "Chetans-MacBook-Pro")
        assertTrue(MacLinkView.of(up, listOf(mac)).connected)
        assertTrue(MacLinkView.of(up, listOf(mac)).canSendFiles)
        val down = MacLinkView.of(listening, listOf(mac))
        assertTrue("control: the Mac is paired while the link is down", down.paired)
        assertFalse(down.canSendFiles)
        assertTrue(MacLinkView.SEND_FILES_REASON.contains("needs your Mac connected"))
        assertFalse("the reason still claims the feature does not exist", MacLinkView.SEND_FILES_REASON.contains("yet"))
    }
}
