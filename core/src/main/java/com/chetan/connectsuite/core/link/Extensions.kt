package com.chetan.connectsuite.core.link

import kotlinx.serialization.json.JsonElement
import kotlinx.serialization.json.JsonNull
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.longOrNull
import kotlinx.serialization.json.put

/**
 * `ext` on `hello` / `hello.ack` — docs/protocol.md → Extensions, rules 1–6. Pure, and the cases
 * live in `docs/fixtures/ext-negotiation.json`, which the Mac's test reads too.
 *
 * An added optional field is what keeps this protocol major version 1: an old peer's parser reads
 * payload fields by key and never sees `ext`, and a missing `ext` here is `{}`, not an error.
 */
object Extensions {

    const val SHARE_FILE = "share.file"

    /**
     * `clip.image` — images on the clipboard (docs/protocol.md → *Images — the `clip.image` extension*,
     * Phase D, D3). Its own key: its version is never read from [WEBCAM] or [FS_BLOCKS].
     */
    const val CLIP_IMAGE = "clip.image"
    const val CLIP_IMAGE_VERSION = 1

    /**
     * **Whether this phone build can receive an image.** `false` until D7 built the receiver
     * (`docs/phase-d-clip-image-test-plan.md`), and flipped in that commit: advertising `clip.image`
     * is a promise that a Mac's image will be checked, offered or applied, which `ClipImageArrivals` now
     * keeps. What an image costs in memory from D7: one held offer (≤ 8 MiB) and a thumbnail per history
     * entry (≤ 32 KiB × 20) — a history entry keeps no image data until D10's preview cap.
     */
    const val CLIP_IMAGE_RECEIVE_READY: Boolean = true

    /** What this phone advertises for `clip.image`: version 1 once [CLIP_IMAGE_RECEIVE_READY], nothing before. */
    fun clipImageAdvertised(ready: Boolean = CLIP_IMAGE_RECEIVE_READY): Map<String, Int> =
        if (ready) mapOf(CLIP_IMAGE to CLIP_IMAGE_VERSION) else emptyMap()

    /**
     * Whether this session may carry `kind: "image"`: `clip.image` ≥ 1 negotiated. `null` is no live
     * session. The phone sends no image yet; D8's sender passes this before anything is built.
     */
    fun clipImageNegotiated(negotiated: Map<String, Int>?): Boolean =
        negotiated != null && (negotiated[CLIP_IMAGE] ?: 0) >= 1

    /**
     * The production promise, separate from the wire version (docs/protocol.md → Extensions → the
     * `share.ask` extension). The phone advertises it **unconditionally**: on `hello.ack` it means
     * *this phone makes an ordinary share offer only where it is negotiated*, which is a promise about
     * what the phone will not do. Whether a Mac promises it is the Mac's gate, and none does yet.
     */
    const val SHARE_ASK = "share.ask"

    /**
     * What this phone build **advertises**: `share.file` 1 — offer and decline only.
     *
     * The phone half of version 2 (the transfer) is built (slice 3c) but deliberately not advertised:
     * the Mac half does not exist yet, and advertising 2 is a promise both ends must keep. Because the
     * negotiated version is `min(mine, theirs)`, keeping this at 1 makes every version-2 path
     * unreachable in a live pairing — `accept` is refused and no pull is authorised. `ExtensionsTest`
     * pins the value. **It is not raised to reach version 2**: the routes are [advertised] — every
     * handshake when [PRODUCTION_TRANSFER] is on, or one armed debug handshake ([ShareDevGate]).
     */
    val PHONE: Map<String, Int> = mapOf(SHARE_FILE to 1, SHARE_ASK to 1)

    /**
     * **Whether this phone build offers the version-2 transfer to every trusted Mac**, not only to one
     * armed debug handshake. The phone's twin of the Mac's `SHARE_PRODUCTION_READINESS`: without it a
     * production Mac advertising `share.file` 2 and `share.ask` still negotiates `min(1, 2) = 1`, and
     * ordinary Send can never enable. **On in this build and pinned by `ShareDevGateTest`** — recorded
     * with the Mac's readiness after slice 3e passed on hardware (2026-09-25) and the §11 cleanup
     * (`5e20963`). It cannot enable Send by itself: ordinary Send also needs `share.ask` negotiated,
     * which only a production Mac advertises.
     */
    const val PRODUCTION_TRANSFER: Boolean = true

