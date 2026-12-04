package com.chetan.connectsuite.sync.v2

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.security.MessageDigest
import java.util.Base64

/**
 * `clip.image`: the limits and the payload shape. Phase D, step D1 (`docs/phase-d-clip-image-test-plan.md`).
 *
 * The contract is `docs/protocol.md` → *Images — the `clip.image` extension*, approved 2026-11-12.
 * Only what that section fixes as numbers and shapes lives here. Nothing sends, receives, converts or
 * draws with it yet, and nothing calls it.
 *
 * The Mac has the same rules in `desktop/src/shared/clipImage.ts`. They are duplicated rather than
 * shared, as [ClipboardPayloads] explains for text. No Android type appears here, so a JVM test can
 * reach all of it.
 */
object ClipImagePayloads {

    const val KIND_IMAGE = "image"
    const val MIME_PNG = "image/png"
    const val MIME_JPEG = "image/jpeg"
    val MIMES = setOf(MIME_PNG, MIME_JPEG)

    /** The largest image sent at all: 8 MiB **decoded**. Base64 makes it ~10.7 MiB, inside the 16 MiB frame. */
    const val MAX_BYTES = 8 * 1024 * 1024

    /** The largest image a history keeps whole. Above it the entry keeps the thumbnail only. */
    const val PREVIEW_MAX_BYTES = 1024 * 1024

    /** The thumbnail's longest edge. Made by the sender, never scaled up. */
    const val THUMB_MAX_EDGE = 256

    /** The thumbnail's largest decoded size. */
    const val THUMB_MAX_BYTES = 32 * 1024

    enum class SizeVerdict { WHOLE, THUMB_ONLY, REFUSED }

    fun sizeVerdict(bytes: Long): SizeVerdict = when {
        bytes <= 0 || bytes > MAX_BYTES -> SizeVerdict.REFUSED
        bytes <= PREVIEW_MAX_BYTES -> SizeVerdict.WHOLE
        else -> SizeVerdict.THUMB_ONLY
    }

    private val BASE64 = Regex("^[A-Za-z0-9+/]*={0,2}$")
    private val SHA256 = Regex("^[0-9a-f]{64}$")

    /**
     * The decoded length of a base64 string, without decoding it, or null when it is not base64. The
     * limits are on decoded bytes; a check against the string's length would refuse an image a third
     * under the limit.
     */
    fun decodedLength(b64: String): Long? {
        if (b64.length % 4 != 0 || !BASE64.matches(b64)) return null
        val pad = when {
            b64.endsWith("==") -> 2
            b64.endsWith("=") -> 1
            else -> 0
        }
        return b64.length / 4L * 3 - pad
    }

    /** The thumbnail's size: longest edge at most 256, never scaled up, never zero. */
    fun thumbSize(width: Int, height: Int): Pair<Int, Int> {
        val long = maxOf(width, height)
        if (long <= THUMB_MAX_EDGE) return width to height
        val scale = THUMB_MAX_EDGE.toDouble() / long
        return maxOf(1, Math.round(width * scale).toInt()) to maxOf(1, Math.round(height * scale).toInt())
    }

    data class ThumbSource(val mime: String, val width: Int, val height: Int, val data: ByteArray)

    data class ImageSource(
        val mime: String,
        val width: Int,
        val height: Int,
        val data: ByteArray,
        val thumb: ThumbSource,
        val atMs: Long,
        val source: String,
    )

    sealed interface Built {
        data class Ok(val payload: JsonObject) : Built
        data class TooLarge(val bytes: Long) : Built
        data class UnsupportedFormat(val mime: String) : Built
        data object BadThumb : Built
    }

    /**
     * Builds the payload, or refuses. **Nothing is ever cut down to fit**: an image over the limit is
     * a refusal carrying its size, so the sender can say how large it was.
     */
    fun build(src: ImageSource): Built {
        if (src.mime !in MIMES) return Built.UnsupportedFormat(src.mime)
        val bytes = src.data.size.toLong()
        if (sizeVerdict(bytes) == SizeVerdict.REFUSED) return Built.TooLarge(bytes)
        val t = src.thumb
        if (t.mime !in MIMES || t.data.isEmpty() || t.data.size > THUMB_MAX_BYTES || maxOf(t.width, t.height) > THUMB_MAX_EDGE) {
            return Built.BadThumb
        }
        val b64 = Base64.getEncoder()
        return Built.Ok(
            buildJsonObject {
                put("kind", KIND_IMAGE)
                put("mime", src.mime)
                put("width", src.width)
                put("height", src.height)
                put("bytes", bytes)
                put("sha256", sha256Hex(src.data))
                put("data", b64.encodeToString(src.data))
                put(
                    "thumb",
                    buildJsonObject {
                        put("mime", t.mime)
                        put("width", t.width)
                        put("height", t.height)
                        put("data", b64.encodeToString(t.data))
                    },
                )
                put("atMs", src.atMs)
                put("source", src.source)
            },
        )
    }

