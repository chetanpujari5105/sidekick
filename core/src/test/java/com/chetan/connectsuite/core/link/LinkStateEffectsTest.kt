package com.chetan.connectsuite.core.link

import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Defect 270, B14: the link service re-posted its notification and re-acquired its held wake lock on
 * every 5 s ping, because `afterPing` stamps `receivedAtMillis` and every ping is a new [LinkState].
 *
 * The states here come from the real transitions — `afterListeningStarted`, `afterSessionReady`,
 * `afterPing(MacLinkReading.fromPing(…))`, `afterSessionEnded` — and the text from the real
 * [LinkStatusText]. The re-arm is the real [rearmLoop] on virtual time. What is doubled:
 *  - **the platform's wake lock**, as [FakeLock]: an `acquire` holds it until now + [LinkLockPolicy.TIMEOUT_MS],
 *    a release drops it, and it lapses on its own at the timeout. That is how a non-reference-counted
 *    `PARTIAL_WAKE_LOCK` with a timeout behaves; the platform itself is not reached;
 *  - **the notification**, as a list of posted texts;
 *  - the strings, as fixed English.
 * `LinkService`'s wiring is checked by **source shape** at the bottom, not run. Nothing here ran on a phone.
 */
@OptIn(ExperimentalCoroutinesApi::class)
class LinkStateEffectsTest {

    /** The platform's wake lock, with its timeout. */
    private class FakeLock(private val now: () -> Long) {
        var heldUntil: Long? = null
        val acquiresAt = mutableListOf<Long>()
        var releases = 0
        fun acquire() { acquiresAt += now(); heldUntil = now() + LinkLockPolicy.TIMEOUT_MS }
        fun release() { releases++; heldUntil = null }
        fun isHeld(): Boolean = heldUntil?.let { now() < it } ?: false
    }

    private class Rig(scope: TestScope, private val postOk: () -> Boolean = { true }) {
        val now: () -> Long = { scope.testScheduler.currentTime }
        val lock = FakeLock(now)
        val posts = mutableListOf<String>()
        val effects = LinkStateEffects(
            text = { LinkStatusText.of(it, object : LinkStatusStrings {
                override fun stopped() = "Not listening"
                override fun connected(name: String) = "Connected to $name"
                override fun connectedMany(count: Int) = "Connected to $count Macs"
                override fun waiting() = "Waiting for your Mac"
            }) },
            post = { text -> if (postOk()) { posts += text; true } else false },
            takeLocks = { lock.acquire() },
            dropLocks = { lock.release() },
        )
        var state = LinkState()
        fun emit(next: LinkState) { state = next; effects.onState(next) }
        fun ping() = emit(state.afterPing(MacLinkReading.fromPing(buildJsonObject { put("rttMs", 12); put("missed", 0) }, now())))
    }

    private fun TestScope.connect(rig: Rig, name: String = "Mac", key: Long = 1) {
        rig.emit(rig.state)
        rig.emit(rig.state.afterListeningStarted(rig.now()))
        rig.emit(rig.state.afterSessionReady(key, name))
    }

    /** An hour connected: a ping every 5 s and the real re-arm beside it. */
    private fun TestScope.connectedHour(rig: Rig, hours: Int = 1, checkHeld: Boolean = false, ticker: Boolean = true): Int {
        if (ticker) {
            backgroundScope.launch {
                rearmLoop(LinkLockPolicy.REARM_INTERVAL_MS, { rig.state.isConnected }, rig.effects::acquireLocks, rig.effects::releaseLocks)
            }
        }
        connect(rig)
        var unheld = 0
        val pings = launch {
            repeat(720 * hours) {
                delay(5_000)
                if (checkHeld && !rig.lock.isHeld()) unheld++
                rig.ping()
            }
        }
        testScheduler.advanceTimeBy(3_600_000L * hours)
        runCurrent()
        check(pings.isCompleted) { "the ping loop did not finish" }
        return unheld
    }

    @Test
    fun `an idle connected hour posts the notification once and takes the lock once at connect, plus the three re-arms`() = runTest {
        val rig = Rig(this)
        connectedHour(rig)
        // Stopped, Waiting, Connected — one post per text. Today: those three plus one per ping, 723.
        assertEquals(listOf("Not listening", "Waiting for your Mac", "Connected to Mac"), rig.posts)
        // One acquire at connect (0 s) and the re-arm at 20, 40 and 60 min. Today: 721 + 3 = 724.
        assertEquals(listOf(0L, 1_200_000L, 2_400_000L, 3_600_000L), rig.lock.acquiresAt)
        assertEquals("one release, for the first not-connected state", 1, rig.lock.releases)
    }

    @Test
    fun `the lock is held at every ping of three connected hours, and only the re-arm keeps it so`() = runTest {
        val rig = Rig(this)
        assertEquals("held at every 5 s step across three hours", 0, connectedHour(rig, hours = 3, checkHeld = true))
        assertTrue(rig.lock.isHeld())
        rig.emit(rig.state.afterSessionEnded(1, null, rig.now()))
        assertFalse("still held after the Mac left", rig.lock.isHeld())
    }

