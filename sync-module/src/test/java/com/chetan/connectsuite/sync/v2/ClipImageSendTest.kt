package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.core.link.PendingReplies
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * Phase D, D8 — the phone's **Send image to Mac** (`docs/phase-d-clip-image-test-plan.md` §2.7). Calls the
 * production decision. What it cannot reach: the `ContentResolver` read, the decode and conversion, and
 * the bitmap encoder — `ClipFeature`'s half, proven on hardware or not at all.
 */
class ClipImageSendTest {

    private val pixels = ByteArray(5000) { (it * 11 % 251).toByte() }
    private var reads = 0
    private var encodes = 0
    private val fits: (Int, Int, String, Int) -> ByteArray? = { _, _, _, _ -> encodes++; ByteArray(900) { 2 } }

    private fun decide(
        hasMac: Boolean = true,
        negotiated: Boolean = true,
        read: ClipImageSend.Read = ClipImageSend.Read.Ok(ClipImagePayloads.MIME_PNG, 640, 480, pixels, alpha = false),
        mayEcho: (String) -> Boolean = { true },
        encode: (Int, Int, String, Int) -> ByteArray? = fits,
    ) = ClipImageSend.decide(hasMac, negotiated, { reads++; read }, mayEcho, encode, atMs = 77L)

    private fun refused(d: ClipImageSend.Decision) = (d as ClipImageSend.Decision.Refuse).sentence

    @Test fun `no Mac, or a Mac without clip image - refused before anything is read`() {
        assertEquals(ClipImageSend.NO_MAC, refused(decide(hasMac = false)))
        assertEquals(ClipImageSend.MAC_TOO_OLD, refused(decide(negotiated = false)))
        assertEquals("the clipboard was read for a send that could not happen", 0, reads)
        assertTrue("control: a possible send does read", decide() is ClipImageSend.Decision.Send)
        assertEquals(1, reads)
    }

    @Test fun `what the clipboard held decides the sentence`() {
        assertEquals(ClipImageSend.NO_IMAGE, refused(decide(read = ClipImageSend.Read.None)))
        assertEquals(ClipImageSend.SENSITIVE, refused(decide(read = ClipImageSend.Read.Sensitive)))
        assertEquals(
            "This image is in a format Sidekick can't copy (HEIF). Nothing was sent.",
            refused(decide(read = ClipImageSend.Read.Unsupported("image/heic"))),
        )
        assertEquals("WebP", ClipImageSend.formatName("image/webp"))
        assertEquals("HEIF", ClipImageSend.formatName("image/heif"))
        assertEquals("GIF", ClipImageSend.formatName("image/gif"))
    }

    @Test fun `over the limit says its size the way the Mac does, and nothing is thumbnailed`() {
        // The Mac's sentence for the same 9,562,658 bytes, read from its Activity pane on 2026-11-13.
        assertEquals(
            "This image is 9.1 MB. The clipboard can carry images up to 8 MB, so nothing was sent. Send it as a file instead.",
            refused(decide(read = ClipImageSend.Read.TooLarge(9_562_658))),
        )
        val over = ByteArray(ClipImagePayloads.MAX_BYTES + 1)
        assertEquals(ClipImageSend.tooLargeMessage(over.size.toLong()), refused(decide(read = ClipImageSend.Read.Ok(ClipImagePayloads.MIME_PNG, 10, 10, over, false))))
        assertEquals("a thumbnail was made for an image the limit refuses", 0, encodes)
    }

    @Test fun `exactly at the limit is sent`() {
        val at = ByteArray(ClipImagePayloads.MAX_BYTES)
        assertTrue(decide(read = ClipImageSend.Read.Ok(ClipImagePayloads.MIME_JPEG, 10, 10, at, false)) is ClipImageSend.Decision.Send)
    }

    @Test fun `no thumbnail that fits - refused`() {
        assertEquals(ClipImageSend.NO_PREVIEW, refused(decide(encode = { _, _, _, _ -> ByteArray(ClipImagePayloads.THUMB_MAX_BYTES + 1) })))
    }

    @Test fun `the image the Mac just sent is not sent back`() {
        var asked: String? = null
        assertEquals(ClipImageSend.ECHO, refused(decide(mayEcho = { asked = it; false })))
        assertEquals(ClipImagePayloads.sha256Hex(pixels), asked)
    }

