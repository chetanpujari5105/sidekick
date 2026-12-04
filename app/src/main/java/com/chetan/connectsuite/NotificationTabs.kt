package com.chetan.connectsuite

import com.chetan.connectsuite.sync.ui.SyncSection
import com.chetan.connectsuite.sync.v2.ClipNotificationTap
import com.chetan.connectsuite.sync.v2.ReceivedFileNotifications

/**
 * A tab a notification asked for, as a section of the Sync host — or null when it is not one.
 *
 * Transfers and Clip are sections of `SyncRoute` rather than routes of their own, so `AppNavigation` selects
 * the section and then opens the host. Out of the `LaunchedEffect` so a test can reach it (defect 239).
 */
internal object NotificationTabs {
    fun syncSectionFor(tab: String?): SyncSection? = when (tab) {
        ReceivedFileNotifications.TAB_TRANSFERS -> SyncSection.Transfers
        ClipNotificationTap.TAB_CLIP -> SyncSection.Clipboard
        else -> null
    }
}
