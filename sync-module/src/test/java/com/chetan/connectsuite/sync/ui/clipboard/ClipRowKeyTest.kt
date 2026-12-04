package com.chetan.connectsuite.sync.ui.clipboard

import com.chetan.connectsuite.sync.v2.ClipImagePayloads
import com.chetan.connectsuite.sync.v2.ClipboardPayloads
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Phase D, D2: the phone list's row key. A repeated `LazyColumn` key is a crash, so the assertion is that
 * every key in a real list is distinct. Inputs go through the real [ClipboardPayloads.History], because its
 * de-duplication is by text and an image has none — so it keeps two copies of one image, and the key has
 * to separate them.
 *
 * **What this cannot reach:** Compose. That the screen passes [ClipHistoryRows.keyOf] as its key is one line
 * in `ClipboardSection.kt`, read in the source. And nothing on the phone stores an image entry until D7;
 * these entries are built by hand with the fields D7 will fill, which is the honest limit of a D2 test.
 */
class ClipRowKeyTest {

    private fun image(sha: String, atMs: Long) = ClipboardPayloads.History.Item(
        kind = ClipImagePayloads.KIND_IMAGE,
        text = null,
        atMs = atMs,
        source = ClipboardPayloads.SOURCE_MAC,
        sha256 = sha,
    )

    private fun text(t: String, atMs: Long, source: String = ClipboardPayloads.SOURCE_PHONE) =
        ClipboardPayloads.History.Item(kind = ClipboardPayloads.KIND_TEXT, text = t, atMs = atMs, source = source)

    private fun keys(items: List<ClipboardPayloads.History.Item>): List<String> =
        ClipHistoryRows.of(items, lastReceivedApplied = false).mapIndexed { i, row -> ClipHistoryRows.keyOf(row, i) }

    private fun assertDistinct(keys: List<String>) =
        assertEquals("repeated key in $keys", keys.size, keys.toSet().size)

    @Test
    fun `the same image copied twice is two keys when a list holds both`() {
        // From D10 the history collapses an image by its digest (docs/protocol.md: duplicates collapse to the
        // most recent occurrence), so — as with texts below — the key must not lean on that: the list here is
        // built without it, the case of the same image reaching the screen at two times.
        assertDistinct(keys(listOf(image("a".repeat(64), 2_000L), image("a".repeat(64), 1_000L))))
    }

    @Test
    fun `D10 - the history itself keeps one row for the same image twice, the newest`() {
        val history = ClipboardPayloads.History()
        history.add(image("a".repeat(64), 1_000L))
        history.add(image("a".repeat(64), 2_000L))
        assertEquals(listOf(2_000L), history.newestFirst().map { it.atMs })
    }

    @Test
    fun `identical texts do not collide even when the list holds both`() {
        // History collapses identical texts; the key must not lean on that, so the list here is built
        // without it — the case of two identical texts reaching the screen from two sources.
        assertDistinct(keys(listOf(text("same", 2_000L, ClipboardPayloads.SOURCE_MAC), text("same", 1_000L))))
    }

    @Test
    fun `a mixed list - images, texts, empty and an unknown kind - has no repeated key`() {
        val history = ClipboardPayloads.History()
        history.add(text("one", 1_000L))
        history.add(image("b".repeat(64), 2_000L))
        history.add(ClipboardPayloads.History.Item(kind = ClipboardPayloads.KIND_EMPTY, text = null, atMs = 3_000L, source = ClipboardPayloads.SOURCE_PHONE))
        history.add(ClipboardPayloads.History.Item(kind = "hologram", text = null, atMs = 3_000L, source = ClipboardPayloads.SOURCE_MAC))
        history.add(image("b".repeat(64), 4_000L))
        history.add(ClipboardPayloads.History.Item(kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = 4_000L, source = ClipboardPayloads.SOURCE_MAC))
        assertDistinct(keys(history.newestFirst()))
    }
}
