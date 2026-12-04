package com.chetan.connectsuite.core.ui.components

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * A tab is announced once. The cell is one merged `selectable`, so every description inside it is
 * read aloud: an icon described by the label, beside the label drawn as text, made TalkBack say
 * "Transfers, Transfers" (read on the SM-S938B, 2026-11-12 — a `View` with `content-desc="Transfers"`
 * and a `TextView` with `text="Transfers"` under the same tab). The visible label is the name.
 */
class NavAccessibilityTest {

    private val cell = File("src/main/java/com/chetan/connectsuite/core/ui/components/SidekickBottomNav.kt")
        .readText().substringAfter("private fun NavCell(").substringBefore("object NavMotion")

    @Test
    fun `the icon is decoration, so the label is the only name`() {
        val icon = cell.substringAfter("Icon(").substringBefore(")")
        assertTrue(icon, icon.contains("contentDescription = null"))
        assertFalse(icon, icon.contains("contentDescription = item.label"))
    }

    @Test
    fun `the label is still drawn as text, so the tab keeps a name`() {
        assertTrue(cell.contains("Text(\n            item.label,"))
    }
}
