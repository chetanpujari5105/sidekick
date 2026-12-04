package com.chetan.connectsuite.sync.v2

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put

/**
 * The half of `clip.*` with no Android in it: the payload shapes, the size cap and the history. The
 * echo rule is [ClipEcho]'s and is not restated here.
 *
 * Separate for the reason `CLAUDE.md` gives by name — a JVM test that merely *references* an object
 * holding an Android static in a field initializer dies with `ExceptionInInitializerError`, and the
 * answer is never `returnDefaultValues = true`. [ClipFeature] is the half that touches
 * `ClipboardManager`, and it is the only file in this namespace that names one.
 *
 * ### What the measurement changed here
 *
 * Nothing about these shapes, and that is worth saying. The wall reading (`docs/testing.md` →
 * Slice 11) decided *when* the phone may read, not *what* it sends. The one thing it added is
 * [KIND_SENSITIVE] having a sibling that is not an error: three answers — text, empty, sensitive —
 * because collapsing any two of them tells a person something untrue about their own clipboard.
 */
object ClipboardPayloads {

    const val KIND_TEXT = "text"
    const val KIND_EMPTY = "empty"
    const val KIND_SENSITIVE = "sensitive"

    const val SOURCE_PHONE = "phone"
    const val SOURCE_MAC = "mac"

    /**
     * `clip.push` → `origin` (S7, defect 185): how the text reached this phone's sender code. The Mac
     * applies only [ORIGIN_CLIPBOARD] on arrival and **offers** everything else, including an absent
     * field. Set by [ClipRoute], never read from an intent.
     */
    const val ORIGIN_CLIPBOARD = "clipboard"
    const val ORIGIN_SELECTION = "selection"
    /** D8: an image the phone's owner sent with **Send image to Mac**. The Mac offers it, never applies it. */
    const val ORIGIN_MANUAL = "manual"

    /**
     * The two code paths that build a `clip.push`, and the `origin` each one stamps. An enum rather than
     * a string so the origin is a property of the **route**, not a value a caller passes — the exported
     * selection activity cannot reach [FOCUS] by supplying anything.
     */
    enum class ClipRoute(val logName: String, val origin: String) {
        /** `MainActivity` gained focus and this phone read its own clipboard — the documented sync. */
        FOCUS("focus", ORIGIN_CLIPBOARD),

        /** Another app handed text to `SendSelectionActivity` (`PROCESS_TEXT`, or `SEND` of a text type). */
        SELECTION("selection", ORIGIN_SELECTION),
    }

    /**
     * 64 KB of UTF-8, and an entry over it is **refused, never truncated**.
     *
     * A silently truncated clipboard entry is a corrupt paste — the same *looks complete and is
     * half there* symptom as defect 56's truncated push, on a surface where the person will not
     * find out until they paste it somewhere that matters. The refusal names the cap.
     *
     * Measured against UTF-8 bytes rather than `String.length` because the wire carries bytes: a
     * 40,000-character string of emoji is 160 KB on the socket and would sail past a length check.
     */
    const val MAX_TEXT_BYTES = 64 * 1024

    /** 20 entries per side. Small on purpose: see [History]. */
    const val HISTORY_MAX = 20

    fun byteLength(text: String): Int = text.toByteArray(Charsets.UTF_8).size

    fun tooLarge(text: String): Boolean = byteLength(text) > MAX_TEXT_BYTES

