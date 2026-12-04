package com.chetan.connectsuite.sync.v2

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * Phase D, D7 — the phone's arrival rule for an image (`docs/phase-d-clip-image-test-plan.md` §2.6).
 *
 * Driven through [ClipboardPayloads.pushGate] (what `ClipFeature.onPush` decides first), then
 * [ClipImageArrivals] (what it does with an accepted image) over a **real directory** standing in for
 * `cacheDir/clip`. "No file" is a check on the filesystem, beside a control that the directory itself is
 * listable — an absent file in a directory that cannot be read would be no reading at all.
 *
 * What this cannot reach: `FileProvider`, `ClipboardManager` and the notification. The clipboard write is
 * the `setClipboard` callback here, counted; in `ClipFeature` it is `FileProvider.getUriForFile` and
 * `setPrimaryClip`, unproven until hardware.
 */
class ClipImageArrivalTest {

    @get:Rule val tmp = TemporaryFolder()

    private val pixels = ByteArray(5000) { (it * 7 % 251).toByte() }

    private fun payload(mime: String = ClipImagePayloads.MIME_PNG, data: ByteArray = pixels): JsonObject {
        val built = ClipImagePayloads.build(
            ClipImagePayloads.ImageSource(
                mime = mime, width = 640, height = 480, data = data,
                thumb = ClipImagePayloads.ThumbSource(ClipImagePayloads.MIME_JPEG, 64, 48, ByteArray(60) { 3 }),
                atMs = 11L, source = ClipboardPayloads.SOURCE_MAC,
            ),
        )
        return (built as ClipImagePayloads.Built.Ok).payload
    }

    private fun accepted(p: JsonObject = payload()): ClipImagePayloads.Arriving {
        val gate = ClipboardPayloads.pushGate(p, nowMs = 20L)
        assertTrue("a sound image was refused: $gate", gate is ClipboardPayloads.PushGate.AcceptImage)
        return (gate as ClipboardPayloads.PushGate.AcceptImage).image
    }

    private class Rig(dir: File) {
        val writes = mutableListOf<File>()
        val store = ClipImageStore(dir)
        val arrivals = ClipImageArrivals(store) { file, _ -> writes += file }
        fun currents(dir: File): List<String> {
            val listed = dir.list()
            assertNotNull("control: the cache directory could not be listed, so an absence would mean nothing", listed)
            return listed!!.filter { it.startsWith("current.") }.sorted()
        }
    }

    @Test fun `D7 - a sound image is accepted with its bytes, meta and thumbnail, never refused as no text`() {
        val image = accepted()
        assertEquals(ClipImagePayloads.MIME_PNG, image.mime)
        assertEquals(640, image.width)
        assertEquals(5000L, image.bytes)
        assertArrayEquals(pixels, image.data)
        assertNotNull(image.thumb)
        assertEquals(ClipImagePayloads.sha256Hex(pixels), image.sha256)
    }

    @Test fun `D7 - a thumbnail the rule refuses still leaves the image, with no thumbnail`() {
        val p = payload()
        val badThumb = JsonObject(p + ("thumb" to JsonObject(mapOf("mime" to JsonPrimitive("image/gif"), "width" to JsonPrimitive(10), "height" to JsonPrimitive(10), "data" to JsonPrimitive("AAAA")))))
        val image = accepted(badThumb)
        assertNull(image.thumb)
        assertEquals(5000L, image.bytes)
    }

    @Test fun `D7 - auto-apply off - OFFER, the clipboard untouched and no current file until the tap`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        val out = rig.arrivals.arrive(accepted(), autoApply = { false }, undeliverable = { null })
        assertEquals(ClipArrival.OFFER, out.arrival)
        assertEquals(emptyList<String>(), rig.currents(dir))
        assertTrue("the clipboard was written for an offer", rig.writes.isEmpty())

