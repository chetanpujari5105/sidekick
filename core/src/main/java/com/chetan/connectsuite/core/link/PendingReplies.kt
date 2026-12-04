package com.chetan.connectsuite.core.link

import com.chetan.connectsuite.core.protocol.Envelope
import com.chetan.connectsuite.core.protocol.MessageType
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.contentOrNull

/**
 * The phone's requests to the Mac that are waiting for an answer, by envelope id (Phase D, ruling b —
 * `docs/protocol.md` → *The phone's image push is a request with a reply*).
 *
 * Until this existed the phone only ever *answered*: an `ack` or `error` arriving from the Mac fell
 * through to `handlerFor`, found nothing, and was answered with `FEATURE_UNAVAILABLE`. So an arriving
 * reply now goes to [consume] first, and one nothing is waiting on — late after a timeout, or never asked
 * — is **dropped and never answered**, because answering an error with an error is how two peers talk
 * forever.
 *
 * Each request ends **exactly once**, in one of four ways: an `ack`, an `error`, no answer within its
 * timeout, or the link dropping first ([dropAll]). The timeout starts when the request is registered,
 * which is when its frame is queued, so it includes the write.
 *
 * Pure Kotlin: [schedule] is the only clock, so a JVM test drives it (the `SmsPayloads` rule).
 */
class PendingReplies(
    private val schedule: (delayMs: Long, action: () -> Unit) -> Cancel,
) {
    fun interface Cancel {
        fun cancel()
    }

    sealed interface Reply {
        data class Ack(val payload: JsonObject) : Reply
        data class Error(val code: String, val message: String) : Reply
        data class NoAnswer(val why: Why) : Reply
    }

    enum class Why { TIMEOUT, LINK_DROPPED }

    private class Waiting(val onReply: (Reply) -> Unit, var timer: Cancel?)

    private val byId = HashMap<String, Waiting>()

    fun register(id: String, timeoutMs: Long, onReply: (Reply) -> Unit) {
        val waiting = Waiting(onReply, null)
        synchronized(byId) { byId[id] = waiting }
        waiting.timer = schedule(timeoutMs) { end(id, Reply.NoAnswer(Why.TIMEOUT)) }
    }

    /** An arriving `ack` or `error`. Returns false when nothing is waiting on its id — drop it, do not answer. */
    fun consume(envelope: Envelope): Boolean {
        val reply = when (envelope.type) {
            MessageType.ACK -> Reply.Ack(envelope.payload)
            MessageType.ERROR -> Reply.Error(
                code = (envelope.payload["code"] as? JsonPrimitive)?.contentOrNull ?: "UNKNOWN",
                message = (envelope.payload["message"] as? JsonPrimitive)?.contentOrNull ?: "",
            )
            else -> return false
        }
        return end(envelope.id, reply)
    }

    /** The link dropped: every waiting request ends as [Why.LINK_DROPPED]. */
    fun dropAll() {
        val ids = synchronized(byId) { byId.keys.toList() }
        ids.forEach { end(it, Reply.NoAnswer(Why.LINK_DROPPED)) }
    }

    val waiting: Int get() = synchronized(byId) { byId.size }

    /** Removes [id] and delivers [reply] — exactly once, whichever of the four ways gets here first. */
    private fun end(id: String, reply: Reply): Boolean {
        val waiting = synchronized(byId) { byId.remove(id) } ?: return false
        waiting.timer?.cancel()
        waiting.onReply(reply)
        return true
    }
}