    @Test
    fun `control - without the re-arm the same three hours lapse, so the check above can see a lapse`() = runTest {
        val rig = Rig(this)
        assertTrue(connectedHour(rig, hours = 3, checkHeld = true, ticker = false) > 0)
    }

    @Test
    fun `the notification follows every real text change, and the lock every connect and disconnect`() = runTest {
        val rig = Rig(this)
        connect(rig, "Mac A", 1)
        repeat(10) { rig.ping() }
        rig.emit(rig.state.afterSessionReady(2, "Mac B"))
        repeat(10) { rig.ping() }
        rig.emit(rig.state.afterSessionEnded(2, null, rig.now()))
        rig.emit(rig.state.afterSessionEnded(1, null, rig.now()))
        rig.emit(rig.state.afterStopped("Wi-Fi went away"))
        assertEquals(
            listOf("Not listening", "Waiting for your Mac", "Connected to Mac A", "Connected to 2 Macs", "Connected to Mac A", "Waiting for your Mac", "Wi-Fi went away"),
            rig.posts,
        )
        assertEquals("one acquire, at the first connect", 1, rig.lock.acquiresAt.size)
        assertEquals("released before connect and after the last Mac left", 2, rig.lock.releases)
    }

    @Test
    fun `a release from outside the collector - the ticker or the timeout path - is healed by the next ping`() = runTest {
        val rig = Rig(this)
        connect(rig)
        rig.effects.releaseLocks()
        assertFalse(rig.lock.isHeld())
        rig.ping()
        assertTrue("the ping after an outside release did not take the lock again", rig.lock.isHeld())
        assertEquals(2, rig.lock.acquiresAt.size)
        rig.ping()
        assertEquals("a second ping re-acquired a held lock", 2, rig.lock.acquiresAt.size)
    }

    @Test
    fun `Starting drawn by startForeground is replaced by the next ping, as it was`() = runTest {
        val rig = Rig(this)
        connect(rig)
        rig.effects.drawn("Starting…")
        rig.ping()
        assertEquals("Connected to Mac", rig.posts.last())
        assertEquals(4, rig.posts.size)
        rig.effects.removed()
        rig.ping()
        assertEquals("a removed notification was not posted again", 5, rig.posts.size)
    }

    @Test
    fun `a post that failed is tried again on the next state, and counted as shown only once it succeeds`() = runTest {
        var allowed = false
        val rig = Rig(this) { allowed }
        connect(rig)
        rig.ping()
        assertEquals(emptyList<String>(), rig.posts)
        allowed = true
        rig.ping()
        rig.ping()
        assertEquals(listOf("Connected to Mac"), rig.posts)
    }

    @Test
    fun `the Mac's reading is still stamped on every ping - fresh just after one, stale two intervals later`() = runTest {
        val rig = Rig(this)
        connectedHour(rig)
        val reading = rig.state.macReading!!
        assertEquals(3_600_000L, reading.receivedAtMillis)
        assertTrue(reading.isFresh(rig.now()))
        assertTrue(reading.isFresh(rig.now() + MacLinkReading.EXPIRES_AFTER_MS - 1))
        assertFalse(reading.isFresh(rig.now() + MacLinkReading.EXPIRES_AFTER_MS))
    }

    // ---- source shape: LinkService's wiring. Read, not run. ----

    private val service = File("src/main/java/com/chetan/connectsuite/core/link/LinkService.kt").readText()

    @Test
    fun `source shape - the collector hands each state to LinkStateEffects and posts nothing itself`() {
        assertTrue(service.contains("server.state.collect { state -> effects.onState(state) }"))
        assertFalse(service.contains("updateStatus(statusText(state))"))
        assertFalse(Regex("""if \(state\.isConnected\) acquireLocks\(\) else releaseLocks\(\)""").containsMatchIn(service))
    }

    @Test
    fun `source shape - the re-arm, the timeout stop and onDestroy reach the locks through LinkStateEffects`() {
        assertTrue(service.contains("rearmLoop(LinkLockPolicy.REARM_INTERVAL_MS, { server.state.value.isConnected }, effects::acquireLocks, effects::releaseLocks)"))
        assertTrue(service.contains("releaseLocks = { effects.releaseLocks() }"))
        val destroy = service.substringAfter("override fun onDestroy()").substringBefore("}")
        assertTrue(destroy.contains("effects.releaseLocks()"))
        assertFalse("a lock call bypasses the record", Regex("""(?<![.\w])(acquireLocks|releaseLocks)\(\)""").containsMatchIn(service))
    }

    @Test
    fun `source shape - both writers of the notification tell LinkStateEffects what they drew`() {
        val claim = service.substringAfter("private fun startForegroundWithStatus").substringBefore("} catch")
        assertTrue(claim.contains("effects.drawn(status)"))
        assertTrue(service.contains("ServiceCompat.STOP_FOREGROUND_REMOVE)\n                effects.removed()"))
    }
}
