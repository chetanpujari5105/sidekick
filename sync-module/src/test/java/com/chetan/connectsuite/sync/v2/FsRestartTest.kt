package com.chetan.connectsuite.sync.v2

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.io.InputStream
import java.io.OutputStream

/**
 * Defect 229 — **a push that "started at 0" appended the whole file after a stale partial, and was
 * then reported `verified=true`.**
 *
 * Measured on the SM-S938B, 2026-11-11: a 400 MB push was cut by turning the Mac's Wi-Fi off, the
 * phone kept a 167,510,016-byte partial, and the re-send logged *"starts at 0"*. It still opened the
 * partial in append mode, so the published file was **586,940,416 bytes** — 419,430,400 + 167,510,016
 * — while both ends said *checksum matched*, because the digest covered only the streamed bytes.
 *
 * Two guards, each reached through the production function rather than a copy of the rule:
 *  - [FsPartials.sinkFor] — offset 0 **replaces** the partial, offset > 0 appends to it;
 *  - [FsPartials.arrivalVerdict] with `onDisk` — a file holding more than was streamed is never Complete.
 *
 * And a third, because truncating is only safe on a partial that is provably ours:
 *  - [FsPartials.mayStartOver] — an unrecorded, non-empty partial in a shared folder is left alone.
 */
class FsRestartTest {

    /** A partial held in memory, with the same two open modes a real store offers. */
    private class MemoryPartial(initial: ByteArray) : FsPartial {
        var bytes: ByteArray = initial
            private set

        override val bytesOnDisk: Long get() = bytes.size.toLong()

        override fun append(): OutputStream = sink(keep = true)

        override fun restart(): OutputStream = sink(keep = false)

        private fun sink(keep: Boolean): OutputStream {
            val prefix = if (keep) bytes else ByteArray(0)
            return object : ByteArrayOutputStream() {
                init { write(prefix) }
                override fun close() { super.close(); bytes = toByteArray() }
            }
        }

        override fun read(): InputStream = ByteArrayInputStream(bytes)
        override fun commit(): FsPaths.Entry? = null
        override fun discardAsFailed(sidecar: String) { bytes = ByteArray(0) }
        override fun keep() = Unit
    }

    @Test
    fun `229 - a restart from zero writes the file from byte 0, never after the stale bytes`() {
        val stale = ByteArray(167) { 0x55 }
        val partial = MemoryPartial(stale)
        val file = ByteArray(400) { (it % 251).toByte() }

        FsPartials.sinkFor(partial, offset = 0L)!!.use { it.write(file) }

        assertEquals("the file must be exactly what was sent", 400L, partial.bytesOnDisk)
        assertArrayEquals(file, partial.bytes)
    }

    @Test
    fun `229 - a resume appends after the bytes already there`() {
        // The control: the other mode still appends, so the fix did not trade a corruption for a
        // resume that silently starts over.
        val partial = MemoryPartial(ByteArray(100) { 1 })
        FsPartials.sinkFor(partial, offset = 100L)!!.use { it.write(ByteArray(50) { 2 }) }
        assertEquals(150L, partial.bytesOnDisk)
        assertEquals(1, partial.bytes[99].toInt())
        assertEquals(2, partial.bytes[100].toInt())
    }

    @Test
    fun `229 - a file holding more than was streamed is never Complete, whatever the digest says`() {
        // The verbatim hardware case. Every streamed byte matched the agreed digest; the file did not.
        val verdict = FsPartials.arrivalVerdict(
            received = 419_430_400,
            agreed = 419_430_400,
            expectedSha = "029583031375",
            actualSha = "029583031375",
            onDisk = 586_940_416,
        )
        assertEquals(FsPartials.Arrival.Overrun(586_940_416, 419_430_400), verdict)
        assertFalse("an overrun file must not be kept", verdict.keepsPartial)
    }

    @Test
    fun `229 - a file the same length as what was streamed is judged as before`() {
        val verdict = FsPartials.arrivalVerdict(
            received = 400, agreed = 400, expectedSha = "aa", actualSha = "aa", onDisk = 400,
        )
        assertEquals(FsPartials.Arrival.Complete(verified = true), verdict)
    }

    @Test
    fun `229 - a stale, smaller disk length never fails a good arrival`() {
        // A SAF provider's SIZE column can lag the bytes. Only "more on disk than streamed" is the
        // corruption signature; a smaller reading is a slow index, not a lost file.
        val verdict = FsPartials.arrivalVerdict(
            received = 400, agreed = 400, expectedSha = "aa", actualSha = "aa", onDisk = 167,
        )
        assertEquals(FsPartials.Arrival.Complete(verified = true), verdict)
    }

    @Test
    fun `229 - an unrecorded partial in a shared folder is left alone rather than truncated`() {
        assertFalse(FsPartials.mayStartOver(partBytes = 4_096, recordedBytes = null, storeOwnsEveryPartial = false))
    }

    @Test
    fun `229 - starting over is allowed wherever the partial is provably ours or empty`() {
        assertTrue(FsPartials.mayStartOver(partBytes = 4_096, recordedBytes = null, storeOwnsEveryPartial = true))
        assertTrue(FsPartials.mayStartOver(partBytes = 4_096, recordedBytes = 1_000, storeOwnsEveryPartial = false))
        assertTrue(FsPartials.mayStartOver(partBytes = 0, recordedBytes = null, storeOwnsEveryPartial = false))
        assertTrue(FsPartials.mayStartOver(partBytes = null, recordedBytes = null, storeOwnsEveryPartial = false))
    }

    /*
     * The refusal for a stranger's partial is a sentence the Mac shows. The partial's name is
     * whatever another app chose, so it is not a value anybody reviewed — `PackageIdInProseTest` on
     * play/release-vc4 refuses exactly this interpolation. The sentence says what happened without
     * repeating the name.
     */
    @Test
    fun `229 - the foreign-partial refusal does not repeat the partial's name`() {
        val partName = "holiday-2026.mp4.part"
        val reason = FsFailure.ForeignPartial(partName).reason
        // Control: this is the foreign-partial sentence, not some other refusal.
        assertTrue(reason, reason.startsWith("Nothing was written:"))
        assertTrue(reason, reason.contains("another app's unfinished download"))
        assertFalse("the refusal names the partial: $reason", reason.contains(partName))
        assertFalse("the refusal names the file: $reason", reason.contains("holiday-2026"))
    }
}