    @Test fun `a send is kind image, origin manual, source phone, carrying these exact bytes`() {
        val d = decide() as ClipImageSend.Decision.Send
        val p = d.payload
        assertEquals(JsonPrimitive("image"), p["kind"])
        assertEquals(JsonPrimitive("manual"), p["origin"])
        assertEquals(JsonPrimitive(ClipboardPayloads.SOURCE_PHONE), p["source"])
        assertEquals(JsonPrimitive(ClipImagePayloads.sha256Hex(pixels)), p["sha256"])
        assertEquals(ClipImagePayloads.sha256Hex(pixels), d.sha256)
        assertArrayEquals(pixels, Base64.getDecoder().decode((p["data"] as JsonPrimitive).content))
        assertTrue(p["thumb"] is JsonObject)
        assertEquals(5000L, d.bytes)
        assertFalse("a text field on an image", p.containsKey("text"))
    }

    @Test fun `how the request ended - the Mac's error sentence is shown as it came`() {
        assertEquals(ClipImageSend.SENT, ClipImageSend.replySentence(PendingReplies.Reply.Ack(JsonObject(mapOf("offered" to JsonPrimitive(true))))))
        val damaged = "An image from your phone arrived damaged and was not copied. Send it again from the phone."
        assertEquals(damaged, ClipImageSend.replySentence(PendingReplies.Reply.Error("BAD_REQUEST", damaged)))
        assertEquals(ClipImageSend.NO_ANSWER, ClipImageSend.replySentence(PendingReplies.Reply.NoAnswer(PendingReplies.Why.TIMEOUT)))
        assertEquals(ClipImageSend.NO_ANSWER, ClipImageSend.replySentence(PendingReplies.Reply.NoAnswer(PendingReplies.Why.LINK_DROPPED)))
    }

    @Test fun `the button is drawn only for an image on the clipboard`() {
        assertTrue(ClipImageSend.showButton(listOf("image/png")))
        assertTrue(ClipImageSend.showButton(listOf("text/plain", "image/jpeg")))
        assertFalse(ClipImageSend.showButton(listOf("text/plain")))
        assertFalse(ClipImageSend.showButton(listOf("text/uri-list")))
        assertFalse(ClipImageSend.showButton(emptyList()))
    }

    @Test fun `the thumbnail steps quality down, then the edge, and gives up small`() {
        val tried = mutableListOf<String>()
        val t = ClipImageSend.makeThumb(1600, 1200, alpha = false) { w, h, mime, q ->
            tried += "$w×$h $mime q$q"
            if (q == 40) ByteArray(100) else ByteArray(ClipImagePayloads.THUMB_MAX_BYTES + 1)
        }!!
        assertEquals(listOf("256×192 image/jpeg q80", "256×192 image/jpeg q60", "256×192 image/jpeg q40"), tried)
        assertEquals(256 to 192, t.width to t.height)
        val png = ClipImageSend.makeThumb(300, 300, alpha = true) { w, _, mime, _ -> if (w <= 128) ByteArray(10) else ByteArray(ClipImagePayloads.THUMB_MAX_BYTES + 1).also { assertEquals(ClipImagePayloads.MIME_PNG, mime) } }!!
        assertEquals(ClipImagePayloads.MIME_PNG, png.mime)
        assertEquals(128, png.width)
        assertNull(ClipImageSend.makeThumb(300, 300, alpha = false) { _, _, _, _ -> null })
    }

    @Test fun `clip request answers an image with its thumbnail and no data key at all`() {
        val a = ClipImageSend.requestAnswer(ClipImageSend.Read.Ok(ClipImagePayloads.MIME_JPEG, 640, 480, pixels, false), fits, 9L)!!
        assertEquals(JsonPrimitive("image"), a["kind"])
        assertEquals(JsonPrimitive(640), a["width"])
        assertEquals(JsonPrimitive(5000L), a["bytes"])
        assertTrue("control: the thumbnail is there", a["thumb"] is JsonObject)
        assertFalse("data was carried in a clip.request answer", a.containsKey("data"))
        assertFalse("a digest was carried", a.containsKey("sha256"))
        val big = ClipImageSend.requestAnswer(ClipImageSend.Read.TooLarge(9_000_000), fits, 9L)!!
        assertEquals(JsonPrimitive(9_000_000L), big["bytes"])
        assertFalse(big.containsKey("data"))
        assertNull(ClipImageSend.requestAnswer(ClipImageSend.Read.None, fits, 9L))
    }
}
