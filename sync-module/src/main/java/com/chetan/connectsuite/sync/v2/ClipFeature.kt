package com.chetan.connectsuite.sync.v2

import android.content.ClipData
import android.content.ClipDescription
import android.content.ClipboardManager
import android.content.Context
import com.chetan.connectsuite.core.app.AppForeground
import com.chetan.connectsuite.core.data.SettingsStore
import com.chetan.connectsuite.core.link.ControlSession
import com.chetan.connectsuite.core.link.LinkLog
import com.chetan.connectsuite.core.link.LinkServer
import com.chetan.connectsuite.core.link.MessageHandler
import com.chetan.connectsuite.core.protocol.Capability
import com.chetan.connectsuite.core.protocol.Envelope
import com.chetan.connectsuite.core.protocol.ErrorCode
import com.chetan.connectsuite.core.protocol.MessageType
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.flow.StateFlow
import kotlinx.serialization.json.JsonArray
import kotlinx.serialization.json.add
import kotlinx.serialization.json.buildJsonArray
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.put
import android.net.Uri
import androidx.core.content.FileProvider
import java.io.File
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * The clipboard's three verbs, built to what the platform actually permits on this device.
 *
 * ### The measurement this is shaped by
 *
 * `docs/testing.md` → **Slice 11**, 2026-09-01. `ClipboardManager.getPrimaryClip` is refused unless
 * the calling app is **focused** — 90 of 90 samples refused with our AccessibilityService bound, 60
 * of 60 with it disabled, over clips proven readable with focus half a second earlier, and every
 * refusal carrying the platform's own line: *"application is not in focus nor is it a system
 * service"*. `OnPrimaryClipChangedListener` never fires backgrounded either. **Writes are
 * unrestricted.**
 *
 * So this feature is asymmetric because the device is:
 *
 *  - **Mac → phone** works whenever the link is up. [onPush] never needs the app on screen.
 *  - **Phone → Mac** happens only in the moment the app is focused, which is [onWindowFocused] —
 *    somebody copies in another app and comes back here. There is no observer and no background
 *    read, and `clip.request` from a backgrounded phone answers [ErrorCode.PHONE_NOT_FOREGROUND]
 *    rather than pretending the clipboard is empty.
 *
 * The documented AccessibilityService exception does **not** operate here, which is why nothing in
 * this file consults it.
 *
 * ### Two rules that are not obvious from the payloads
 *
 * **An arriving entry is offered by default, and applied only if the person asked for that.**
 * `SettingsStore.clipboardAutoApply` decides, and it is **off** — not out of caution but because of
 * the same measurement this file is built on. The Mac applies what arrives and can afford to: it
 * reads its own clipboard first, keeps what it is about to overwrite, and offers Restore. **This
 * phone cannot**, because it may not read its clipboard while unfocused — so it cannot see what it
 * would destroy, cannot put it back, and what it destroys is often not in the history either (a
 * clip copied while this app was backgrounded was never read). Auto-apply here is the one write in
 * the feature with no undo and no witness. Some people will want it anyway; nobody should get it
 * without asking.
 *
 * **Nothing here logs clipboard text, at any level.** `LinkLog` writes to a rotating file on disk,
 * so a handler written the way every other handler in this repo is written would put people's
 * passwords there while the history was scrupulously in memory. Lengths, kinds, the sensitive flag
 * and the counters — never the content.
 */
object ClipFeature {

    val handledTypes: Set<String> = setOf(
        MessageType.CLIP_PUSH,
        MessageType.CLIP_REQUEST,
        MessageType.CLIP_HISTORY,
    )

    /** A fourth kind, and it is a success rather than an error — see [readClip]. */
    const val KIND_TOO_LARGE = "too_large"

    @Volatile
    private var installed = false

    @Volatile
    private var link: LinkServer? = null

    private val history = ClipboardPayloads.History()

    /**
     * The echo interlock, and the whole of what stops two clipboards writing each other in a
     * circle. One home — see [ClipEcho] — so `ClipEchoTest` can drive the rule against an
     * adversarial peer rather than model it, and so this file holds no clipboard text of its own to
     * compare against.
     *
     * It became load-bearing when auto-apply landed. Before that a person was the rate limiter on
     * both ends, and a loop that needs a human to press a button once per hop is not a loop.
     */
    private val echo = ClipEcho()

    /**
     * The echo interlock for images, keyed by `sha256` — **the same `ClipEcho`**, a second instance, so a
     * digest and a text never meet in one comparison (`docs/protocol.md` → *Echo*). Armed by every image
     * that arrives; D8's button asks it before sending one.
     */
    private val imageEcho = ClipEcho()

    /** D7: the image arrival rule and the one file. Built on first use, because it needs the cache directory. */
    @Volatile
    private var imageArrivals: ClipImageArrivals? = null

    /** The start-up deletion of `cacheDir/clip/current.*` runs once per process. */
    private val imageStoreSwept = AtomicBoolean(false)

    private val sent = AtomicLong(0)
    private val received = AtomicLong(0)

    /**
     * Applied beside received, because a count with no denominator is not evidence.
     *
     * With auto-apply off these differ by every entry nobody tapped, which is the number that says
     * whether the offer is being used or ignored — and with it on they should track, so a gap is
     * the setting not taking effect. Neither reading exists without both numbers.
     */
    private val applied = AtomicLong(0)
    private val refusedNotFocused = AtomicLong(0)
    private val refusedSensitive = AtomicLong(0)
    private val refusedTooLarge = AtomicLong(0)
    /** Images refused by the receiver's checks (D5): over the limit, or damaged. */
    private val refusedImage = AtomicLong(0)

    /** One count per [FocusSync.Reason], every reason printed — zeros included — on every focus line. */
    private val focusTally = ReasonTally(FocusSync.Reason.entries)

    /** One count per way a start of `SendSelectionActivity` ended, the same rule. */
    private val selectionTally = ReasonTally(SelectionSend.Counted.entries)

