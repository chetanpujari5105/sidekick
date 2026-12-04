package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.core.link.PendingReplies
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import java.util.Locale

/**
 * Phase D, D8 — the phone's one route for an image to the Mac: the **Send image to Mac** button
 * (`docs/protocol.md` → *Phone → Mac: manual send only*, and *The phone's image push is a request with a
 * reply*). The focus read never sends an image; `FocusSync` reads one as `NON_TEXT`.
 *
 * Everything here is pure, so a JVM test reaches it. What is not: reading the clip's bytes through the
 * `ContentResolver`, decoding and converting them, and drawing the thumbnail — `ClipFeature` does those
 * and hands this a [Read] and an `encode` function.
 */
object ClipImageSend {

    /** How long the phone waits for the Mac's answer, from the moment the frame is queued. */
    const val REPLY_TIMEOUT_MS = 15_000L

    // The contract's sentences, as written there.
    const val SENT = "Sent to your Mac. Click Copy there to use it."
    const val NO_ANSWER = "Your Mac did not answer, so the image may not have arrived."

    // New with D8 (owner's table, ruling f): the phone's side of the Mac's own refusals.
    const val NO_MAC = "No Mac is connected, so nothing was sent."
    const val MAC_TOO_OLD = "Your Mac's Sidekick can't receive images yet — update it on the Mac. Nothing was sent."
    const val NO_IMAGE = "There is no image on this phone's clipboard now, so nothing was sent."
    const val NO_PREVIEW = "Sidekick could not make a preview of this image, so nothing was sent."
    const val ECHO = "That is the image your Mac just sent — not sending it back."
    const val SENSITIVE = "The app that copied this image marked it private, so it was not sent."

    private const val MIB = 1024.0 * 1024.0

    /** The Mac's `imageTooLargeSentence`, digit for digit — one size rule, one way of saying it. */
    fun tooLargeMessage(bytes: Long): String =
        "This image is ${String.format(Locale.ROOT, "%.1f", bytes / MIB)} MB. The clipboard can carry images up to " +
            "${ClipImagePayloads.MAX_BYTES / (1024 * 1024)} MB, so nothing was sent. Send it as a file instead."

    fun formatMessage(format: String): String = "This image is in a format Sidekick can't copy ($format). Nothing was sent."

    /** The format's name for the sentence: `image/heic` → HEIF, `image/webp` → WebP. */
    fun formatName(mime: String): String = when (val sub = mime.substringAfter('/').lowercase(Locale.ROOT)) {
        "heic", "heif" -> "HEIF"
        "webp" -> "WebP"
        else -> sub.uppercase(Locale.ROOT)
    }

    /** Whether the button is drawn: the clip description, read at focus, carries an image type. */
    fun showButton(mimeTypes: List<String>): Boolean = mimeTypes.any { it.startsWith("image/") }

    /** What the Android half could make of the clipboard, already converted to PNG or kept as JPEG. */
    sealed interface Read {
        class Ok(val mime: String, val width: Int, val height: Int, val data: ByteArray, val alpha: Boolean) : Read
        /** Larger than the limit — known from its length, so it was never read whole. */
        data class TooLarge(val bytes: Long) : Read
        data class Unsupported(val mime: String) : Read
        data object Sensitive : Read
        data object None : Read
    }

    sealed interface Decision {
        class Send(val payload: JsonObject, val sha256: String, val bytes: Long) : Decision
        data class Refuse(val sentence: String, val why: String) : Decision
    }

