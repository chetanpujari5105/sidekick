package com.chetan.connectsuite

import com.chetan.connectsuite.core.data.TrustedDeviceEntity
import com.chetan.connectsuite.core.model.DeviceType
import com.chetan.connectsuite.sync.ui.SyncSection

/**
 * Whether the bottom nav carries Feed (UI polish A6, the owner's decision of 2026-11-12). Pure, so a
 * JVM test reaches the rule.
 *
 * Feed is the notification feed of the phone-to-phone (v1 Sync) path: it fills only from another
 * Android device paired with Sidekick. A Mac sends no notifications to the phone, so someone paired
 * only with a Mac had a tab that could never fill. The trust store holds both kinds of pairing, and a
 * Mac is the one `DESKTOP` row; anything else — `UNKNOWN` included — keeps the tab, because hiding
 * a real phone-to-phone pairing's feed is the worse mistake.
 */
internal object FeedTab {

    fun shown(trusted: List<TrustedDeviceEntity>): Boolean = trusted.any { it.type != DeviceType.DESKTOP }

    /** A hidden Feed is never the open section: the last pairing that needed it was just forgotten. */
    fun sectionFor(requested: SyncSection, feedShown: Boolean): SyncSection =
        if (requested == SyncSection.Notifications && !feedShown) SyncSection.Devices else requested
}