    /**
     * What an arriving `clip.push` may become on this phone, decided **before** anything is armed,
     * counted, stored or written (Phase D, D2 — `docs/phase-d-clip-image-test-plan.md` §2.2).
     *
     * Only `kind: "text"` with a text body is accepted. An image, a `hologram`, or a text push with no
     * body is refused with `BAD_REQUEST` and the sentence below; nothing reaches the history or the
     * clipboard, because [ClipFeature]'s `onPush` returns on a refusal before its first write. That
     * ordering is glue no JVM test reaches (`LinkLog` needs `android.util.Log`); this function is the
     * decision, and it is the one place the decision is made.
     *
     * **An image is refused here until the phone can receive one** (D7). Refused, never read as
     * empty text: an image turned into `""` would be applied to somebody's clipboard as nothing.
     *
     * **An image is checked first (D5)** — size, length and digest, [ClipImagePayloads.verifyArriving] —
     * so a damaged one is refused with [ClipImagePayloads.DAMAGED_MESSAGE] and leaves one refused entry
     * ([PushGate.Refuse.keep]) for the history, while a sound one still gets [NO_TEXT_MESSAGE] until D7.
     * The damaged sentence wins because it is the more specific truth: *copy it again* is advice that
     * will still be right once D7 lands, and *no text to offer* will not.
     */
    sealed interface PushGate {
        data class Accept(val text: String) : PushGate
        /** D7: an image whose size, length and digest checked out, with what the phone keeps of it. */
        class AcceptImage(val image: ClipImagePayloads.Arriving) : PushGate
        data class Refuse(val message: String, val why: Refusal, val keep: History.Item? = null) : PushGate
    }

    /** Which refusal, for the counters. Each has its own, so the log's denominators stay honest. */
    enum class Refusal { NO_TEXT, TEXT_TOO_LARGE, IMAGE_TOO_LARGE, IMAGE_DAMAGED, IMAGE_UNSUPPORTED }

    const val NO_TEXT_MESSAGE = "That clipboard entry had no text to offer."

    fun pushGate(payload: JsonObject, nowMs: Long): PushGate {
        val kind = (payload["kind"] as? JsonPrimitive)?.content ?: KIND_TEXT
        if (kind == ClipImagePayloads.KIND_IMAGE) {
            when (val arrival = ClipImagePayloads.verifyArriving(payload)) {
                is ClipImagePayloads.Arrival.TooLarge -> return PushGate.Refuse(
                    "That image is ${arrival.bytes} bytes; the limit is ${ClipImagePayloads.MAX_BYTES}. Nothing was kept.",
                    Refusal.IMAGE_TOO_LARGE,
                )
                is ClipImagePayloads.Arrival.Damaged -> return PushGate.Refuse(
                    ClipImagePayloads.DAMAGED_MESSAGE,
                    Refusal.IMAGE_DAMAGED,
                    keep = History.Item(kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = nowMs, source = SOURCE_MAC, damaged = true),
                )
                // D7: a sound image is accepted. Its mime and dimensions are read only now, after its
                // bytes checked out; a format outside the contract is refused and nothing is kept.
                is ClipImagePayloads.Arrival.Ok -> return when (val shape = ClipImagePayloads.arrivingOf(payload, arrival.data, nowMs)) {
                    is ClipImagePayloads.Shape.Ok -> PushGate.AcceptImage(shape.image)
                    is ClipImagePayloads.Shape.UnsupportedFormat ->
                        PushGate.Refuse(ClipImagePayloads.unsupportedMessage(shape.mime), Refusal.IMAGE_UNSUPPORTED)
                    ClipImagePayloads.Shape.Malformed -> PushGate.Refuse(
                        ClipImagePayloads.DAMAGED_MESSAGE,
                        Refusal.IMAGE_DAMAGED,
                        keep = History.Item(kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = nowMs, source = SOURCE_MAC, damaged = true),
                    )
                }
            }
        }
        val text = (payload["text"] as? JsonPrimitive)?.content
        if (kind != KIND_TEXT || text == null) return PushGate.Refuse(NO_TEXT_MESSAGE, Refusal.NO_TEXT)
        if (tooLarge(text)) {
            return PushGate.Refuse(
                "That clipboard entry is ${byteLength(text)} bytes; the limit is $MAX_TEXT_BYTES. Nothing was truncated.",
                Refusal.TEXT_TOO_LARGE,
            )
        }
        return PushGate.Accept(text)
    }

