package com.chetan.connectsuite.sync.v2

import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.security.MessageDigest
import java.util.Base64

/**
 * `clip.image`: the limits and the payload shape (Phase D, step D1). `docs/protocol.md` → *Images —
 * the `clip.image` extension*, approved 2026-11-12. The Mac's twin is `desktop/src/shared/clipImage.test.ts`,
 * and the two state the same boundaries on purpose. Nothing here sends, receives or draws.
 */
class ClipImagePayloadsTest {

    private fun bytes(n: Int) = ByteArray(n) { ((it * 31 + 7) and 0xff).toByte() }
    private val thumb = ClipImagePayloads.ThumbSource(ClipImagePayloads.MIME_JPEG, 4, 2, bytes(40))
    private fun source(data: ByteArray, mime: String = ClipImagePayloads.MIME_PNG, t: ClipImagePayloads.ThumbSource = thumb) =
        ClipImagePayloads.ImageSource(mime, 1920, 1080, data, t, atMs = 1_794_425_769_204L, source = ClipboardPayloads.SOURCE_PHONE)

    private fun built(n: Int = 500): JsonObject =
        (ClipImagePayloads.build(source(bytes(n))) as ClipImagePayloads.Built.Ok).payload

    private fun JsonObject.with(key: String, value: kotlinx.serialization.json.JsonElement?): JsonObject =
        JsonObject(if (value == null) this - key else this + (key to value))

    @Test
    fun `the three sizes are the contract's numbers`() {
        assertEquals(8 * 1024 * 1024, ClipImagePayloads.MAX_BYTES)
        assertEquals(1024 * 1024, ClipImagePayloads.PREVIEW_MAX_BYTES)
        assertEquals(256, ClipImagePayloads.THUMB_MAX_EDGE)
        assertEquals(32 * 1024, ClipImagePayloads.THUMB_MAX_BYTES)
    }

    @Test
    fun `the size verdict, both sides of each boundary`() {
        val v = ClipImagePayloads::sizeVerdict
        assertEquals(ClipImagePayloads.SizeVerdict.WHOLE, v(ClipImagePayloads.PREVIEW_MAX_BYTES.toLong()))
        assertEquals(ClipImagePayloads.SizeVerdict.THUMB_ONLY, v(ClipImagePayloads.PREVIEW_MAX_BYTES + 1L))
        assertEquals(ClipImagePayloads.SizeVerdict.THUMB_ONLY, v(ClipImagePayloads.MAX_BYTES.toLong()))
        assertEquals(ClipImagePayloads.SizeVerdict.REFUSED, v(ClipImagePayloads.MAX_BYTES + 1L))
        assertEquals("an empty image is not an image", ClipImagePayloads.SizeVerdict.REFUSED, v(0L))
    }

    @Test
    fun `decodedLength is the decoded length, for every padding`() {
        for (n in listOf(1, 2, 3, 4, 5, 1000, 1001, 1002)) {
            assertEquals("n=$n", n.toLong(), ClipImagePayloads.decodedLength(Base64.getEncoder().encodeToString(bytes(n))))
        }
        assertNull(ClipImagePayloads.decodedLength("not base64!"))
        assertNull("a length that is not a multiple of 4", ClipImagePayloads.decodedLength("abc"))
    }

