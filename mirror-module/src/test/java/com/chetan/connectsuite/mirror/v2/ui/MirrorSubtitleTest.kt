package com.chetan.connectsuite.mirror.v2.ui

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * UI polish A8: Mirror carries a subtitle under its title, as Transfers and Clip do.
 *
 * Read on the SM-S938B, 2026-11-12: Transfers (*"Files sent between this phone and your Mac."*),
 * Clip and Feed each open with one line saying what the tab is for; Mirror went from its title
 * straight to a card reading *"Ready to mirror"*. The state card stays — it carries the waiting,
 * running and error phases — and the subtitle says what the tab is.
 */
class MirrorSubtitleTest {

    private val screen = File("src/main/java/com/chetan/connectsuite/mirror/v2/ui/MirrorScreen.kt").readText()
    private val clip = File("../sync-module/src/main/java/com/chetan/connectsuite/sync/ui/clipboard/ClipboardSection.kt").readText()

    @Test
    fun `control - the other tab's subtitle is found in the shape this test looks for`() {
        assertTrue(clip.contains("\"Copy on either device, paste on the other.\",\n                style = SidekickType.body,\n                color = SidekickColors.textBody,"))
    }

    @Test
    fun `the subtitle follows the title, in the same type and colour as the other tabs`() {
        val afterTitle = screen.substringAfter("Text(\"Mirror\", style = SidekickType.display").substringBefore("AnimatedContent(")
        assertTrue(afterTitle, afterTitle.contains("\"Show this phone's screen on your Mac.\",\n            style = SidekickType.body,\n            color = SidekickColors.textBody,"))
    }
}
