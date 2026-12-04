package com.chetan.connectsuite.core.link

import com.chetan.connectsuite.core.protocol.Envelope
import com.chetan.connectsuite.core.protocol.MessageType
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** Ruling (b): the phone's image push waits for one answer, and every way it can end ends it once. */
class PendingRepliesTest {

    /** A clock the test turns: actions due at or before [now] run on [advance]. */
    private class Clock {
        var now = 0L
        val due = mutableListOf<Pair<Long, () -> Unit>>()
        val schedule: (Long, () -> Unit) -> PendingReplies.Cancel = { ms, action ->
            val entry = (now + ms) to action
            due += entry
            PendingReplies.Cancel { due.remove(entry) }
        }
        fun advance(ms: Long) {
            now += ms
            due.filter { it.first <= now }.forEach { due.remove(it); it.second() }
        }
    }

    private fun ack(id: String) = Envelope.ack(id) { put("offered", JsonPrimitive(true)) }

    @Test fun `an ack ends the request once, and a second ack for the same id is not consumed`() {
        val clock = Clock(); val replies = PendingReplies(clock.schedule)
        val got = mutableListOf<PendingReplies.Reply>()
        replies.register("r1", 15_000) { got += it }
        assertTrue(replies.consume(ack("r1")))
        assertTrue("the answered request's timer was left running", clock.due.isEmpty())
        assertFalse("a duplicate ack was consumed", replies.consume(ack("r1")))
        clock.advance(20_000)
        assertEquals(1, got.size)
        assertEquals(JsonPrimitive(true), (got.single() as PendingReplies.Reply.Ack).payload["offered"])
        assertEquals(0, replies.waiting)
    }

    @Test fun `an error carries the Mac's code and sentence`() {
        val replies = PendingReplies(Clock().schedule)
        var got: PendingReplies.Reply? = null
        replies.register("r1", 15_000) { got = it }
        assertTrue(replies.consume(Envelope.error("r1", code = "BAD_REQUEST", message = "An image from your phone arrived damaged and was not copied. Send it again from the phone.")))
        assertEquals(PendingReplies.Reply.Error("BAD_REQUEST", "An image from your phone arrived damaged and was not copied. Send it again from the phone."), got)
    }

    @Test fun `no answer by the timeout ends it as TIMEOUT, and the late ack is dropped, not consumed`() {
        val clock = Clock(); val replies = PendingReplies(clock.schedule)
        val got = mutableListOf<PendingReplies.Reply>()
        replies.register("r1", 15_000) { got += it }
        clock.advance(14_999)
        assertTrue("ended before its timeout", got.isEmpty())
        clock.advance(1)
        assertEquals(listOf<PendingReplies.Reply>(PendingReplies.Reply.NoAnswer(PendingReplies.Why.TIMEOUT)), got)
        assertFalse("a late ack was consumed after the timeout", replies.consume(ack("r1")))
        assertEquals(1, got.size)
    }

    @Test fun `the link dropping ends every waiting request as LINK_DROPPED, once`() {
        val clock = Clock(); val replies = PendingReplies(clock.schedule)
        val got = mutableListOf<Pair<String, PendingReplies.Reply>>()
        replies.register("r1", 15_000) { got += "r1" to it }
        replies.register("r2", 15_000) { got += "r2" to it }
        replies.dropAll()
        clock.advance(20_000)
        assertEquals(setOf("r1", "r2"), got.map { it.first }.toSet())
        assertTrue(got.all { it.second == PendingReplies.Reply.NoAnswer(PendingReplies.Why.LINK_DROPPED) })
        assertEquals(2, got.size)
        assertEquals(0, replies.waiting)
    }

    @Test fun `a reply for an id nothing asked is not consumed - the control is a registered id beside it`() {
        val replies = PendingReplies(Clock().schedule)
        replies.register("r1", 15_000) { }
        assertFalse(replies.consume(ack("never-asked")))
        assertEquals(1, replies.waiting)
        assertTrue(replies.consume(ack("r1")))
    }

    @Test fun `an event with a waiting id is not a reply`() {
        val replies = PendingReplies(Clock().schedule)
        replies.register("r1", 15_000) { }
        assertFalse(replies.consume(Envelope.of(MessageType.CLIP_PUSH, "r1")))
        assertEquals(1, replies.waiting)
    }
}