    /**
     * One entry, in either direction.
     *
     * `package` never appears without `appName`: a package id may be a machine handle and never the
     * only thing a person reads (defects 28 and 33). Both are optional — a clipboard does not always
     * name an owner — and an unknown owner means the fields are **absent**, never `"unknown"`.
     *
     * `text` is present only for [KIND_TEXT]. A `sensitive` entry carries no text by construction
     * rather than by a caller remembering to omit it.
     */
    /**
     * D10: the row `clip.history` sends. An image is **described** — `mime`, dimensions, size and the
     * thumbnail — and **never carries `data` or a digest**, the same rule as a `clip.request` answer; the
     * kept bytes are not reachable from a row at all. Everything else is [entry], as it always was.
     */
    fun historyEntry(item: History.Item): JsonObject {
        val image = item.image
        if (item.kind != ClipImagePayloads.KIND_IMAGE || image == null || item.damaged) {
            return entry(kind = item.kind, text = item.text, atMs = item.atMs, source = item.source, packageName = item.packageName, appName = item.appName)
        }
        return buildJsonObject {
            put("kind", ClipImagePayloads.KIND_IMAGE)
            put("mime", image.mime)
            if (image.width > 0) put("width", image.width)
            if (image.height > 0) put("height", image.height)
            if (image.bytes > 0) put("bytes", image.bytes)
            val thumb = image.thumb
            if (thumb != null && image.thumbMime != null && image.thumbWidth > 0 && image.thumbHeight > 0) {
                put(
                    "thumb",
                    buildJsonObject {
                        put("mime", image.thumbMime)
                        put("width", image.thumbWidth)
                        put("height", image.thumbHeight)
                        put("data", java.util.Base64.getEncoder().encodeToString(thumb))
                    },
                )
            }
            put("atMs", item.atMs)
            put("source", item.source)
        }
    }

    fun entry(
        kind: String,
        text: String?,
        atMs: Long,
        source: String,
        packageName: String? = null,
        appName: String? = null,
        origin: String? = null,
    ): JsonObject = buildJsonObject {
        put("kind", kind)
        if (kind == KIND_TEXT && text != null) put("text", text)
        put("atMs", atMs)
        put("source", source)
        if (origin != null) put("origin", origin)
        if (packageName != null) {
            put("package", packageName)
            put("appName", appName ?: packageName)
        }
    }

    /*
     * The echo rule used to live here, as `shouldSend`. It moved to [ClipEcho] when auto-apply
     * arrived, and it was *deleted* from here rather than kept as a delegating one-liner.
     *
     * A rule with two homes has one that is tested and one that is real, and nothing says which is
     * which until they disagree. `ClipboardPayloadsTest` covered this function and would have gone
     * on covering it after the shipping path stopped calling it — a green test over dead code reads
     * exactly like a green test over live code. `scripts/check-clip-echo.mjs` is what stops a third
     * home appearing on either side.
     */

    /**
     * A bounded, in-memory clipboard history.
     *
     * **In memory and nowhere else, on both sides.** Not Room, not a file. A clipboard history that
     * survives a reboot is a file full of other people's passwords sitting in app-private storage,
     * and "encrypt it" is not an answer because the key would live beside it. It is cleared on
     * disconnect — the rule the contact and thumbnail caches already follow — and a restart is a
     * clear.
     *
     * Duplicates **collapse to the most recent occurrence** rather than filling the list: copying
     * the same string three times is one thing that happened three times, and a history that shows
     * it three times has spent 15% of itself saying so.
     */
    class History(private val max: Int = HISTORY_MAX) {

        private val entries = ArrayDeque<Item>()

        /** One remembered entry. `text` is null for kinds that carry none. */
        data class Item(
            val kind: String,
            val text: String?,
            val atMs: Long,
            val source: String,
            val packageName: String? = null,
            val appName: String? = null,
            /**
             * An image entry's digest (Phase D). **Nothing sets it yet**: the phone stores no image until
             * D7. It exists now so the screen's row key ([ClipHistoryRows.keyOf]) is right before the
             * first image row can exist, rather than after one crashes the list.
             */
            val sha256: String? = null,
            /** An image the receiver refused as damaged (D5): drawn with the damaged sentence, never applied. */
            val damaged: Boolean = false,
            /** D7: what a held image entry keeps — its dimensions, size and thumbnail. **Never its data** until D10. */
            val image: ImageMeta? = null,
        )