    /** What the phone's own Clipboard card draws. Text included: it never leaves the device. */
    data class PhoneState(
        val lastSentPreview: String? = null,
        val lastSentAtMs: Long = 0L,
        val lastReceivedPreview: String? = null,
        val lastReceivedAtMs: Long = 0L,
        /** Whether the last arriving entry reached the clipboard, so the card names what happened. */
        val lastReceivedApplied: Boolean = false,
        /**
         * Every entry this phone is holding, newest first — the same list [onHistory] hands the
         * Mac, and the same list, not a second one assembled for this screen.
         *
         * It carries text, and that is the same decision the previews two fields up already are:
         * this never leaves the device, is never written to storage, and is never logged. The
         * history it projects refuses a [ClipboardPayloads.KIND_SENSITIVE] entry at `add` time, so
         * a flagged clip cannot reach this field for the screen to have to remember to filter.
         *
         * **There was an honesty argument for withholding it and it does not survive contact with
         * the code.** The Mac has shown all twenty entries since the feature shipped; the phone
         * that holds them showed their *count*. Nothing about the wall this feature is built on —
         * the phone may not read its clipboard while unfocused — says anything about displaying
         * what the phone already has.
         */
        val history: List<ClipboardPayloads.History.Item> = emptyList(),
        val linkUp: Boolean = false,
        /**
         * D8: the clipboard's description carried an image type at the last focus — the only moment the
         * phone may look — so **Send image to Mac** is drawn. Left as it was when the read is refused.
         */
        val clipboardHasImage: Boolean = false,
        /** D8: a press is waiting for the Mac's answer; the button is disabled meanwhile. */
        val imageSending: Boolean = false,
        /** D8: what the last press came to, in the sentence the person reads. */
        val imageSendNote: String? = null,
    ) {
        /**
         * **Derived, never stored.** It was a stored `Int` beside nothing, and the moment the list
         * arrived it would have become the second of two fields expressing one fact — which
         * `CLAUDE.md` records as the shape that gets cleared apart (defect 97: `lastError` assigned
         * in four places and cleared in none). A `get()` cannot drift from the list it counts.
         */
        val historySize: Int get() = history.size
    }

    private val _state = MutableStateFlow(PhoneState())
    val state: StateFlow<PhoneState> = _state

    /**
     * **The only thing that assigns [_state], so the published history cannot go stale.**
     *
     * Every write re-projects [history] rather than accepting a caller's idea of it. The
     * alternative — each site remembering to pass the list along with whatever it came to change —
     * is the status island's two writers again: five call sites, one of them eventually updating a
     * preview and leaving the entries as they were, and a screen that disagrees with the wire for
     * the rest of the session.
     *
     * What no JVM test can see is that all five sites call *this*: `LinkLog.i` reaches
     * `android.util.Log`, so merely touching [onLinkDropped] from a unit test throws. The decisions
     * are tested where they live — `ClipHistoryRowsTest` and `ClipboardPayloadsTest` — and this
     * glue is stated as unreached rather than covered by a test that models it.
     */
    private fun publish(update: (PhoneState) -> PhoneState) {
        _state.value = update(_state.value).copy(history = history.newestFirst())
    }

    private fun tally(): String =
        "${sent.get()} sent / ${received.get()} received / ${applied.get()} of ${received.get()} applied / " +
            "${refusedNotFocused.get()} refused-unfocused / " +
            "${refusedSensitive.get()} refused-sensitive / ${refusedTooLarge.get()} refused-too-large / " +
            "${refusedImage.get()} images refused since start"

    fun install(context: Context, server: LinkServer) {
        if (installed) return
        installed = true
        link = server
        val app = context.applicationContext
        handledTypes.forEach { type -> server.register(type, handlerFor(type, app)) }
        // D7, `docs/protocol.md`: the clipboard image file is deleted when the app next starts.
        if (imageStoreSwept.compareAndSet(false, true)) {
            val had = runCatching { imageStoreOf(app).deleteAtStart() }
                .onFailure { LinkLog.w("clip", "Could not delete the previous clipboard image at start", it) }
                .getOrDefault(false)
            LinkLog.i("clip", "Start-up: clipboard image file ${if (had) "deleted" else "absent — nothing to delete"}")
        }

        // Chained rather than assigned: MediaFeature already owns this sink for the bulk channel,
        // and a second feature overwriting it would silently take the first one's teardown with it.
        // The history is cleared only when the *last* Mac goes, because two Macs are structurally
        // possible even if nobody has run two.
        val previous = server.sessionEndedSink
        server.sessionEndedSink = { session ->
            previous?.invoke(session)
            if (server.anyLiveSession() == null) onLinkDropped()
        }
        server.refreshCapabilities()
        LinkLog.i(
            "clip",
            "Clipboard feature installed with all ${handledTypes.size} verbs; phone reads are " +
                "focus-gated on this platform, writes are not; capabilities now: " +
                "${server.capabilities.current().sorted()}",
        )
    }

    fun uninstall(server: LinkServer) {
        if (!installed) return
        installed = false
        handledTypes.forEach(server::unregister)
        link = null
        server.refreshCapabilities()
    }

    /**
     * Cleared on disconnect, the rule the contact and thumbnail caches already follow.
     *
     * An entry held against a Mac that has gone is a claim this phone cannot still stand behind,
     * and the count is logged because a clear that removed nothing and a clear that removed twenty
     * things are different events.
     */
    fun onLinkDropped() {
        val had = history.clear()
        // The interlock is **not** fully cleared with the history, and that distinction is the fix
        // for a bounce nobody had seen: `linkDropped` drops what this side last sent and keeps what
        // it last received. Clearing both would let the next focus read back a clip the Mac gave
        // this phone and send it home, where a Mac that auto-applies writes it over whatever the
        // person copied in the meantime. One hop, terminating, silently destroying live work. See
        // `ClipEcho` and `ClipEchoTest`'s last case.
        echo.linkDropped()
        publish { PhoneState() }
        LinkLog.i("clip", "Link dropped; cleared $had clipboard entries — ${tally()}")
    }

    // --- phone → Mac, and the only moment it is legal ---------------------------------------------

