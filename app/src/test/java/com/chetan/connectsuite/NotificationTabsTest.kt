package com.chetan.connectsuite

import com.chetan.connectsuite.sync.ui.SyncSection
import com.chetan.connectsuite.sync.v2.ClipNotificationTap
import com.chetan.connectsuite.sync.v2.ReceivedFileNotifications
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Defect 239 — a clipboard notification's body tap opens Clip.
 *
 * Clip, like Transfers, is a *section* of the Sync host rather than a route of its own, so a requested tab has
 * to be turned into a section before the host is opened. That decision used to be an `if` inside a
 * `LaunchedEffect`, out of any test's reach; it is [NotificationTabs.syncSectionFor] now, and the source check
 * below holds `AppNavigation` to calling it.
 */
class NotificationTabsTest {

    @Test fun `the clipboard notification lands on Clip`() {
        assertEquals(SyncSection.Clipboard, NotificationTabs.syncSectionFor(ClipNotificationTap.TAB_CLIP))
    }

    @Test fun `a received file still lands on Transfers - the control`() {
        assertEquals(SyncSection.Transfers, NotificationTabs.syncSectionFor(ReceivedFileNotifications.TAB_TRANSFERS))
    }

    @Test fun `a top-level route, an unknown tab and no tab select no section`() {
        assertNull(NotificationTabs.syncSectionFor("mirror"))
        assertNull(NotificationTabs.syncSectionFor("nonsense"))
        assertNull(NotificationTabs.syncSectionFor(null))
    }

    @Test fun `AppNavigation asks the rule rather than restating it`() {
        val nav = File("src/main/java/com/chetan/connectsuite/AppNavigation.kt").readText()
        assertTrue("AppNavigation does not route requested tabs through NotificationTabs", nav.contains("NotificationTabs.syncSectionFor(requestedTab)"))
    }
}
