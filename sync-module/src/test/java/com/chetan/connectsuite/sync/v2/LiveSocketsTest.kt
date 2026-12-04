package com.chetan.connectsuite.sync.v2

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.Closeable
import java.io.File

/**
 * Defect 231 — **a session ending only flagged its live push, and a push blocked on a dead socket never
 * reads the flag.**
 *
 * SM-S938B, 2026-11-11: the Mac's Wi-Fi went off mid-push. The bulk socket has no read timeout
 * (`soTimeout = 0`), so with no FIN and no RST the receive thread sat in `readChunk` for good. The flag
 * set by `forgetSession` is polled *between* chunks, so it was never seen; the catch that writes the
 * true byte count to the record never ran, and the record stayed a second of bytes (76.8 MB) behind the
 * file — which is what made defect 230 visible.
 *
 * The fix closes the socket of every live stream the ended session agreed, so the blocked read throws
 * and the catch runs. [LiveSockets] holds the rule; the two source checks hold the wiring, because
 * `BulkTransfers` needs sockets and a `Context` and cannot be built here.
 */
class LiveSocketsTest {

    private class Sock : Closeable {
        var closed = 0
        override fun close() { closed++ }
    }

    @Test
    fun `231 - closing a session's live streams closes exactly their sockets`() {
        val live = LiveSockets()
        val a = Sock(); val b = Sock(); val other = Sock()
        live.register("tf-a", a)
        live.register("tf-b", b)
        live.register("tf-other", other)

        val closed = live.close(setOf("tf-a", "tf-b"))

        assertEquals(setOf("tf-a", "tf-b"), closed.toSet())
        assertEquals(1, a.closed)
        assertEquals(1, b.closed)
        assertEquals("another session's stream is left alone", 0, other.closed)
    }

    @Test
    fun `231 - a stream that already finished is not closed again`() {
        val live = LiveSockets()
        val a = Sock()
        live.register("tf-a", a)
        live.release("tf-a")
        assertEquals(emptyList<String>(), live.close(setOf("tf-a")))
        assertEquals(0, a.closed)
    }

    @Test
    fun `231 - a socket that throws on close does not stop the others closing`() {
        val live = LiveSockets()
        val bad = Closeable { throw java.io.IOException("already broken") }
        val good = Sock()
        live.register("tf-bad", bad)
        live.register("tf-good", good)
        live.close(setOf("tf-bad", "tf-good"))
        assertEquals(1, good.closed)
    }

    private fun bulkSource(): String = listOf(
        "src/main/java/com/chetan/connectsuite/sync/v2/BulkTransfers.kt",
        "sync-module/src/main/java/com/chetan/connectsuite/sync/v2/BulkTransfers.kt",
    ).map { File(it) }.first { it.isFile }.readText()

    @Test
    fun `231 - forgetSession closes the sockets of the live streams it stops`() {
        val src = bulkSource()
        val body = src.substringAfter("fun forgetSession(").substringBefore("\n    fun ")
        assertTrue("control: forgetSession was found and flags its live streams", "plan.stopLive.forEach" in body)
        assertTrue("forgetSession must close the stopped streams' sockets", "liveSockets.close(plan.stopLive" in body)
    }

    @Test
    fun `231 - serve registers every claimed stream's socket and releases it when the stream ends`() {
        val src = bulkSource()
        val body = src.substringAfter("fun serve(channel: AuthenticatedChannel)").substringBefore("\n    fun ")
        assertTrue("control: serve dispatches pushes and pulls", "receiveFrom(" in body && "streamTo(" in body)
        assertEquals("a register for the push and for the pull", 2, Regex("""liveSockets\.register\(""").findAll(body).count())
        assertEquals("a release for each", 2, Regex("""liveSockets\.release\(""").findAll(body).count())
    }
}