    /**
     * The order is the point: nothing is read before the link and the negotiation say a send is possible,
     * and nothing is thumbnailed that the size rule refuses.
     */
    fun decide(
        hasMac: Boolean,
        negotiated: Boolean,
        read: () -> Read,
        mayEcho: (sha256: String) -> Boolean,
        encode: (width: Int, height: Int, mime: String, quality: Int) -> ByteArray?,
        atMs: Long,
    ): Decision {
        if (!hasMac) return Decision.Refuse(NO_MAC, "no Mac connected")
        if (!negotiated) return Decision.Refuse(MAC_TOO_OLD, "the Mac has not negotiated clip.image")
        val image = when (val r = read()) {
            is Read.Ok -> r
            is Read.TooLarge -> return Decision.Refuse(tooLargeMessage(r.bytes), "${r.bytes} bytes, over ${ClipImagePayloads.MAX_BYTES}")
            is Read.Unsupported -> return Decision.Refuse(formatMessage(formatName(r.mime)), "format ${r.mime} could not be converted")
            Read.Sensitive -> return Decision.Refuse(SENSITIVE, "the copying app flagged it sensitive")
            Read.None -> return Decision.Refuse(NO_IMAGE, "no image on the clipboard")
        }
        val bytes = image.data.size.toLong()
        if (ClipImagePayloads.sizeVerdict(bytes) == ClipImagePayloads.SizeVerdict.REFUSED) {
            return Decision.Refuse(tooLargeMessage(bytes), "$bytes bytes, over ${ClipImagePayloads.MAX_BYTES}")
        }
        val sha = ClipImagePayloads.sha256Hex(image.data)
        if (!mayEcho(sha)) return Decision.Refuse(ECHO, "the image the Mac just sent")
        val thumb = makeThumb(image.width, image.height, image.alpha, encode)
            ?: return Decision.Refuse(NO_PREVIEW, "no thumbnail fits ${ClipImagePayloads.THUMB_MAX_BYTES} bytes")
        val built = ClipImagePayloads.build(
            ClipImagePayloads.ImageSource(image.mime, image.width, image.height, image.data, thumb, atMs, ClipboardPayloads.SOURCE_PHONE),
        )
        return when (built) {
            is ClipImagePayloads.Built.Ok ->
                Decision.Send(JsonObject(built.payload + ("origin" to JsonPrimitive(ClipboardPayloads.ORIGIN_MANUAL))), sha, bytes)
            is ClipImagePayloads.Built.TooLarge -> Decision.Refuse(tooLargeMessage(built.bytes), "${built.bytes} bytes")
            is ClipImagePayloads.Built.UnsupportedFormat -> Decision.Refuse(formatMessage(formatName(built.mime)), "format ${built.mime}")
            ClipImagePayloads.Built.BadThumb -> Decision.Refuse(NO_PREVIEW, "the thumbnail failed the contract")
        }
    }

    /**
     * `clip.request` with an image on the clipboard (`docs/protocol.md` → *`clip.request` does not carry
     * images*): `kind: "image"` with `mime`, `width`, `height`, `bytes` and `thumb`, and **no `data`** — the
     * Mac draws *"tap Send image to Mac on the phone"*, which keeps phone → Mac manual from every entry
     * point. An image over the limit answers with its size alone. Null when there is no image to describe.
     */
    fun requestAnswer(read: Read, encode: (Int, Int, String, Int) -> ByteArray?, atMs: Long): JsonObject? {
        val fields = mutableMapOf<String, kotlinx.serialization.json.JsonElement>(
            "kind" to JsonPrimitive(ClipImagePayloads.KIND_IMAGE),
            "atMs" to JsonPrimitive(atMs),
            "source" to JsonPrimitive(ClipboardPayloads.SOURCE_PHONE),
        )
        when (read) {
            is Read.Ok -> {
                fields["mime"] = JsonPrimitive(read.mime)
                fields["width"] = JsonPrimitive(read.width)
                fields["height"] = JsonPrimitive(read.height)
                fields["bytes"] = JsonPrimitive(read.data.size.toLong())
                makeThumb(read.width, read.height, read.alpha, encode)?.let { t ->
                    fields["thumb"] = JsonObject(
                        mapOf(
                            "mime" to JsonPrimitive(t.mime),
                            "width" to JsonPrimitive(t.width),
                            "height" to JsonPrimitive(t.height),
                            "data" to JsonPrimitive(java.util.Base64.getEncoder().encodeToString(t.data)),
                        ),
                    )
                }
            }
            is Read.TooLarge -> fields["bytes"] = JsonPrimitive(read.bytes)
            else -> return null
        }
        return JsonObject(fields)
    }

    /** The phone's sentence for how the request ended. The Mac's error sentence is shown as it came. */
    fun replySentence(reply: PendingReplies.Reply): String = when (reply) {
        is PendingReplies.Reply.Ack -> SENT
        is PendingReplies.Reply.Error -> reply.message.ifBlank { NO_ANSWER }
        is PendingReplies.Reply.NoAnswer -> NO_ANSWER
    }

    /**
     * A thumbnail that always fits the contract — longest edge ≤ 256, ≤ 32 KiB — or null. The Mac's
     * `makeThumb`, ported: JPEG quality comes down first (80, 60, 40, 25), then the edge halves; PNG
     * (for an image with transparency) only steps its edge.
     */
    fun makeThumb(width: Int, height: Int, alpha: Boolean, encode: (Int, Int, String, Int) -> ByteArray?): ClipImagePayloads.ThumbSource? {
        var (w, h) = ClipImagePayloads.thumbSize(width, height)
        val mime = if (alpha) ClipImagePayloads.MIME_PNG else ClipImagePayloads.MIME_JPEG
        val qualities = if (alpha) listOf(100) else listOf(80, 60, 40, 25)
        while (true) {
            for (q in qualities) {
                val data = encode(w, h, mime, q)
                if (data != null && data.isNotEmpty() && data.size <= ClipImagePayloads.THUMB_MAX_BYTES) {
                    return ClipImagePayloads.ThumbSource(mime, w, h, data)
                }
            }
            if (maxOf(w, h) <= 16) return null
            w = maxOf(1, Math.round(w / 2.0).toInt())
            h = maxOf(1, Math.round(h / 2.0).toInt())
        }
    }
}