    /**
     * Called from `MainActivity.onWindowFocusChanged(true)` — the one moment this app may look at
     * the clipboard.
     *
     * This is the whole phone-to-Mac path. There is no observer to hook and no background read to
     * take; a person copies something in another app, comes back to ConnectSuite, and this runs.
     */
    fun onWindowFocused(context: Context) {
        // Every focus event ends in exactly one named reason, logged with the counts of all of them.
        // Before 2026-10-07 four of these exits returned without a word, and stage D's A4 — a focus with
        // no clipboard event on either side — could not be diagnosed from either log (`FocusSync`).
        val server = link
        var clip: Clip? = null
        val reason = FocusSync.decide(
            installed = server != null,
            read = {
                clip = readClip(context.applicationContext)
                // D8: whether to draw the button, from the description alone — the image itself is read
                // only when the button is pressed.
                clip?.let { held -> publish { it.copy(clipboardHasImage = held.hasImage) } }
                readOf(clip)
            },
            hasLiveSession = { server?.anyLiveSession() != null },
            echo = { echo.maySend(clip?.text.orEmpty(), ClipEcho.Trigger.AUTOMATIC) },
        )
        focusTally.record(reason)

        // **Report the effect, not the stimulus** — this repo's own probe rule, and it belongs in
        // product code for the same reason. `broadcast` over zero sessions returns normally and
        // delivers nothing, so an earlier version of this counted a send, armed the interlock, and drew
        // "Sent to your Mac" for an entry no Mac ever saw. Observed 2026-09-01: the phone read its
        // clipboard on focus at 18:53:57 and the Mac connected at 18:54:13, sixteen seconds later.
        //
        // Worse than a wrong number: the interlock would then suppress the *real* send when a Mac did
        // arrive, because the text had not changed. The feature would look broken exactly once,
        // for the person whose phone was open before their Mac was. So NO_LINK counts nothing as sent
        // and remembers nothing as sent.
        if (reason == FocusSync.Reason.NO_LINK) publish { it.copy(linkUp = false) }

        // Focus is an *automatic* trigger, so both rules apply: the echo rule (never send back what
        // we received) and the unchanged rule (do not re-send the same clipboard every time somebody
        // opens the app). Named refusals rather than a boolean, so the line says which one did the work.
        val held = clip
        if (reason == FocusSync.Reason.SENT && server != null && held?.text != null) {
            deliver(server, held.text, held.packageName, held.appName, ClipboardPayloads.ClipRoute.FOCUS)
        }
        LinkLog.i("clip", "focus sync: $reason — ${FocusSync.logSentence(reason)} — focus reasons since start: ${focusTally.line()}")
    }

    /** The read's result as a [FocusSync.Read]. A null [Clip] is the platform's refusal, never "empty". */
    private fun readOf(clip: Clip?): FocusSync.Read = when {
        clip == null -> FocusSync.Read.REFUSED
        clip.kind == ClipboardPayloads.KIND_SENSITIVE -> FocusSync.Read.SENSITIVE
        clip.kind == KIND_TOO_LARGE -> FocusSync.Read.TOO_LARGE
        clip.nonText -> FocusSync.Read.NON_TEXT
        clip.text == null -> FocusSync.Read.EMPTY
        else -> FocusSync.Read.TEXT
    }

    /**
     * The send half, shared by every route that has text to give the Mac.
     *
     * Extracted when [sendSelectedText] arrived. It is **one function rather than two similar ones**
     * for the reason this repo keeps writing down: a second expression of a rule is a second thing
     * to get wrong, and the parts most likely to drift are exactly the ones that matter — arming the
     * echo interlock, counting the send, and adding to history in the same shape the Mac expects.
     */
    private fun deliver(
        server: LinkServer,
        text: String,
        packageName: String?,
        appName: String?,
        route: ClipboardPayloads.ClipRoute,
    ) {
        val now = System.currentTimeMillis()
        // S7: the origin is the route's, so the Mac can apply the phone's own clipboard and only *offer*
        // what another app handed over. Nothing from the intent reaches this value.
        val payload = ClipboardPayloads.entry(
            kind = ClipboardPayloads.KIND_TEXT,
            text = text,
            atMs = now,
            source = ClipboardPayloads.SOURCE_PHONE,
            packageName = packageName,
            appName = appName,
            origin = route.origin,
        )
        history.add(
            ClipboardPayloads.History.Item(
                kind = ClipboardPayloads.KIND_TEXT,
                text = text,
                atMs = now,
                source = ClipboardPayloads.SOURCE_PHONE,
                packageName = packageName,
                appName = appName,
            ),
        )
        echo.sent(text)
        sent.incrementAndGet()
        server.broadcast { session -> session.send(Envelope(type = MessageType.CLIP_PUSH, payload = payload)) }
        publish {
            it.copy(
                lastSentPreview = text,
                lastSentAtMs = now,
                linkUp = server.anyLiveSession() != null,
            )
        }
        // The route is on the line because there are now two of them, and a single "clip.push → Mac"
        // could not say which. Defect 60's corollary: when two mechanisms satisfy one guarantee, the
        // log must name the one that did.
        LinkLog.i(
            "clip",
            // No app name and no package: which app a person copied from is theirs, not the log's.
            "clip.push → Mac via ${route.logName} (origin ${route.origin}): ${ClipboardPayloads.byteLength(text)} bytes, " +
                "source app ${if (appName != null || packageName != null) "named in the payload" else "not named"} — ${tally()}",
        )
    }

    /**
     * Text the user selected and handed us from another app's selection toolbar — `ACTION_PROCESS_TEXT`.
     *
     * **This route never touches the clipboard, which is the whole point.** Android refuses a
     * background clipboard read to every app (Slice 11, and Slice 17 re-measured it against three
     * more entry points), so the phone can only *read* while ConnectSuite is focused. Here there is
     * nothing to read: the text arrives in the Intent, so the platform rule does not apply — it is
     * not circumvented, it is not engaged.
     *
     * The trigger is [ClipEcho.Trigger.USER] because a person tapped a menu item. That skips the
     * *unchanged* refusal — sending the same selection twice on purpose must work — and keeps the
     * *echo* refusal, which is not about intent: bouncing back the text the Mac just sent would be
     * wrong however deliberately it was asked for.
     *
     * Returns what to tell the user, because this is called from an activity with no UI of its own
     * and a route that silently does nothing is worse than an absent one.
     */
    fun sendSelectedText(context: Context, text: String, fromPackage: String?): SelectionSend.Outcome {
        val server = link
        val outcome = SelectionSend.decide(
            text = text,
            hasLiveSession = server?.anyLiveSession() != null,
            tooLarge = ClipboardPayloads::tooLarge,
            // `USER`, because a person tapped a menu item. That skips the *unchanged* refusal —
            // sending the same selection twice on purpose must work — and keeps the *echo* refusal,
            // which is not about intent: bouncing back what the Mac just sent is wrong however
            // deliberately it is asked for.
            echo = { echo.maySend(it, ClipEcho.Trigger.USER) },
        )
        if (outcome is SelectionSend.Outcome.Sent && server != null) {
            // Through `AppLabels`, always — including when it falls back to the package name, so the
            // fallback is counted rather than a raw id being interpolated somewhere that never asks.
            // Defects 28 and 33.
            val label = fromPackage?.let { AppLabels.of(context, it, quiet = true) }
            deliver(server, text.trim(), fromPackage, label, ClipboardPayloads.ClipRoute.SELECTION)
        } else {
            LinkLog.i("clip", "selection not sent: ${outcome.javaClass.simpleName} — ${tally()}")
        }
        selectionTally.record(SelectionSend.counted(outcome))
        LinkLog.i("clip", "selection outcomes since start: ${selectionTally.line()}")
        return outcome
    }

