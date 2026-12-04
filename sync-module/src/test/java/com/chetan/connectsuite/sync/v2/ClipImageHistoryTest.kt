package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.sync.ui.clipboard.ClipHistoryRows
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Phase D, D10 — image rows in the phone's history (`docs/phase-d-clip-image-test-plan.md`, row D10).
 *
 * Driven through the real [ClipboardPayloads.History] — the one place a row and its kept bytes enter and
 * leave together — [ClipboardPayloads.historyEntry], which `clip.history` sends, and [ClipHistoryRows],
 * which decides the screen's button. What this cannot reach: the file and `setPrimaryClip` a Copy ends in
 * (`ClipFeature.copyImageFromHistory`, a `Context`), which the hardware reading covers.
 */
class ClipImageHistoryTest {

    private val mib = 1024 * 1024

    private fun image(sha: String, atMs: Long = 1L, source: String = ClipboardPayloads.SOURCE_MAC, bytes: Long = 4000L) =
        ClipboardPayloads.History.Item(
            kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = atMs, source = source, sha256 = sha,
            image = ClipboardPayloads.History.ImageMeta(
                ClipImagePayloads.MIME_PNG, 640, 480, bytes, ByteArray(60) { 9 }, ClipImagePayloads.MIME_JPEG, thumbWidth = 64, thumbHeight = 48,
            ),
        )

    private fun text(t: String) = ClipboardPayloads.History.Item(kind = ClipboardPayloads.KIND_TEXT, text = t, atMs = 1L, source = ClipboardPayloads.SOURCE_MAC)

    @Test fun `D10 - exactly 1 MiB is kept whole, 1 MiB + 1 B keeps the thumbnail only, judged on the bytes handed over`() {
        val h = ClipboardPayloads.History()
        h.addImage(image("a".repeat(64), bytes = 1L), ByteArray(mib) { 1 })   // the declared size lies; the bytes decide
        h.addImage(image("b".repeat(64), bytes = 1L), ByteArray(mib + 1) { 2 })
        val (big, whole) = h.newestFirst()
        assertTrue("1 MiB was not kept whole", whole.image!!.kept)
        assertFalse(whole.image!!.tooLargeToKeep)
        assertFalse("1 MiB + 1 B was kept whole", big.image!!.kept)
        assertTrue(big.image!!.tooLargeToKeep)
        assertArrayEquals(ByteArray(mib) { 1 }, h.keptImage("a".repeat(64))!!.data)
        assertNull(h.keptImage("b".repeat(64)))
        assertEquals(1, h.keptCount)
    }

    @Test fun `D10 - the same image twice is one row, and its bytes survive the collapse`() {
        val h = ClipboardPayloads.History()
        h.addImage(image("c".repeat(64), atMs = 1L), ByteArray(100) { 3 })
        h.addImage(image("c".repeat(64), atMs = 2L), ByteArray(100) { 3 })
        assertEquals(1, h.size)
        assertEquals(2L, h.newestFirst().single().atMs)
        assertNotNull("the collapse dropped the bytes of the row it kept", h.keptImage("c".repeat(64)))
    }

    @Test fun `D10 - a damaged row never evicts a kept image, whatever digest it claimed`() {
        val h = ClipboardPayloads.History()
        h.addImage(image("d".repeat(64)), ByteArray(100) { 4 })
        // The receiver's damaged row carries no digest (ClipboardPayloads.pushGate) — and one that did is still not a match.
        h.add(ClipboardPayloads.History.Item(kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = 2L, source = ClipboardPayloads.SOURCE_MAC, damaged = true, sha256 = "d".repeat(64)))
        assertEquals(2, h.size)
        assertNotNull(h.keptImage("d".repeat(64)))
    }

    @Test fun `D10 - the bytes leave with their row - pushed out by the 21st entry, and on clear`() {
        val h = ClipboardPayloads.History()
        h.addImage(image("e".repeat(64)), ByteArray(100) { 5 })
        repeat(ClipboardPayloads.HISTORY_MAX) { h.add(text("t$it")) }
        assertEquals(0, h.newestFirst().count { it.kind == ClipImagePayloads.KIND_IMAGE })
        assertEquals("bytes outlived their row", 0, h.keptCount)

        h.addImage(image("f".repeat(64)), ByteArray(100) { 6 })
        assertEquals(1, h.keptCount)
        h.clear()
        assertEquals("clear left bytes behind", 0, h.keptCount)
    }

    @Test fun `D10 - clip history describes an image with its thumbnail and never carries data or a digest`() {
        val row = ClipboardPayloads.historyEntry(image("g".repeat(64)))
        assertEquals(JsonPrimitive("image"), row["kind"])
        assertEquals(JsonPrimitive(640), row["width"])
        assertEquals(JsonPrimitive(4000L), row["bytes"])
        val thumb = row["thumb"] as? JsonObject
        assertNotNull("control: the thumbnail is there", thumb)
        assertEquals(JsonPrimitive(64), thumb!!["width"])
        assertFalse("data was carried in a clip.history row", row.containsKey("data"))
        assertFalse("a digest was carried in a clip.history row", row.containsKey("sha256"))
        // Control: a text row is the entry it always was.
        assertEquals(JsonPrimitive("hello"), ClipboardPayloads.historyEntry(text("hello"))["text"])
    }

    @Test fun `D10 - a kept image row gets Copy, a thumbnail-only row says why it has none, and the text slot is untouched`() {
        val h = ClipboardPayloads.History()
        h.add(text("newest text from the Mac"))
        h.addImage(image("h".repeat(64), atMs = 3L), ByteArray(100) { 7 })
        h.addImage(image("i".repeat(64), atMs = 4L), ByteArray(mib + 1) { 8 })
        val rows = ClipHistoryRows.of(h.newestFirst(), lastReceivedApplied = false)
        val (tooBig, kept, textRow) = rows
        assertEquals(ClipHistoryRows.Action.NONE, tooBig.action)
        assertTrue(ClipHistoryRows.noteOf(tooBig.item)!!.endsWith("Too large to keep here — copy it again to send it again."))
        assertEquals(ClipHistoryRows.Action.COPY_IMAGE_TO_PHONE, kept.action)
        assertFalse(ClipHistoryRows.noteOf(kept.item)!!.contains("Too large"))
        // Ruling (e)'s slot is the newest Mac TEXT; an image above it does not take it.
        assertEquals(ClipHistoryRows.Action.COPY_TO_PHONE, textRow.action)
    }
}