    /**
     * **Release policy: several files per share (`share.file` 3) in a release build.** `false` until the
     * owner approves shipping it together with the provisional values it would ship
     * (`docs/feature-a-v3-production-enablement.md` → the decision report). It must equal
     * `@bool/share_many_enabled` in the main manifest's resources — `ShareManyManifestTest` holds the two
     * together, so the share-sheet entry and the advertised version cannot disagree.
     */
    const val MULTI_FILE_RELEASE: Boolean = false

    /**
     * `share.wait` — how many **minutes** a waiting offer may live (docs/protocol.md → Extensions →
     * `share.wait`, PROPOSED). Advertised as [WAIT_MINUTES] by a debuggable build, and by a release
     * build only once the owner flips [WAIT_RELEASE]. Absent on either side, offers wait 10 minutes.
     */
    const val SHARE_WAIT = "share.wait"
    const val WAIT_MINUTES = 30
    const val WAIT_RELEASE: Boolean = false

    /**
     * `fs.blocks` — block-verified, resumable Files pulls above 64 MiB (docs/protocol.md → Block-verified,
     * resumable pulls). Approved by the owner on 2026-09-29 for **development builds only**: advertised
     * by a debuggable build, and by a release build only once the owner flips [FS_BLOCKS_RELEASE].
     * Decided apart from the share keys ([filesAdvertised]) and merged in [handshake], so the share
     * gating and its tests are untouched by it.
     */
    const val FS_BLOCKS = "fs.blocks"
    const val FS_BLOCKS_RELEASE: Boolean = false

    /**
     * `webcam` — Camera v2, Sidekick Camera (docs/protocol.md → Webcam → Capability, version and older
     * peers). The capability and the `ext` key share the name. **Version 2** since 2026-10-05: version 1
     * plus `webcam.keyframe`. Not the access unit's header version (`WebcamAuCodec.VERSION`), which stays
     * 1 because the frame's format did not change.
     */
    const val WEBCAM = "webcam"
    const val WEBCAM_VERSION = 2

    /**
     * **Release policy for the webcam.** `false`: the feature is development-only, exactly as Camera v1
     * is. It is flipped only deliberately, in a commit that records its evidence — and flipping it alone
     * still advertises nothing unless the feature was installed ([webcamAdvertised]).
     */
    const val WEBCAM_RELEASE: Boolean = false

    /**
     * What this phone advertises for the webcam: `webcam` 1 only when **both** hold —
     *
     * - the feature is installed on this link: its handlers registered and its claim served, so the
     *   capability is real (`LinkServer.webcamChannelSink`), and
     * - the build is debuggable, or [WEBCAM_RELEASE] has been flipped.
     *
     * Two fences rather than one: the install is gated on the same rule, and this does not trust it. A
     * version advertised for a feature nothing serves is a promise the phone cannot keep.
     */
    fun webcamAdvertised(installed: Boolean, debuggable: Boolean, release: Boolean = WEBCAM_RELEASE): Map<String, Int> =
        if (installed && (debuggable || release)) mapOf(WEBCAM to WEBCAM_VERSION) else emptyMap()

    /** What this phone advertises for Files: `fs.blocks` 1 in a debuggable build or once released, else nothing. */
    fun filesAdvertised(debuggable: Boolean, release: Boolean = FS_BLOCKS_RELEASE): Map<String, Int> =
        if (debuggable || release) mapOf(FS_BLOCKS to 1) else emptyMap()

    /**
     * **The one rule for whether this build does several files per share**: a debuggable build always
     * (the builds the owner runs and tests), a release build only once [MULTI_FILE_RELEASE] is flipped.
     * Read by [advertised], by the multi-select screen's bind, and by the single-file sheet's concurrent
     * budget — never re-derived.
     */
    fun multiFile(debuggable: Boolean, release: Boolean = MULTI_FILE_RELEASE): Boolean = debuggable || release