    /**
     * A start of `SendSelectionActivity` that carried no text for its action, or an action it does not
     * serve. Counted beside the outcomes above, so "nothing arrived" can be told from "something arrived
     * empty". [routeName] is the action's log name (`PROCESS_TEXT`, `SEND`); nothing else is passed.
     */
    fun selectionCarriedNoText(routeName: String, unsupportedAction: Boolean) {
        val counted = if (unsupportedAction) SelectionSend.Counted.UNSUPPORTED_ACTION else SelectionSend.Counted.NO_TEXT_EXTRA
        selectionTally.record(counted)
        LinkLog.i("clip", "selection start via $routeName carried no text: $counted — selection outcomes since start: ${selectionTally.line()}")
    }


    // --- D8: Send image to Mac -------------------------------------------------------------------

    private val imageSendScope = kotlinx.coroutines.CoroutineScope(kotlinx.coroutines.SupervisorJob() + kotlinx.coroutines.Dispatchers.IO)
    private val imagesSent = AtomicLong()
    private val imagesNotSent = AtomicLong()

    /**
     * The **Send image to Mac** button (D8): the phone's only route for an image. Read now — Sidekick is in
     * front, so the platform allows it — decided by [ClipImageSend.decide], and sent as a **request** to the
     * one session that negotiated `clip.image`, never broadcast (ruling b). The answer, or its absence,
     * becomes [PhoneState.imageSendNote].
     */
    fun sendImageToMac(context: Context) {
        val app = context.applicationContext
        if (_state.value.imageSending) return
        publish { it.copy(imageSending = true, imageSendNote = null) }
        imageSendScope.launch {
            val server = link
            var target: ControlSession? = null
            server?.broadcast { session ->
                if (target == null && com.chetan.connectsuite.core.link.Extensions.clipImageNegotiated(session.negotiated)) target = session
            }
            var source: android.graphics.Bitmap? = null
            // This send's own read — not shared, so a clip.request answered meanwhile cannot clear it.
            var mine: ClipImageSend.Read.Ok? = null
            val decision = runCatching {
                ClipImageSend.decide(
                    hasMac = server?.anyLiveSession() != null,
                    negotiated = target != null,
                    read = { readImage(app).also { mine = it as? ClipImageSend.Read.Ok } },
                    mayEcho = { imageEcho.maySend(it, ClipEcho.Trigger.USER) == ClipEcho.Decision.Send },
                    encode = { w, h, mime, q ->
                        val read = mine
                        if (source == null && read != null) source = sampledBitmap(read.data, maxOf(read.width, read.height))
                        source?.let { encodeThumb(it, w, h, mime, q) }
                    },
                    atMs = System.currentTimeMillis(),
                )
            }.getOrElse { failure ->
                LinkLog.e("clip", "Send image to Mac failed while reading or preparing the image", failure)
                ClipImageSend.Decision.Refuse(ClipImageSend.NO_PREVIEW, "reading or preparing it threw ${failure.javaClass.simpleName}")
            }
            source?.recycle()
            when (decision) {
                is ClipImageSend.Decision.Refuse -> {
                    imagesNotSent.incrementAndGet()
                    publish { it.copy(imageSending = false, imageSendNote = decision.sentence) }
                    LinkLog.i("clip", "Send image to Mac: not sent — ${decision.why} — images: ${imagesSent.get()} sent / ${imagesNotSent.get()} not sent")
                }
                is ClipImageSend.Decision.Send -> sendImageRequest(target!!, decision, mine?.data)
            }
        }
    }

    private fun sendImageRequest(session: ControlSession, send: ClipImageSend.Decision.Send, data: ByteArray?) {
        val p = send.payload
        val mime = p["mime"]?.jsonPrimitive?.content
        val w = p["width"]?.jsonPrimitive?.content
        val h = p["height"]?.jsonPrimitive?.content
        val now = System.currentTimeMillis()
        val thumb = (p["thumb"] as? kotlinx.serialization.json.JsonObject)
        // D10: kept whole when it is at most 1 MiB, by the bytes that were sent — the digest is theirs.
        history.addImage(
            ClipboardPayloads.History.Item(
                kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = now, source = ClipboardPayloads.SOURCE_PHONE,
                sha256 = send.sha256,
                image = ClipboardPayloads.History.ImageMeta(
                    mime ?: ClipImagePayloads.MIME_PNG, w?.toIntOrNull() ?: 0, h?.toIntOrNull() ?: 0, send.bytes,
                    thumb?.get("data")?.jsonPrimitive?.content?.let { java.util.Base64.getDecoder().decode(it) },
                    thumb?.get("mime")?.jsonPrimitive?.content,
                    thumbWidth = thumb?.get("width")?.jsonPrimitive?.content?.toIntOrNull() ?: 0,
                    thumbHeight = thumb?.get("height")?.jsonPrimitive?.content?.toIntOrNull() ?: 0,
                ),
            ),
            data,
        )
        imageEcho.sent(send.sha256)
        imagesSent.incrementAndGet()
        sent.incrementAndGet()
        val started = System.currentTimeMillis()
        val what = "image $mime ${w}×${h}, ${send.bytes} bytes"
        LinkLog.i("clip", "clip.push → Mac via image button (origin ${ClipboardPayloads.ORIGIN_MANUAL}): $what, as a request to the negotiated session — images: ${imagesSent.get()} sent / ${imagesNotSent.get()} not sent")
        session.request(Envelope(type = MessageType.CLIP_PUSH, payload = p), ClipImageSend.REPLY_TIMEOUT_MS) { reply ->
            val sentence = ClipImageSend.replySentence(reply)
            publish { it.copy(imageSending = false, imageSendNote = sentence, lastSentAtMs = now) }
            val how = when (reply) {
                is com.chetan.connectsuite.core.link.PendingReplies.Reply.Ack -> "ack, offered on the Mac"
                is com.chetan.connectsuite.core.link.PendingReplies.Reply.Error -> "error ${reply.code}"
                is com.chetan.connectsuite.core.link.PendingReplies.Reply.NoAnswer -> "no answer (${reply.why})"
            }
            val line = "clip.push → Mac: $what — the Mac answered: $how, ${System.currentTimeMillis() - started} ms after queueing"
            if (reply is com.chetan.connectsuite.core.link.PendingReplies.Reply.Ack) LinkLog.i("clip", line) else LinkLog.w("clip", line)
        }
    }