        val tapped = rig.arrivals.tap(requireNotNull(out.offerKey))
        assertTrue(tapped is ClipImageArrivals.Tap.Applied)
        assertEquals(listOf("current.png"), rig.currents(dir))
        assertArrayEquals(pixels, File(dir, "current.png").readBytes())
        assertEquals(listOf(File(dir, "current.png")), rig.writes)
    }

    @Test fun `D7 - auto-apply on - APPLY, the file written and the clipboard pointed at it on arrival`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        val out = rig.arrivals.arrive(accepted(), autoApply = { true }, undeliverable = { null })
        assertEquals(ClipArrival.APPLY, out.arrival)
        assertNull(out.offerKey)
        assertEquals(listOf("current.png"), rig.currents(dir))
        assertEquals(1, rig.writes.size)
    }

    @Test fun `D7 - a phone that cannot notify keeps it only, in both settings - nothing written, nothing offered`() {
        for (auto in listOf(false, true)) {
            val dir = tmp.newFolder("clip-$auto")
            val rig = Rig(dir)
            val out = rig.arrivals.arrive(accepted(), autoApply = { auto }, undeliverable = { "notifications are off" })
            assertEquals(ClipArrival.KEEP_ONLY, out.arrival)
            assertEquals("notifications are off", out.reason)
            assertNull(out.offerKey)
            assertEquals(emptyList<String>(), rig.currents(dir))
            assertTrue(rig.writes.isEmpty())
        }
    }

    @Test fun `D7 - the setting is read at each arrival, not cached`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        var auto = false
        val first = rig.arrivals.arrive(accepted(), autoApply = { auto }, undeliverable = { null })
        auto = true
        val second = rig.arrivals.arrive(accepted(), autoApply = { auto }, undeliverable = { null })
        assertEquals(listOf(ClipArrival.OFFER, ClipArrival.APPLY), listOf(first.arrival, second.arrival))
    }

    @Test fun `D7 - the next image overwrites current, a jpeg replaces a png, and start-up deletes it`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        rig.arrivals.arrive(accepted(), autoApply = { true }, undeliverable = { null })
        val jpeg = ByteArray(3000) { 4 }
        rig.arrivals.arrive(accepted(payload(ClipImagePayloads.MIME_JPEG, jpeg)), autoApply = { true }, undeliverable = { null })
        assertEquals(listOf("current.jpg"), rig.currents(dir))
        assertArrayEquals(jpeg, File(dir, "current.jpg").readBytes())

        // A new process: the store's start-up rule, through the function that does it.
        ClipImageStore(dir).deleteAtStart()
        assertEquals(emptyList<String>(), rig.currents(dir))
    }

    @Test fun `D7 - one offer is held, a newer one replaces it, and the older tap says it is gone`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        val first = rig.arrivals.arrive(accepted(), autoApply = { false }, undeliverable = { null })
        val second = rig.arrivals.arrive(accepted(payload(data = ByteArray(4000) { 6 })), autoApply = { false }, undeliverable = { null })
        assertEquals(ClipImageArrivals.Tap.Gone, rig.arrivals.tap(requireNotNull(first.offerKey)))
        assertEquals(emptyList<String>(), rig.currents(dir))
        assertTrue(rig.arrivals.tap(requireNotNull(second.offerKey)) is ClipImageArrivals.Tap.Applied)
        assertEquals(ClipImageArrivals.Tap.Gone, rig.arrivals.tap(second.offerKey!!))
    }

    @Test fun `D7 - a text arrival that posts the notification ends the held image offer, and leaves the file`() {
        for (textArrival in listOf(ClipArrival.OFFER, ClipArrival.APPLY)) {
            val dir = tmp.newFolder("clip-text-$textArrival")
            val rig = Rig(dir)
            rig.arrivals.arrive(accepted(), autoApply = { true }, undeliverable = { null })
            val offered = rig.arrivals.arrive(accepted(payload(data = ByteArray(4000) { 6 })), autoApply = { false }, undeliverable = { null })
            assertTrue("released", rig.arrivals.textArrived(textArrival))
            assertEquals(ClipImageArrivals.Tap.Gone, rig.arrivals.tap(requireNotNull(offered.offerKey)))
            assertEquals("the applied image's file stays", listOf("current.png"), rig.currents(dir))
            assertArrayEquals(pixels, File(dir, "current.png").readBytes())
            assertEquals(false, rig.arrivals.textArrived(textArrival))
        }
    }

    @Test fun `D7 - a text arrival that posts nothing leaves the held image offer tappable`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        val offered = rig.arrivals.arrive(accepted(), autoApply = { false }, undeliverable = { null })
        assertEquals(false, rig.arrivals.textArrived(ClipArrival.KEEP_ONLY))
        assertTrue(rig.arrivals.tap(requireNotNull(offered.offerKey)) is ClipImageArrivals.Tap.Applied)
    }

    @Test fun `D7 - clear deletes the file and the held offer`() {
        val dir = tmp.newFolder("clip")
        val rig = Rig(dir)
        rig.arrivals.arrive(accepted(), autoApply = { true }, undeliverable = { null })
        val offered = rig.arrivals.arrive(accepted(), autoApply = { false }, undeliverable = { null })
        rig.arrivals.clear()
        assertEquals(emptyList<String>(), rig.currents(dir))
        assertEquals(ClipImageArrivals.Tap.Gone, rig.arrivals.tap(requireNotNull(offered.offerKey)))
    }
}
