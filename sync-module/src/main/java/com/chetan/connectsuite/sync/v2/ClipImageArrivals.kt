package com.chetan.connectsuite.sync.v2

import java.io.File
import java.util.UUID

/**
 * What the phone does with an image that passed the receiver's checks (Phase D, D7) — the arrival rule
 * `docs/protocol.md` gives text, unchanged, plus the one file.
 *
 * - **OFFER** (`clipboardAutoApply` off): the image is **held in memory** until the tap. Nothing is
 *   written to disk and the clipboard is not touched — the file is written at **apply** time, never at
 *   offer time, so an offer nobody taps puts nothing on disk.
 * - **APPLY** (on): written to [ClipImageStore] and the clipboard pointed at it, on arrival.
 * - **KEEP_ONLY** (the phone cannot notify): neither, in both settings.
 *
 * **One** image offer is held at a time: a newer one replaces it, which bounds what an unanswered offer
 * can hold to one 8 MiB image. A tap on a replaced or cleared offer is [Tap.Gone], and says so.
 *
 * Both inputs are functions, read **at the moment of the arrival**, so a setting flipped between two
 * arrivals governs the second. [setClipboard] is the Android half — a `FileProvider` URI and
 * `setPrimaryClip` in `ClipFeature` — and is the only thing here that is not plain Kotlin.
 */
class ClipImageArrivals(
    private val store: ClipImageStore,
    private val setClipboard: (file: File, mime: String) -> Unit,
) {
    data class Outcome(val arrival: ClipArrival, val offerKey: String?, val reason: String?)

    sealed interface Tap {
        data class Applied(val image: ClipImagePayloads.Arriving) : Tap
        data object Gone : Tap
    }

    private var held: Pair<String, ClipImagePayloads.Arriving>? = null

    @Synchronized
    fun arrive(image: ClipImagePayloads.Arriving, autoApply: () -> Boolean, undeliverable: () -> String?): Outcome {
        val reason = undeliverable()
        val arrival = ClipArrival.of(autoApply = autoApply(), canNotify = reason == null)
        return when (arrival) {
            ClipArrival.APPLY -> {
                apply(image)
                Outcome(arrival, null, null)
            }
            ClipArrival.OFFER -> {
                val key = UUID.randomUUID().toString()
                held = key to image
                Outcome(arrival, key, null)
            }
            ClipArrival.KEEP_ONLY -> Outcome(arrival, null, reason)
        }
    }

    /** The tap on an offer's notification. Applies the held image if [key] is still the one held. */
    @Synchronized
    fun tap(key: String): Tap {
        val (heldKey, image) = held ?: return Tap.Gone
        if (heldKey != key) return Tap.Gone
        held = null
        apply(image)
        return Tap.Applied(image)
    }

    /**
     * A **text** arrival, with the arrival rule's answer for it. One that posts the clipboard notification
     * (OFFER or APPLY) replaces the image offer's only tap, so the held image is released here rather than
     * kept with no way to reach it (`docs/protocol.md` → *A newer arrival of either kind ends it*). The
     * file is not touched — an applied image may still be what the clipboard points at. KEEP_ONLY posts
     * nothing and changes nothing. Returns whether an offer was released, for the log line.
     */
    @Synchronized
    fun textArrived(arrival: ClipArrival): Boolean {
        if (arrival == ClipArrival.KEEP_ONLY || held == null) return false
        held = null
        return true
    }

    /** Clear: the file and the held offer both go. */
    @Synchronized
    fun clear(): Boolean {
        held = null
        return store.clear()
    }

    /** D10: a kept image from the history, through the same file and the same clipboard write as an arrival. */
    @Synchronized
    fun applyBytes(mime: String, data: ByteArray) {
        setClipboard(store.write(mime, data), mime)
    }

    private fun apply(image: ClipImagePayloads.Arriving) {
        val file = store.write(image.mime, image.data)
        setClipboard(file, image.mime)
    }
}