    /**
     * The clipboard's image, read through the `ContentResolver`. PNG and JPEG are kept **as they are**, so
     * the digest is of the bytes the Mac would hand back — the echo rule compares those. Anything else the
     * platform can decode (WebP, HEIF, GIF's first frame) becomes PNG; what it cannot is [ClipImageSend.Read.Unsupported].
     * The size is taken from the file's length before reading, so an over-limit image is never read whole.
     */
    private fun readImage(context: Context): ClipImageSend.Read {
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = runCatching { clipboard.primaryClip }.getOrNull() ?: return ClipImageSend.Read.None
        if (isSensitive(clip.description)) return ClipImageSend.Read.Sensitive
        val uri = (0 until clip.itemCount).firstNotNullOfOrNull { clip.getItemAt(it)?.uri } ?: return ClipImageSend.Read.None
        val resolver = context.contentResolver
        val description = clip.description
        val mime = resolver.getType(uri)
            ?: (0 until (description?.mimeTypeCount ?: 0)).map { description!!.getMimeType(it) }.firstOrNull { it.startsWith("image/") }
            ?: return ClipImageSend.Read.None
        if (!mime.startsWith("image/")) return ClipImageSend.Read.None
        val length = runCatching { resolver.openAssetFileDescriptor(uri, "r")?.use { it.length } }.getOrNull() ?: -1L
        if (length > ClipImagePayloads.MAX_BYTES) return ClipImageSend.Read.TooLarge(length)
        val raw = resolver.openInputStream(uri)?.use { input ->
            val out = java.io.ByteArrayOutputStream()
            val buffer = ByteArray(64 * 1024)
            var total = 0L
            while (true) {
                val n = input.read(buffer)
                if (n < 0) break
                total += n
                if (total <= ClipImagePayloads.MAX_BYTES) out.write(buffer, 0, n)
            }
            if (total > ClipImagePayloads.MAX_BYTES) return ClipImageSend.Read.TooLarge(total)
            out.toByteArray()
        } ?: return ClipImageSend.Read.None
        val read = if (mime == ClipImagePayloads.MIME_PNG || mime == ClipImagePayloads.MIME_JPEG) {
            val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
            android.graphics.BitmapFactory.decodeByteArray(raw, 0, raw.size, bounds)
            if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return ClipImageSend.Read.Unsupported(mime)
            val alpha = mime == ClipImagePayloads.MIME_PNG && sampledBitmap(raw, 256)?.let { bmp -> hasTransparency(bmp).also { bmp.recycle() } } == true
            ClipImageSend.Read.Ok(mime, bounds.outWidth, bounds.outHeight, raw, alpha)
        } else {
            val bitmap = runCatching {
                android.graphics.ImageDecoder.decodeBitmap(android.graphics.ImageDecoder.createSource(java.nio.ByteBuffer.wrap(raw))) { decoder, _, _ ->
                    decoder.allocator = android.graphics.ImageDecoder.ALLOCATOR_SOFTWARE
                }
            }.getOrNull() ?: return ClipImageSend.Read.Unsupported(mime)
            val png = java.io.ByteArrayOutputStream().also { bitmap.compress(android.graphics.Bitmap.CompressFormat.PNG, 100, it) }.toByteArray()
            val alpha = hasTransparency(bitmap)
            ClipImageSend.Read.Ok(ClipImagePayloads.MIME_PNG, bitmap.width, bitmap.height, png, alpha).also { bitmap.recycle() }
        }
        LinkLog.i("clip", "Clipboard image read: $mime${if (read.mime != mime) " → converted to ${read.mime}" else ", unconverted"}, ${read.width}×${read.height}, ${read.data.size} bytes")
        return read
    }

