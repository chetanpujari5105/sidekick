package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.sync.SourceTree
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Defect 239 — a tap on the body of a clipboard notification did nothing.
 *
 * None of the three clipboard notifications carried a content intent, so only the action button responded,
 * and a body tap was reported as a Copy that never happened. The body now opens Sidekick at Clip.
 *
 * What the body tap must **not** do is dismiss an offer: an offered image over 1 MiB keeps only a
 * thumbnail in the history, so the notification's *Copy to this phone* is the only one there is — the
 * shape defect 237 was. A report ("on your clipboard") has nothing left to do and goes away.
 *
 * What this cannot reach: `Notification.Builder` and the `PendingIntent` (a `Context`). The source half below
 * holds the wiring to one place; the hardware reading (`dumpsys notification`, then a body tap) proves it.
 */
class ClipNotificationTapTest {

    @Test fun `an offer survives a body tap, a report does not`() {
        assertFalse("a body tap would dismiss the only Copy for an offered image", ClipNotificationTap.dismissesOnOpen(applied = false))
        assertTrue("a report stayed in the shade after it was opened", ClipNotificationTap.dismissesOnOpen(applied = true))
    }

    private val source by lazy {
        File(SourceTree.mainSources(), "com/chetan/connectsuite/sync/v2/ClipNotifications.kt").readText()
    }

    @Test fun `every clipboard notification is built in one place, and that place opens Clip`() {
        assertEquals("a clipboard notification is built outside the one helper", 1, Regex("""Notification\.Builder\(""").findAll(source).count())
        assertTrue("the helper sets no body tap", source.contains(".setContentIntent("))
        assertTrue(
            "the body tap does not ask for the Clip tab",
            source.contains("putExtra(NotificationChannels.EXTRA_OPEN_TAB, ClipNotificationTap.TAB_CLIP)"),
        )
        assertTrue("dismissal is not decided by the rule", source.contains("setAutoCancel(ClipNotificationTap.dismissesOnOpen("))
        assertFalse("a hard-coded auto-cancel is back", source.contains("setAutoCancel(true)"))
    }
}
