package com.chetan.connectsuite.sync.ui.devices

import com.chetan.connectsuite.sync.SourceTree
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * UI polish A4: the home screen says Connected once and offers one way to start mirroring.
 *
 * Read on the SM-S938B, 2026-11-12: the header pill *"Connected · 10 ms"*, the hero's *"Connected
 * to Chetans-MacBook-Pro"* and the Your Mac card's *"Connected"* — three statements of one fact —
 * and Mirror reachable three ways (the hero's Start mirroring, a Mirror quick action, and the Mirror
 * tab), with four quick actions repeating the bottom nav. The header pill is the one live surface
 * (the defect 96 rule); the hero's button is the one start.
 */
class DevicesSaysItOnceTest {

    private val screen: String =
        File(SourceTree.mainSources(), "com/chetan/connectsuite/sync/ui/devices/DevicesScreen.kt").readText()
    private val route: String =
        File(SourceTree.mainSources(), "com/chetan/connectsuite/sync/ui/SyncRoute.kt").readText()

    @Test
    fun `the hero says nothing about the link while it is up`() {
        assertNull(DevicesCopy.heroLinkLine(connected = true, macName = "Chetans-MacBook-Pro"))
    }

    @Test
    fun `the hero still says what is wrong when the link is not up`() {
        assertEquals(
            "Paired with Chetans-MacBook-Pro · waiting for it to connect",
            DevicesCopy.heroLinkLine(connected = false, macName = "Chetans-MacBook-Pro"),
        )
        assertEquals("No Mac paired yet", DevicesCopy.heroLinkLine(connected = false, macName = null))
    }

    @Test
    fun `the screen draws the hero line from that rule and states Connected nowhere itself`() {
        assertTrue(screen.contains("DevicesCopy.heroLinkLine("))
        assertFalse(screen.contains("\"Connected to "))
        assertFalse(screen.contains("\"Connected\""))
    }

    @Test
    fun `the header pill is the one live status`() {
        assertEquals(1, Regex("""LinkHealthPill\(""").findAll(screen).count())
        val card = screen.substringAfter("private fun YourMacCard(").substringBefore("// ───")
        assertFalse("the Your Mac card carries no second status", card.contains("StatusPill("))
    }

    @Test
    fun `one way to start mirroring on this screen, and no quick actions repeating the nav`() {
        assertEquals(1, Regex("""text = "Start mirroring"""").findAll(screen).count())
        assertFalse(screen.contains("QuickAction"))
        assertFalse(screen.contains("\"Quick actions\""))
        assertFalse(route.contains("QuickAction"))
    }
}