    /** Decodes [data] at a power-of-two sample so its longest edge stays at or above [atLeast]. */
    private fun sampledBitmap(data: ByteArray, atLeast: Int): android.graphics.Bitmap? {
        val bounds = android.graphics.BitmapFactory.Options().apply { inJustDecodeBounds = true }
        android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, bounds)
        var sample = 1
        val long = maxOf(bounds.outWidth, bounds.outHeight)
        while (long / (sample * 2) >= minOf(atLeast, 256)) sample *= 2
        return android.graphics.BitmapFactory.decodeByteArray(data, 0, data.size, android.graphics.BitmapFactory.Options().apply { inSampleSize = sample })
    }

    private fun hasTransparency(bitmap: android.graphics.Bitmap): Boolean {
        if (!bitmap.hasAlpha()) return false
        val row = IntArray(bitmap.width)
        for (y in 0 until bitmap.height) {
            bitmap.getPixels(row, 0, bitmap.width, 0, y, bitmap.width, 1)
            if (row.any { (it ushr 24) != 0xFF }) return true
        }
        return false
    }

    private fun encodeThumb(source: android.graphics.Bitmap, w: Int, h: Int, mime: String, quality: Int): ByteArray {
        val scaled = android.graphics.Bitmap.createScaledBitmap(source, w, h, true)
        val format = if (mime == ClipImagePayloads.MIME_PNG) android.graphics.Bitmap.CompressFormat.PNG else android.graphics.Bitmap.CompressFormat.JPEG
        return java.io.ByteArrayOutputStream().also { scaled.compress(format, quality, it) }.toByteArray().also {
            if (scaled !== source) scaled.recycle()
        }
    }

    // --- the three handlers -----------------------------------------------------------------------

    private fun handlerFor(type: String, context: Context): MessageHandler = when (type) {
        MessageType.CLIP_REQUEST -> MessageHandler { session, request -> onRequest(session, request, context) }
        MessageType.CLIP_PUSH -> MessageHandler { session, request -> onPush(session, request, context) }
        MessageType.CLIP_HISTORY -> MessageHandler { session, request -> onHistory(session, request) }
        else -> error("ClipFeature.handledTypes lists $type with no handler")
    }

    private fun onRequest(session: ControlSession, request: Envelope, context: Context) {
        val clip = readClip(context)
        if (clip == null) {
            refusedNotFocused.incrementAndGet()
            LinkLog.w(
                "clip",
                "clip.request refused: this phone is not the focused app, so the platform will not " +
                    "let it read its own clipboard — ${tally()}",
            )
            return session.sendError(
                requestId = request.id,
                code = ErrorCode.PHONE_NOT_FOREGROUND,
                message = "The phone can only read its clipboard while Sidekick is open on screen.",
                feature = Capability.CLIPBOARD,
                fixHint = "Open Sidekick on the phone, then ask again.",
            )
        }
        // D8: an image is described — thumbnail, size, dimensions — and never carried (no `data`).
        if (clip.nonText && clip.hasImage) {
            val read = runCatching { readImage(context.applicationContext) }.getOrElse { failure ->
                // The reason is kept: an unreadable image and an absent one answer alike, and only this line tells them apart.
                LinkLog.e("clip", "clip.request: reading the clipboard image threw ${failure.javaClass.simpleName}; answered as text", failure)
                ClipImageSend.Read.None
            }
            var source: android.graphics.Bitmap? = null
            val answer = ClipImageSend.requestAnswer(read, { w, h, mime, q ->
                val ok = read as? ClipImageSend.Read.Ok
                if (source == null && ok != null) source = sampledBitmap(ok.data, maxOf(ok.width, ok.height))
                source?.let { encodeThumb(it, w, h, mime, q) }
            }, System.currentTimeMillis())
            source?.recycle()
            if (answer != null) {
                session.send(Envelope.ack(request.id) { answer.forEach { (k, v) -> put(k, v) } })
                LinkLog.i("clip", "clip.request → kind=image, ${answer["bytes"]} bytes, described with no data — ${tally()}")
                return
            }
        }
        session.ack(request) {
            put("kind", clip.kind)
            if (clip.kind == ClipboardPayloads.KIND_TEXT && clip.text != null) put("text", clip.text)
            if (clip.kind == KIND_TOO_LARGE) put("bytes", clip.bytes)
            put("atMs", System.currentTimeMillis())
            put("source", ClipboardPayloads.SOURCE_PHONE)
            if (clip.packageName != null) {
                put("package", clip.packageName)
                put("appName", clip.appName ?: clip.packageName)
            }
        }
        LinkLog.i("clip", "clip.request → kind=${clip.kind}, ${clip.bytes} bytes — ${tally()}")
    }

    /**
     * The Mac's clipboard arriving here. **Stored, then applied or offered per the setting.**
     *
     * The write is legal from the background on this device — that was reading 5 — so which of the
     * two happens is a decision rather than a limit, and it is the user's decision:
     * `SettingsStore.clipboardAutoApply`, off by default for the reason in the class comment.
     *
     * The setting is read here, at the moment of acting, rather than cached at install: a toggle
     * flipped while the phone is in a pocket has to take effect on the next arrival, and a value
     * read once at startup would leave somebody's *off* being honoured by a field nobody updated.
     */
    private fun onPush(session: ControlSession, request: Envelope, context: Context) {
        val kind = (request.payload["kind"] as? kotlinx.serialization.json.JsonPrimitive)?.content
        // D2, D5: one decision, made before anything is armed, counted, stored or written. An image's
        // size, length and digest are checked inside it.
        val text = when (val gate = ClipboardPayloads.pushGate(request.payload, System.currentTimeMillis())) {
            is ClipboardPayloads.PushGate.Refuse -> {
                when (gate.why) {
                    ClipboardPayloads.Refusal.TEXT_TOO_LARGE -> refusedTooLarge.incrementAndGet()
                    ClipboardPayloads.Refusal.IMAGE_TOO_LARGE, ClipboardPayloads.Refusal.IMAGE_DAMAGED,
                    ClipboardPayloads.Refusal.IMAGE_UNSUPPORTED -> refusedImage.incrementAndGet()
                    ClipboardPayloads.Refusal.NO_TEXT -> Unit
                }
                // The refused entry, and nothing else: no echo arming, no clipboard write.
                gate.keep?.let { kept ->
                    history.add(kept)
                    publish { it }
                }
                LinkLog.i("clip", "clip.push ← Mac refused (kind=${kind ?: "text"}, ${gate.why}): nothing written — ${tally()}")
                return session.sendError(
                    requestId = request.id,
                    code = ErrorCode.BAD_REQUEST,
                    message = gate.message,
                    feature = Capability.CLIPBOARD,
                )
            }
            is ClipboardPayloads.PushGate.AcceptImage -> return onImage(session, request, context, gate.image)
            is ClipboardPayloads.PushGate.Accept -> gate.text
        }

        // Armed **before** any write. A write that lands first leaves a window in which a focus
        // event could read this phone's own new clipboard and push it straight back to the Mac.
        echo.arrived(text)
        received.incrementAndGet()
        history.add(
            ClipboardPayloads.History.Item(
                kind = ClipboardPayloads.KIND_TEXT,
                text = text,
                atMs = System.currentTimeMillis(),
                source = ClipboardPayloads.SOURCE_MAC,
            ),
        )

        val autoApply = readAutoApply(context)

        // Deliverability is a **precondition of the write**, not a check made after it. See
        // [ClipArrival]: this phone does not replace a clipboard it cannot tell you it replaced,
        // because unlike the Mac it has no undo to offer afterwards.
        val undeliverable = NotificationDelivery.reasonCannotPost(context)
        val arrival = ClipArrival.of(autoApply = autoApply, canNotify = undeliverable == null)

        if (arrival.writesClipboard) {
            applyToClipboard(context, text)
            applied.incrementAndGet()
        }

        publish {
            it.copy(
                lastReceivedPreview = text,
                lastReceivedAtMs = System.currentTimeMillis(),
                lastReceivedApplied = arrival.writesClipboard,
                linkUp = true,
            )
        }
        if (arrival != ClipArrival.KEEP_ONLY) {
            ClipNotifications.post(context, text, applied = arrival.writesClipboard)
        }

        // The ack says which of the three happened. The Mac is the only screen this phone can still
        // reach when its own notifications are off, so the refusal is reported there or nowhere.
        session.ack(request) {
            put("applied", kotlinx.serialization.json.JsonPrimitive(arrival.writesClipboard))
            put("arrival", kotlinx.serialization.json.JsonPrimitive(arrival.name))
            if (undeliverable != null) {
                put("reason", kotlinx.serialization.json.JsonPrimitive(undeliverable))
            }
        }

        val what = when (arrival) {
            ClipArrival.APPLY -> "applied to this phone's clipboard"
            ClipArrival.OFFER -> "held for a tap"
            // Success beside failure: this line carries what was kept as well as what was refused,
            // so "12 refused" can be told from "12 of 12 refused".
            ClipArrival.KEEP_ONLY ->
                "NOT applied and NOT offered — $undeliverable; kept in history only"
        }
        // The notification just posted replaced an image offer's only tap, so the held image goes too.
        val released = imageArrivals?.textArrived(arrival) == true // none built yet: no image was ever offered
        val line = "clip.push ← Mac: ${ClipboardPayloads.byteLength(text)} bytes, $what" +
            (if (released) "; the image offer it replaced was released" else "") + " — ${tally()}"
        if (arrival == ClipArrival.KEEP_ONLY) LinkLog.w("clip", line) else LinkLog.i("clip", line)
    }

    /** Read at the moment of acting, never cached — see [onPush]. */
    private fun readAutoApply(context: Context): Boolean = runCatching {
        runBlocking { SettingsStore.get(context).clipboardAutoApply.first() }
    }.getOrElse { failure ->
        // Fails **closed**, to the confirmation. A settings read that throws must not be the
        // route by which somebody's clipboard gets replaced without them having asked, and the
        // cost of the wrong guess in this direction is one extra tap.
        LinkLog.w("clip", "Could not read the auto-apply setting; holding for a tap instead", failure)
        false
    }

    private fun imageStoreOf(context: Context) = ClipImageStore(File(context.cacheDir, "clip"))

    private fun arrivalsOf(context: Context): ClipImageArrivals = imageArrivals ?: synchronized(this) {
        imageArrivals ?: ClipImageArrivals(imageStoreOf(context)) { file, mime ->
            // The one file, through Sidekick's own provider; the platform grants read access to whichever
            // app pastes it. Unproven until hardware, and the round-trip reading is what proves it.
            val uri: Uri = FileProvider.getUriForFile(context, "${context.packageName}.fileprovider", file)
            val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
            clipboard.setPrimaryClip(ClipData("Sidekick", arrayOf(mime), ClipData.Item(uri)))
        }.also { imageArrivals = it }
    }

    /**
     * D7: an image from the Mac that passed the receiver's checks. **The text arrival rule, unchanged** —
     * `clipboardAutoApply` read now, deliverability a precondition of the write — with the one file
     * written only when the image is applied ([ClipImageArrivals]).
     */
    private fun onImage(session: ControlSession, request: Envelope, context: Context, image: ClipImagePayloads.Arriving) {
        imageEcho.arrived(image.sha256)
        received.incrementAndGet()
        val now = System.currentTimeMillis()
        // D10: the verified bytes, kept whole when at most 1 MiB — whether this arrival is applied or offered.
        history.addImage(
            ClipboardPayloads.History.Item(
                kind = ClipImagePayloads.KIND_IMAGE, text = null, atMs = now, source = ClipboardPayloads.SOURCE_MAC,
                sha256 = image.sha256,
                image = ClipboardPayloads.History.ImageMeta(
                    image.mime, image.width, image.height, image.bytes, image.thumb, image.thumbMime,
                    thumbWidth = image.thumbWidth, thumbHeight = image.thumbHeight,
                ),
            ),
            image.data,
        )
        val out = runCatching {
            arrivalsOf(context).arrive(image, autoApply = { readAutoApply(context) }, undeliverable = { NotificationDelivery.reasonCannotPost(context) })
        }.getOrElse { failure ->
            // Writing the file or the clipboard failed: nothing is claimed as applied.
            LinkLog.e("clip", "Could not apply an arriving image (${image.mime} ${image.width}×${image.height}); kept in history only", failure)
            ClipImageArrivals.Outcome(ClipArrival.KEEP_ONLY, null, "the phone could not put the image on its clipboard")
        }
        if (out.arrival.writesClipboard) {
            applied.incrementAndGet()
            imageEcho.wroteLocally(image.sha256)
        }
        // An image is not drawn with a list button in D7, so an applied image means the newest text is no
        // longer what the clipboard holds; an offered or kept one leaves that claim as it was.
        publish {
            it.copy(
                lastReceivedAtMs = now,
                lastReceivedApplied = if (out.arrival.writesClipboard) false else it.lastReceivedApplied,
                linkUp = true,
            )
        }
        if (out.arrival != ClipArrival.KEEP_ONLY) {
            ClipNotifications.postImage(context, image, applied = out.arrival.writesClipboard, offerKey = out.offerKey)
        }
        session.ack(request) {
            put("applied", kotlinx.serialization.json.JsonPrimitive(out.arrival.writesClipboard))
            put("arrival", kotlinx.serialization.json.JsonPrimitive(out.arrival.name))
            if (out.reason != null) put("reason", kotlinx.serialization.json.JsonPrimitive(out.reason))
        }
        val what = when (out.arrival) {
            ClipArrival.APPLY -> "applied to this phone's clipboard"
            ClipArrival.OFFER -> "held for a tap"
            ClipArrival.KEEP_ONLY -> "NOT applied and NOT offered — ${out.reason}; kept in history only"
        }
        // Never the image, the thumbnail or any part of the digest (`docs/protocol.md` → Logging).
        val line = "clip.push ← Mac: image ${image.mime} ${image.width}×${image.height}, ${image.bytes} bytes, " +
            "thumbnail ${if (image.thumb != null) "kept" else "refused by the rule"}, $what — ${tally()}"
        if (out.arrival == ClipArrival.KEEP_ONLY) LinkLog.w("clip", line) else LinkLog.i("clip", line)
    }

    /** The tap on an image offer's notification (D7). */
    fun applyOfferedImage(context: Context, key: String) {
        when (val tap = runCatching { arrivalsOf(context).tap(key) }.getOrElse { failure ->
            LinkLog.e("clip", "Could not apply an offered image on a tap", failure)
            ClipImageArrivals.Tap.Gone
        }) {
            is ClipImageArrivals.Tap.Applied -> {
                applied.incrementAndGet()
                imageEcho.wroteLocally(tap.image.sha256)
                publish { it.copy(lastReceivedApplied = false) }
                ClipNotifications.dismiss(context)
                LinkLog.i("clip", "Applied a Mac image to the phone clipboard on a tap: ${tap.image.mime} ${tap.image.width}×${tap.image.height}, ${tap.image.bytes} bytes — ${tally()}")
            }
            ClipImageArrivals.Tap.Gone -> {
                ClipNotifications.postImageGone(context)
                LinkLog.i("clip", "A tap on an image offer that is no longer held (replaced, cleared, or the app restarted) — ${tally()}")
            }
        }
    }

    private fun onHistory(session: ControlSession, request: Envelope) {
        val limit = request.payload["limit"]?.jsonPrimitive?.content?.toIntOrNull()
            ?: ClipboardPayloads.HISTORY_MAX
        if (limit < 1 || limit > ClipboardPayloads.HISTORY_MAX) {
            return session.sendError(
                requestId = request.id,
                code = ErrorCode.BAD_REQUEST,
                message = "limit must be between 1 and ${ClipboardPayloads.HISTORY_MAX}.",
                feature = Capability.CLIPBOARD,
            )
        }
        val items = history.newestFirst(limit)
        session.ack(request) {
            put(
                "entries",
                buildJsonArray {
                    // D10: one describer for every row; an image row carries its thumbnail and never `data`.
                    items.forEach { item -> add(ClipboardPayloads.historyEntry(item)) }
                } as JsonArray,
            )
            put("hasMore", history.size > items.size)
        }
        LinkLog.i("clip", "clip.history → ${items.size} of ${history.size} held — ${tally()}")
    }

    /**
     * D10: **Copy to this phone** on an image row this phone holds whole. Writes the one `current.*` file
     * and points the clipboard at it — the same path an applied arrival takes, no second file — and marks
     * it as this phone's own write, so the focus read never mistakes it for something to send.
     */
    fun copyImageFromHistory(context: Context, sha256: String) {
        val app = context.applicationContext
        imageSendScope.launch {
            val kept = history.keptImage(sha256)
            if (kept == null) {
                LinkLog.i("clip", "Copy from history: that image is no longer kept here — nothing written — ${tally()}")
                return@launch
            }
            runCatching { arrivalsOf(app).applyBytes(kept.mime, kept.data) }
                .onSuccess {
                    imageEcho.wroteLocally(sha256)
                    LinkLog.i("clip", "Copied an image from history to this phone's clipboard: ${kept.mime}, ${kept.data.size} bytes — ${tally()}")
                }
                .onFailure { LinkLog.e("clip", "Copy from history: writing the image failed (${kept.mime}, ${kept.data.size} bytes)", it) }
        }
    }

    /**
     * Writes the phone's clipboard from a **deliberate tap** — the notification action or the card.
     *
     * Legal from anywhere on this device (the background write landed in reading 5), so it is safe
     * to call from a broadcast receiver with no activity on screen.
     */
    fun apply(context: Context, text: String) {
        applyToClipboard(context, text)
        applied.incrementAndGet()
        publish { it.copy(lastReceivedApplied = true) }
        LinkLog.i(
            "clip",
            "Applied a Mac entry to the phone clipboard on a tap: " +
                "${ClipboardPayloads.byteLength(text)} bytes — ${tally()}",
        )
    }

    /**
     * The one place that writes this phone's clipboard, reached from a tap and from auto-apply.
     *
     * [ClipEcho.wroteLocally] runs whichever route got here: the Mac's entry is now this phone's
     * clipboard, and the next focus must not read it back and send it home. It arms the *unchanged*
     * rule; the echo rule was already armed by [ClipEcho.arrived] when the push landed, before any
     * write, and that one survives a link drop — which is what `ClipEchoTest`'s last case checks.
     */
    private fun applyToClipboard(context: Context, text: String) {
        echo.wroteLocally(text)
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        clipboard.setPrimaryClip(ClipData.newPlainText("Sidekick", text))
    }

    // --- the one place that touches ClipboardManager for reading ----------------------------------

    /** What a read produced, or null when the platform refused because we are not focused. */
    private data class Clip(
        val kind: String,
        val text: String?,
        val bytes: Int,
        val packageName: String? = null,
        val appName: String? = null,
        /** Items were present and none had text — an image or a file link. Still `empty` on the wire. */
        val nonText: Boolean = false,
        /** D8: the description carries an `image/` type. Decides the button, never a send. */
        val hasImage: Boolean = false,
    )

    /**
     * Reads the clipboard, or returns null when the platform will not allow it.
     *
     * **The focus check gates the action rather than describing it**, and it is re-tested *after*
     * the read rather than only before: `getPrimaryClip` returns null both for an empty clipboard
     * and for a refusal, so a check taken only beforehand turns a refusal that arrived in the
     * intervening millisecond into `kind: "empty"` — a Mac telling somebody their clipboard is empty
     * when it is not. Losing focus between the two is exactly the window a system dialog opens.
     */
    private fun readClip(context: Context): Clip? {
        if (!AppForeground.isFocused) return null
        val clipboard = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        val clip = runCatching { clipboard.primaryClip }.getOrNull()
        if (!AppForeground.isFocused) return null
        if (clip == null) return Clip(ClipboardPayloads.KIND_EMPTY, null, 0)

        val description = clip.description
        val hasImage = description != null &&
            ClipImageSend.showButton((0 until description.mimeTypeCount).map { description.getMimeType(it) })
        if (isSensitive(description)) {
            refusedSensitive.incrementAndGet()
            LinkLog.i(
                "clip",
                "The clipboard holds an entry an app flagged sensitive; it was not read into a " +
                    "payload and not stored — ${tally()}",
            )
            return Clip(ClipboardPayloads.KIND_SENSITIVE, null, 0)
        }

        if (clip.itemCount == 0) return Clip(ClipboardPayloads.KIND_EMPTY, null, 0)
        val text = clip.getItemAt(0)?.text?.toString()
            ?: return Clip(ClipboardPayloads.KIND_EMPTY, null, 0, nonText = true, hasImage = hasImage)
        val bytes = ClipboardPayloads.byteLength(text)
        if (ClipboardPayloads.tooLarge(text)) {
            refusedTooLarge.incrementAndGet()
            LinkLog.w(
                "clip",
                "The clipboard holds $bytes bytes, over the ${ClipboardPayloads.MAX_TEXT_BYTES} " +
                    "byte cap; refused rather than truncated — ${tally()}",
            )
            return Clip(KIND_TOO_LARGE, null, bytes)
        }

        val owner = ownerOf(clip)
        return Clip(
            kind = ClipboardPayloads.KIND_TEXT,
            text = text,
            bytes = bytes,
            packageName = owner,
            appName = owner?.let { AppLabels.of(context, it, quiet = true) },
        )
    }

    /**
     * `EXTRA_IS_SENSITIVE`, honoured absolutely, and read by its string name below API 33.
     *
     * The constant is `@RequiresApi(33)` but the extra has been honoured by password managers for
     * longer, and the key is a stable public string. A build that only checked it on 33+ would
     * carry passwords on any older device, which is the wrong way for this particular check to
     * degrade.
     */
    private fun isSensitive(description: ClipDescription?): Boolean {
        val extras = description?.extras ?: return false
        return extras.getBoolean(ClipDescription.EXTRA_IS_SENSITIVE, false) ||
            extras.getBoolean("android.content.extra.IS_SENSITIVE", false)
    }

    /** The package that put this on the clipboard, when the platform says. */
    private fun ownerOf(clip: ClipData): String? =
        clip.description?.extras?.getString("android.content.extra.ORIGINAL_PACKAGE")
}