    /**
     * What this phone advertises **in one handshake**:
     *
     * - `share.file` 3 when the version-2 transfer is on (below) **and** [multiFile] — unless a debuggable
     *   build was asked to hold at version 2 for this one handshake ([holdV2], `ShareDevGate.holdV2`), which
     *   is how a version-2 phone is reproduced for a skew test;
     * - `share.file` 2 when [productionTransfer] is on, or a debuggable build's version-2 arm was consumed
     *   by this handshake ([ShareDevGate.process]);
     * - [PHONE] (`share.file` 1) otherwise.
     *
     * Negotiation is `min(mine, theirs)`, so a version-2 Mac still negotiates 2 with a version-3 phone.
     */
    fun advertised(
        debuggable: Boolean, devV2Armed: Boolean, productionTransfer: Boolean = PRODUCTION_TRANSFER,
        holdV2: Boolean = false, multiFileRelease: Boolean = MULTI_FILE_RELEASE,
        waitRelease: Boolean = WAIT_RELEASE,
    ): Map<String, Int> {
        val transfer = productionTransfer || (debuggable && devV2Armed)
        val base = when {
            transfer && multiFile(debuggable, multiFileRelease) && !(debuggable && holdV2) -> PHONE + (SHARE_FILE to 3)
            transfer -> PHONE + (SHARE_FILE to 2)
            else -> PHONE
        }
        // Only with a transfer to wait for, and only where the policy allows it (debuggable, or released).
        // A debug hold reproduces an older phone, and an older phone never advertised share.wait.
        return if (transfer && ((debuggable && !holdV2) || waitRelease)) base + (SHARE_WAIT to WAIT_MINUTES) else base
    }

    /** One handshake's two facts, decided together so `hello.ack` and negotiation cannot disagree. */
    data class Handshake(
        val advertised: Map<String, Int>,
        val negotiated: Map<String, Int>,
        val logLine: String,
        /**
         * The `share.ask` line, logged beside [logLine]. A second line rather than a longer first one:
         * the 3e runbook's pass criteria quote [logLine] byte for byte.
         */
        val askLine: String,
        /**
         * The version-3 line, logged on **every** handshake (proposal rev 4 §18): whether this build does
         * several files, the release policy, and any version-2 hold — so which version a session got, and
         * why, is in its first lines. A third line, for the same reason as [askLine].
         */
        val v3Line: String = "",
        /** The `fs.blocks` line: advertised on each side, negotiated, and the release policy. */
        val filesLine: String = "",
        /** The `webcam` line: installed, advertised on each side, negotiated, and the release policy. */
        val webcamLine: String = "",
        /** The `clip.image` line: whether the receiver is built, advertised on each side, negotiated. */
        val clipImageLine: String = "",
    )