    fun sha256Hex(data: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(data).joinToString("") { "%02x".format(it) }

    data class Thumb(val mime: String, val width: Int, val height: Int, val data: String)

    data class Image(
        val mime: String,
        val width: Int,
        val height: Int,
        val bytes: Long,
        val sha256: String,
        val data: String,
        val thumb: Thumb,
        val atMs: Long,
        val source: String,
    )

    sealed interface Parsed {
        data class Ok(val image: Image) : Parsed
        data object NotImage : Parsed
        data object Malformed : Parsed
        data class UnsupportedFormat(val mime: String) : Parsed
        data class TooLarge(val bytes: Long) : Parsed
    }

    /**
     * Reads an arriving payload's **shape**, and never throws. It does not check that the data's
     * length and digest match what is declared; that is the receiver's check (D5), made before
     * anything is written. The declared size is checked **before** the data is looked at.
     */
    fun parse(payload: JsonObject): Parsed {
        if (str(payload, "kind") != KIND_IMAGE) return Parsed.NotImage
        val mime = payload["mime"]
        if (mime !is JsonPrimitive || !mime.isString) return Parsed.Malformed
        if (mime.content !in MIMES) return Parsed.UnsupportedFormat(mime.content)
        val bytes = whole(payload, "bytes") ?: return Parsed.Malformed
        if (bytes > MAX_BYTES) return Parsed.TooLarge(bytes)
        val width = positiveInt(payload, "width")
        val height = positiveInt(payload, "height")
        if (bytes <= 0 || width == null || height == null) return Parsed.Malformed
        val sha = str(payload, "sha256")?.takeIf { SHA256.matches(it) } ?: return Parsed.Malformed
        val data = str(payload, "data")?.takeIf { decodedLength(it) != null } ?: return Parsed.Malformed
        val t = payload["thumb"] as? JsonObject ?: return Parsed.Malformed
        val tMime = str(t, "mime")?.takeIf { it in MIMES } ?: return Parsed.Malformed
        val tWidth = positiveInt(t, "width") ?: return Parsed.Malformed
        val tHeight = positiveInt(t, "height") ?: return Parsed.Malformed
        val tData = str(t, "data")?.takeIf { decodedLength(it) != null } ?: return Parsed.Malformed
        val atMs = whole(payload, "atMs") ?: return Parsed.Malformed
        val source = str(payload, "source")
            ?.takeIf { it == ClipboardPayloads.SOURCE_PHONE || it == ClipboardPayloads.SOURCE_MAC }
            ?: return Parsed.Malformed
        return Parsed.Ok(Image(mime.content, width, height, bytes, sha, data, Thumb(tMime, tWidth, tHeight, tData), atMs, source))
    }

    /**
     * The phone's sentence for an image that failed the receiver's length or digest check — the
     * contract's own wording (`docs/protocol.md`, the sentence table). Sent as the `BAD_REQUEST`
     * message and drawn on the refused history entry.
     */
    /** D10, the contract's sentence for a history row that kept only the thumbnail. */
    const val NOT_KEPT_MESSAGE = "Too large to keep here — copy it again to send it again."

    const val DAMAGED_MESSAGE = "An image from your Mac arrived damaged and was not copied. Copy it again on the Mac."

    /** What an arriving image turned out to be (D5). Only its size, length and digest — never its thumbnail. */
    sealed interface Arrival {
        class Ok(val data: ByteArray) : Arrival
        data class TooLarge(val bytes: Long) : Arrival
        data class Damaged(val why: String) : Arrival
    }

    /**
     * The receiver's check, made **before anything is written**, in the Mac's order
     * (`verifyArrivingImage` in `desktop/src/shared/clipImage.ts`): the declared `bytes` first, so an
     * over-limit image is refused **without its data being decoded**; then the length from the base64
     * alone, so a sender that sends more than it declared is refused without decoding either; only then
     * decode and compare the SHA-256 — compared even when the length matched.
     *
     * `java.util.Base64` and `MessageDigest`, never `android.util.Base64`, so a JVM test reaches it.
     */
    fun verifyArriving(payload: JsonObject): Arrival {
        val bytes = whole(payload, "bytes")?.takeIf { it > 0 } ?: return Arrival.Damaged("shape")
        if (bytes > MAX_BYTES) return Arrival.TooLarge(bytes)
        val sha = str(payload, "sha256")?.takeIf { SHA256.matches(it) } ?: return Arrival.Damaged("shape")
        val b64 = str(payload, "data") ?: return Arrival.Damaged("shape")
        val length = decodedLength(b64) ?: return Arrival.Damaged("shape")
        if (length != bytes) return Arrival.Damaged("length")
        val data = Base64.getDecoder().decode(b64)
        if (sha256Hex(data) != sha) return Arrival.Damaged("digest")
        return Arrival.Ok(data)
    }

    /**
     * An image that passed [verifyArriving], with what the phone keeps of it (D7). [data] is the decoded,
     * digest-checked bytes; [thumb] is `null` when the sender's thumbnail fails the thumbnail rule, and the
     * entry is kept anyway — the contract: *a receiver that cannot decode it still keeps the entry*.
     */
    class Arriving(
        val mime: String,
        val width: Int,
        val height: Int,
        val bytes: Long,
        val sha256: String,
        val data: ByteArray,
        val thumb: ByteArray?,
        val thumbMime: String?,
        val atMs: Long,
        /** The thumbnail's pixels, so `clip.history` can describe it (D10); 0 when there is no thumbnail. */
        val thumbWidth: Int = 0,
        val thumbHeight: Int = 0,
    )

    /** What [arrivingOf] makes of a payload whose bytes already checked out. */
    sealed interface Shape {
        class Ok(val image: Arriving) : Shape
        data class UnsupportedFormat(val mime: String) : Shape
        data object Malformed : Shape
    }

    /**
     * Reads the rest of an arriving image once [verifyArriving] has passed it (D7): the mime must be one
     * the contract allows and the dimensions positive, or nothing is kept. The thumbnail is held to the
     * thumbnail rule — mime, edge ≤ [THUMB_MAX_EDGE], ≤ [THUMB_MAX_BYTES] decoded — and dropped, not
     * refused, when it fails.
     */
    fun arrivingOf(payload: JsonObject, data: ByteArray, nowMs: Long): Shape {
        val mime = str(payload, "mime") ?: return Shape.Malformed
        if (mime !in MIMES) return Shape.UnsupportedFormat(mime)
        val width = positiveInt(payload, "width") ?: return Shape.Malformed
        val height = positiveInt(payload, "height") ?: return Shape.Malformed
        val sha = str(payload, "sha256") ?: return Shape.Malformed
        val t = payload["thumb"] as? JsonObject
        val tMime = t?.let { str(it, "mime") }?.takeIf { it in MIMES }
        val tEdgeOk = t != null &&
            (positiveInt(t, "width") ?: Int.MAX_VALUE) <= THUMB_MAX_EDGE &&
            (positiveInt(t, "height") ?: Int.MAX_VALUE) <= THUMB_MAX_EDGE
        val tData = t?.let { str(it, "data") }?.takeIf { (decodedLength(it) ?: Long.MAX_VALUE) <= THUMB_MAX_BYTES }
        val thumb = if (tMime != null && tEdgeOk && tData != null) runCatching { Base64.getDecoder().decode(tData) }.getOrNull() else null
        return Shape.Ok(
            Arriving(
                mime = mime, width = width, height = height, bytes = data.size.toLong(), sha256 = sha, data = data,
                thumb = thumb, thumbMime = if (thumb != null) tMime else null,
                atMs = whole(payload, "atMs") ?: nowMs,
                thumbWidth = if (thumb != null) positiveInt(t!!, "width") ?: 0 else 0,
                thumbHeight = if (thumb != null) positiveInt(t!!, "height") ?: 0 else 0,
            ),
        )
    }

    /** The phone's sentence for an image in a format the contract does not carry. Sent as the `BAD_REQUEST` message. */
    fun unsupportedMessage(mime: String): String = "That image is in a format this phone can't take ($mime). Nothing was kept."

    private fun str(o: JsonObject, key: String): String? =
        (o[key] as? JsonPrimitive)?.takeIf { it.isString }?.content

    /** A JSON integer, never a string holding one and never a fraction. */
    private fun whole(o: JsonObject, key: String): Long? {
        val p = o[key] as? JsonPrimitive ?: return null
        if (p.isString) return null
        return p.content.toLongOrNull()
    }

    private fun positiveInt(o: JsonObject, key: String): Int? =
        whole(o, key)?.takeIf { it in 1..Int.MAX_VALUE }?.toInt()
}