        /** An image entry's description, and the thumbnail every list draws (≤ 256 px, ≤ 32 KiB). */
        class ImageMeta(
            val mime: String,
            val width: Int,
            val height: Int,
            val bytes: Long,
            val thumb: ByteArray?,
            val thumbMime: String?,
            /** The thumbnail's own pixels — `clip.history` sends them, and the Mac draws no thumbnail without them. */
            val thumbWidth: Int = 0,
            val thumbHeight: Int = 0,
            /** D10: this phone holds the image whole (≤ the 1 MiB preview cap), so the row can be copied again. */
            val kept: Boolean = false,
            /** D10: over the preview cap — the row keeps its thumbnail only and says so. */
            val tooLargeToKeep: Boolean = false,
        )

        val size: Int get() = synchronized(entries) { entries.size }

        /**
         * Remembers [item], newest first, and returns whether anything was stored.
         *
         * A [KIND_SENSITIVE] item is **never** stored and never was — the highest-value line in the
         * feature is the one that does not keep the password rather than the one that deletes it
         * well.
         */
        fun add(item: Item): Boolean {
            if (item.kind == KIND_SENSITIVE) return false
            synchronized(entries) {
                item.text?.let { text -> entries.removeAll { it.text == text } }
                // D10: an image collapses by its **verified** digest, as text does by its text. A damaged row
                // carries no proven digest, so it neither collapses nor is collapsed into.
                val key = imageKey(item)
                if (key != null) {
                    val gone = entries.filter { imageKey(it) == key }
                    entries.removeAll(gone)
                    gone.forEach { forget(it) }
                }
                entries.addFirst(item)
                while (entries.size > max) forget(entries.removeLast())
            }
            return true
        }

        /**
         * D10: the one way an image row enters, with the bytes it arrived or left with. At or under the
         * 1 MiB preview cap — judged on [data]'s own length, never a declared size — the bytes are kept
         * here, keyed by digest, and the row says `kept`; over it the row keeps its thumbnail and says so.
         * **The bytes are never on the [Item]**: rows reach the screen's state, and bytes must not.
         */
        fun addImage(item: Item, data: ByteArray?): Boolean {
            val sha = imageKey(item)
            val whole = sha != null && data != null &&
                ClipImagePayloads.sizeVerdict(data.size.toLong()) == ClipImagePayloads.SizeVerdict.WHOLE
            val meta = item.image?.let {
                ImageMeta(
                    it.mime, it.width, it.height, it.bytes, it.thumb, it.thumbMime, it.thumbWidth, it.thumbHeight,
                    kept = whole, tooLargeToKeep = data != null && !whole,
                )
            }
            synchronized(entries) {
                // Added first: a collapse into an older copy forgets that copy's bytes, then these are kept.
                add(item.copy(image = meta))
                if (whole) kept[sha!!] = Kept(item.image?.mime ?: ClipImagePayloads.MIME_PNG, data!!.copyOf())
            }
            return true
        }

        /** An image this phone holds whole. Never on a row. */
        class Kept(val mime: String, val data: ByteArray)

        private val kept = HashMap<String, Kept>()

        fun keptImage(sha256: String): Kept? = synchronized(entries) { kept[sha256] }

        val keptCount: Int get() = synchronized(entries) { kept.size }

        private fun imageKey(item: Item): String? =
            item.sha256?.takeIf { item.kind == ClipImagePayloads.KIND_IMAGE && !item.damaged }

        /** A row left — its kept bytes leave with it. */
        private fun forget(item: Item) {
            imageKey(item)?.let { kept.remove(it) }
        }

        fun newestFirst(limit: Int = max): List<Item> =
            synchronized(entries) { entries.take(limit.coerceIn(1, max)) }

        fun clear(): Int = synchronized(entries) {
            val had = entries.size
            entries.clear()
            kept.clear()
            had
        }
    }
}