    @Test
    fun `the build carries the decoded length and its digest, not the base64's`() {
        val data = bytes(3000)
        val p = (ClipImagePayloads.build(source(data)) as ClipImagePayloads.Built.Ok).payload
        assertEquals("image", p["kind"]!!.jsonPrimitive.content)
        assertEquals(3000L, p["bytes"]!!.jsonPrimitive.long)
        val hex = MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }
        assertEquals(hex, p["sha256"]!!.jsonPrimitive.content)
        assertEquals(3000, Base64.getDecoder().decode(p["data"]!!.jsonPrimitive.content).size)
        assertFalse("`text` is absent from an image", "text" in p)
        assertEquals("image/jpeg", p["thumb"]!!.jsonObject["mime"]!!.jsonPrimitive.content)
    }

    @Test
    fun `an image at the limit is built, one byte over is refused, and nothing is cut`() {
        // Control: the base64 of an image AT the limit is ~10.7 MiB. A check measuring it would refuse this.
        assertTrue(ClipImagePayloads.build(source(ByteArray(ClipImagePayloads.MAX_BYTES))) is ClipImagePayloads.Built.Ok)
        assertEquals(
            ClipImagePayloads.Built.TooLarge(ClipImagePayloads.MAX_BYTES + 1L),
            ClipImagePayloads.build(source(ByteArray(ClipImagePayloads.MAX_BYTES + 1))),
        )
    }

    @Test
    fun `mime is png or jpeg and nothing else, for the image and its thumbnail`() {
        assertEquals(ClipImagePayloads.Built.UnsupportedFormat("image/heif"), ClipImagePayloads.build(source(bytes(10), mime = "image/heif")))
        assertEquals(ClipImagePayloads.Built.BadThumb, ClipImagePayloads.build(source(bytes(10), t = thumb.copy(mime = "image/webp"))))
        assertTrue("control: jpeg", ClipImagePayloads.build(source(bytes(10), mime = ClipImagePayloads.MIME_JPEG)) is ClipImagePayloads.Built.Ok)
    }

    @Test
    fun `a thumbnail over its bounds is refused by the builder, never shipped`() {
        assertEquals(ClipImagePayloads.Built.BadThumb, ClipImagePayloads.build(source(bytes(10), t = thumb.copy(data = bytes(ClipImagePayloads.THUMB_MAX_BYTES + 1)))))
        assertEquals(ClipImagePayloads.Built.BadThumb, ClipImagePayloads.build(source(bytes(10), t = thumb.copy(width = 257, height = 10))))
        assertTrue("control: exactly 256 on the long edge", ClipImagePayloads.build(source(bytes(10), t = thumb.copy(width = 256, height = 144))) is ClipImagePayloads.Built.Ok)
    }

    @Test
    fun `the thumbnail is never scaled up, and keeps the aspect ratio`() {
        assertEquals(100 to 50, ClipImagePayloads.thumbSize(100, 50))
        assertEquals(256 to 144, ClipImagePayloads.thumbSize(1920, 1080))
        assertEquals(144 to 256, ClipImagePayloads.thumbSize(1080, 1920))
        assertEquals("never zero", 256 to 1, ClipImagePayloads.thumbSize(4000, 1))
    }

    @Test
    fun `parse round-trips what the build made`() {
        val p = built(500)
        val parsed = ClipImagePayloads.parse(p) as ClipImagePayloads.Parsed.Ok
        assertEquals(500L, parsed.image.bytes)
        assertEquals(1920, parsed.image.width)
        assertEquals(p["sha256"]!!.jsonPrimitive.content, parsed.image.sha256)
    }

    @Test
    fun `parse refuses a malformed image as malformed, and never throws`() {
        val good = built(500)
        val broken = mapOf(
            "no data" to good.with("data", null),
            "data not base64" to good.with("data", JsonPrimitive("!!!!")),
            "width zero" to good.with("width", JsonPrimitive(0)),
            "height fractional" to good.with("height", JsonPrimitive(1.5)),
            "sha256 short" to good.with("sha256", JsonPrimitive("abc")),
            "bytes a string" to good.with("bytes", JsonPrimitive("500")),
            "no thumb" to good.with("thumb", null),
            "thumb not an object" to good.with("thumb", JsonPrimitive("x")),
            "thumb null" to good.with("thumb", JsonNull),
        )
        for ((name, payload) in broken) {
            assertEquals(name, ClipImagePayloads.Parsed.Malformed, ClipImagePayloads.parse(payload))
        }
        assertTrue("control: the unbroken payload parses", ClipImagePayloads.parse(good) is ClipImagePayloads.Parsed.Ok)
    }

    @Test
    fun `parse sorts an unknown mime and a non-image kind apart from a malformed one`() {
        val good = built(500)
        assertEquals(ClipImagePayloads.Parsed.UnsupportedFormat("image/heif"), ClipImagePayloads.parse(good.with("mime", JsonPrimitive("image/heif"))))
        assertEquals(ClipImagePayloads.Parsed.NotImage, ClipImagePayloads.parse(good.with("kind", JsonPrimitive("text"))))
    }

    @Test
    fun `parse refuses a declared size over the limit before looking at the data`() {
        val over = ClipImagePayloads.MAX_BYTES + 1L
        assertEquals(ClipImagePayloads.Parsed.TooLarge(over), ClipImagePayloads.parse(built(500).with("bytes", JsonPrimitive(over))))
    }
}
