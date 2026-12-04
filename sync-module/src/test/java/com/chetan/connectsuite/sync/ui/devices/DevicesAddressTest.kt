package com.chetan.connectsuite.sync.ui.devices

import com.chetan.connectsuite.sync.SourceTree
import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * UI polish A5: the Mac's address sits on the Mac's card.
 *
 * Read on the SM-S938B, 2026-11-12: the This phone card showed `10.101.54.225`, which is
 * `macLink.address` — the same value the This Mac screen draws under the Mac. A chip under the
 * phone's name reads as the phone's address. *Encrypted* and the route are facts about the link and
 * stay in the hero.
 */
class DevicesAddressTest {

    private val screen: String =
        File(SourceTree.mainSources(), "com/chetan/connectsuite/sync/ui/devices/DevicesScreen.kt").readText()
    private val hero = screen.substringAfter("private fun ConnectionHero(").substringBefore("private fun PhoneGlyph(")
    private val card = screen.substringAfter("private fun YourMacCard(").substringBefore("// ───")

    @Test
    fun `control - the hero and the card were both found`() {
        assertTrue(hero.contains("\"THIS PHONE\""))
        assertTrue(card.contains("\"YOUR MAC\""))
    }

    @Test
    fun `the phone's card does not carry the Mac's address`() {
        assertFalse(hero.contains("macLink.address"))
    }

    @Test
    fun `the Mac's card carries it, only while connected`() {
        assertTrue(card.contains("val address = macLink.address"))
        assertTrue(card.contains("if (macLink.connected && address != null)"))
    }

    @Test
    fun `the link facts stay in the hero`() {
        assertTrue(hero.contains("FactChip(Icons.Outlined.Lock, \"Encrypted\")"))
        assertTrue(hero.contains("macLink.health.routeChip"))
    }
}
