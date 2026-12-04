package com.chetan.connectsuite

import com.chetan.connectsuite.core.data.TrustedDeviceEntity
import com.chetan.connectsuite.core.model.DeviceType
import com.chetan.connectsuite.sync.ui.SyncSection
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * UI polish A6, the owner's decision of 2026-11-12: the Feed tab is hidden unless a phone-to-phone
 * pairing exists.
 *
 * Feed shows notifications mirrored from another Android phone paired with Sidekick (the v1 Sync
 * path). A Mac sends none, so for someone paired only with a Mac the tab was a screen that could
 * never fill, in the main nav — read on the SM-S938B the same day: *"Notifications mirrored here
 * from your paired devices"* over *"Nothing here yet"*.
 */
class FeedTabTest {

    private fun paired(type: DeviceType) = TrustedDeviceEntity(
        deviceId = "id-$type", name = "$type", type = type, certificate = "", fingerprint = "",
        pairedAtMillis = 0, lastSeenAtMillis = 0,
    )

    @Test
    fun `nothing paired, or only a Mac - no Feed`() {
        assertFalse(FeedTab.shown(emptyList()))
        assertFalse(FeedTab.shown(listOf(paired(DeviceType.DESKTOP))))
    }

    @Test
    fun `a paired phone or tablet - Feed, with or without a Mac beside it`() {
        assertTrue(FeedTab.shown(listOf(paired(DeviceType.PHONE))))
        assertTrue(FeedTab.shown(listOf(paired(DeviceType.DESKTOP), paired(DeviceType.TABLET))))
        // An untyped pairing is not a Mac; hiding a real phone-to-phone feed is the worse mistake.
        assertTrue(FeedTab.shown(listOf(paired(DeviceType.UNKNOWN))))
    }

    @Test
    fun `a hidden Feed is never the open section - it falls back to Devices`() {
        assertEquals(SyncSection.Devices, FeedTab.sectionFor(SyncSection.Notifications, feedShown = false))
        assertEquals(SyncSection.Notifications, FeedTab.sectionFor(SyncSection.Notifications, feedShown = true))
        assertEquals(SyncSection.Clipboard, FeedTab.sectionFor(SyncSection.Clipboard, feedShown = false))
    }

    @Test
    fun `the bar is drawn and selected from the filtered list, not the full one`() {
        val nav = File("src/main/java/com/chetan/connectsuite/AppNavigation.kt").readText()
        assertTrue(nav.contains("FeedTab.shown(trusted)"))
        assertTrue(nav.contains("items = bar.map { it.item }"))
        assertFalse(nav.contains("items = BAR.map"))
        assertFalse("selection indexes the drawn list", Regex("""BAR\.indexOfFirst""").containsMatchIn(nav))
        assertTrue(nav.contains("FeedTab.sectionFor("))
    }
}
