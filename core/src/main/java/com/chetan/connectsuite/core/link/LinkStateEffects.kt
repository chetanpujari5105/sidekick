package com.chetan.connectsuite.core.link

import kotlinx.coroutines.delay

/** The four sentences the link's foreground notification can say. `LinkService` reads them from resources. */
interface LinkStatusStrings {
    fun stopped(): String
    fun connected(name: String): String
    fun connectedMany(count: Int): String
    fun waiting(): String
}

/** The notification's text for a state. Reads `running`, `lastError` and the connected Macs, and nothing else. */
object LinkStatusText {
    fun of(state: LinkState, strings: LinkStatusStrings): String = when {
        !state.running -> state.lastError ?: strings.stopped()
        state.clients.size == 1 -> strings.connected(state.clients.first())
        state.clients.size > 1 -> strings.connectedMany(state.clients.size)
        else -> strings.waiting()
    }
}

/**
 * What `LinkService` does with each [LinkState]: draw the notification and hold or drop the locks — and,
 * since defect 270, only when that changes something.
 *
 * Every ping is a new state (`afterPing` stamps `receivedAtMillis`, which `MacLinkReading.isFresh` needs), so
 * acting on every state re-posted an identical notification and re-acquired a held wake lock about 720 times an
 * hour each. The rule here is defect 101's: post when the rendered text differs, not on a schedule.
 *
 * **Compared against what was last done, not what was last seen.** [shown] is set by both writers of the
 * notification — a successful [post] and `startForeground` ([drawn]) — and cleared when it is removed or a post
 * fails. [locksTaken] is set by [acquireLocks] and [releaseLocks], which every lock call in the service goes
 * through: the collector, the 20-minute re-arm, the timeout stop and `onDestroy`. So a release made outside the
 * collector is healed by the next ping, as it was, and "Starting…" drawn by a re-claim is replaced by the next ping.
 *
 * **Defect 205 is untouched.** The lock is taken when a state first shows a Mac connected and dropped when one first
 * shows none, as before; [rearmLoop] calls [acquireLocks] unconditionally every 20 minutes against the 60-minute
 * timeout, which is defect 61's design and again the only refresher.
 */
class LinkStateEffects(
    private val text: (LinkState) -> String,
    /** Posts the notification. True when it was posted; false when it could not be (no permission, `notify` threw). */
    private val post: (String) -> Boolean,
    private val takeLocks: () -> Unit,
    private val dropLocks: () -> Unit,
) {
    /** The text the notification is showing, as far as this service knows; null when unknown. */
    private var shown: String? = null

    /** Whether the locks were last taken (true) or dropped (false), by any caller; null before either. */
    private var locksTaken: Boolean? = null

    fun onState(state: LinkState) {
        val next = text(state)
        if (next != shown) shown = if (post(next)) next else null
        if (state.isConnected) {
            if (locksTaken != true) acquireLocks()
        } else {
            if (locksTaken != false) releaseLocks()
        }
    }

    /** Takes or re-arms the locks. Never deduplicated: the re-arm calls it on a held lock on purpose. */
    fun acquireLocks() {
        takeLocks()
        locksTaken = true
    }

    fun releaseLocks() {
        dropLocks()
        locksTaken = false
    }

    /** `startForeground` drew [text] in the notification. */
    fun drawn(text: String) {
        shown = text
    }

    /** The notification was removed (`stopForeground(REMOVE)`). */
    fun removed() {
        shown = null
    }
}

/**
 * Defect 61's re-arm: every [intervalMs], take the locks again if a Mac is connected, drop them if not.
 * Never deduplicated — a re-arm of a held lock is the point of it.
 */
suspend fun rearmLoop(intervalMs: Long, isConnected: () -> Boolean, acquire: () -> Unit, release: () -> Unit) {
    while (true) {
        delay(intervalMs)
        if (isConnected()) acquire() else release()
    }
}