    /**
     * The whole `ext` decision for one `hello`: what to advertise, what that negotiates against the
     * Mac's [macExt], and the log line saying both. The line carries version numbers and two
     * booleans only — no token, fingerprint, name or path.
     */
    fun handshake(
        debuggable: Boolean, devV2Armed: Boolean, macExt: Map<String, Int>,
        productionTransfer: Boolean = PRODUCTION_TRANSFER,
        holdV2: Boolean = false,
        multiFileRelease: Boolean = MULTI_FILE_RELEASE,
        fsBlocksRelease: Boolean = FS_BLOCKS_RELEASE,
        /** Whether the webcam feature is installed on this link — `LinkServer.webcamChannelSink != null`. */
        webcamInstalled: Boolean = false,
        webcamRelease: Boolean = WEBCAM_RELEASE,
        clipImageReady: Boolean = CLIP_IMAGE_RECEIVE_READY,
    ): Handshake {
        val mine = advertised(debuggable, devV2Armed, productionTransfer, holdV2, multiFileRelease) +
            filesAdvertised(debuggable, fsBlocksRelease) + webcamAdvertised(webcamInstalled, debuggable, webcamRelease) +
            clipImageAdvertised(clipImageReady)
        val negotiated = mine.keys.mapNotNull { name -> negotiate(mine, macExt, name)?.let { name to it } }.toMap()
        val line = "ext: phone advertises ${mine[SHARE_FILE]?.let { "share.file $it" } ?: "nothing"} " +
            "(debug share.file 2 armed for this handshake: $devV2Armed; debuggable build: $debuggable); " +
            "Mac advertises ${macExt[SHARE_FILE]?.let { "share.file $it" } ?: "no share.file"}; " +
            "negotiated ${negotiated[SHARE_FILE]?.let { "share.file $it" } ?: "no share.file"}"
        val ask = "ext: share.ask — phone advertises ${mine[SHARE_ASK] ?: "none"}, Mac advertises ${macExt[SHARE_ASK] ?: "none"}, " +
            "negotiated ${negotiated[SHARE_ASK] ?: "none"}; ordinary Send on this session: " +
            if (ordinarySend(negotiated)) "enabled (the Mac asks a person)" else "disabled"
        val v3 = "ext: share.file 3 — several files per share in this build: ${multiFile(debuggable, multiFileRelease)} " +
            "(release policy: $multiFileRelease); held at version 2 for this handshake: $holdV2; debuggable build: $debuggable; " +
            "phone advertises share.file ${mine[SHARE_FILE] ?: "none"}; negotiated share.file ${negotiated[SHARE_FILE] ?: "none"}"
        val files = "ext: fs.blocks — phone advertises ${mine[FS_BLOCKS] ?: "none"} (debuggable build: $debuggable; " +
            "release policy: $fsBlocksRelease), Mac advertises ${macExt[FS_BLOCKS] ?: "none"}, negotiated " +
            "${negotiated[FS_BLOCKS] ?: "none"} — pulls above 64 MiB are " +
            if ((negotiated[FS_BLOCKS] ?: 0) >= 1) "block-verified and resumable" else "unverified and not resumable, as before"
        val webcam = "ext: webcam — installed on this link: $webcamInstalled (debuggable build: $debuggable; release policy: " +
            "$webcamRelease); phone advertises ${mine[WEBCAM] ?: "none"}, Mac advertises ${macExt[WEBCAM] ?: "none"}, negotiated " +
            "${negotiated[WEBCAM] ?: "none"} — the Mac " + if ((negotiated[WEBCAM] ?: 0) >= 1) "may send webcam.*" else "sends no webcam.*"
        val clipImage = "ext: clip.image — receiver built in this build: $clipImageReady; phone advertises " +
            "${mine[CLIP_IMAGE] ?: "none"}, Mac advertises ${macExt[CLIP_IMAGE] ?: "none"}, negotiated " +
            "${negotiated[CLIP_IMAGE] ?: "none"} — images " +
            if (clipImageNegotiated(negotiated)) "may cross on this session" else "do not cross on this session; text is unaffected"
        return Handshake(mine, negotiated, line, ask, v3, files, webcam, clipImage)
    }

    /**
     * Whether an **ordinary** share offer — one a person chose in the share sheet — may be made on a
     * session with these negotiated extensions: `share.file` ≥ 2 **and** `share.ask` ≥ 1. `null` is no
     * live session. Held to `docs/fixtures/share-ordinary-send.json`, which the Mac's
     * `ordinarySendNegotiated` reads too. The debug synthetic probe does not go through this.
     */
    fun ordinarySend(negotiated: Map<String, Int>?): Boolean =
        negotiated != null && (negotiated[SHARE_FILE] ?: 0) >= 2 && (negotiated[SHARE_ASK] ?: 0) >= 1

    /** Rules 1–3: anything but an object is `{}`; a value that is not an integer ≥ 1 drops that key only. */
    fun parse(raw: JsonElement?): Map<String, Int> {
        if (raw == null || raw is JsonNull || raw !is JsonObject) return emptyMap()
        return raw.mapNotNull { (key, value) ->
            val p = value as? JsonPrimitive ?: return@mapNotNull null
            if (p.isString) return@mapNotNull null
            val n = p.longOrNull ?: return@mapNotNull null
            // `1.5` has no long form; `true` is not a number. Both land in the null branch above.
            if (n < 1 || n > Int.MAX_VALUE) null else key to n.toInt()
        }.toMap()
    }

    /** Rule 4: negotiated only when both sides advertise it, at the lower version. */
    fun negotiate(mine: Map<String, Int>, theirs: Map<String, Int>, name: String): Int? {
        val a = mine[name] ?: return null
        val b = theirs[name] ?: return null
        return minOf(a, b)
    }

    fun toJson(ext: Map<String, Int>): JsonObject = buildJsonObject { ext.forEach { (k, v) -> put(k, v) } }
}
