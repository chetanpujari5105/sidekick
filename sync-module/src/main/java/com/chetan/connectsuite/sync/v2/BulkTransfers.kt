package com.chetan.connectsuite.sync.v2

import android.content.ContentUris
import android.content.Context
import android.net.Uri
import android.provider.MediaStore
import com.chetan.connectsuite.core.data.ConnectSuiteDatabase
import com.chetan.connectsuite.core.data.TransferDirection
import com.chetan.connectsuite.core.data.TransferEntity
import com.chetan.connectsuite.core.data.TransferStatus
import com.chetan.connectsuite.core.link.AuthenticatedChannel
import com.chetan.connectsuite.core.link.BulkFraming
import com.chetan.connectsuite.core.link.LinkLog
import com.chetan.connectsuite.core.protocol.Envelope
import com.chetan.connectsuite.core.protocol.ErrorCode
import com.chetan.connectsuite.core.protocol.Link
import com.chetan.connectsuite.core.protocol.MessageType
import kotlinx.coroutines.runBlocking
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import java.io.InputStream
import java.security.MessageDigest
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicLong

/**
 * The phone's half of the bulk channel: one file, one socket, one `transferId`.
 *
 * This is the first thing in the repo to serve port 42503. Slice 1 built the frame caps and could
 * only unit-test them, because nothing put bytes on the socket — `docs/testing.md` records that debt
 * by name and this is what pays it.
 *
 * ### Both directions, and each one has a receiver with the same three obligations
 *
 * `media.original` and `fs.transfer.begin` pull phone → Mac; `direction: "push"` receives Mac →
 * phone into a SAF tree, the app-private folder, or `Download/ConnectSuite` through `MediaStore`.
 * The class doc used to say *pull only, and deliberately so*; that was true until slice 8.
 *
 * ### The digest covers the whole file, on both sides, always
 *
 * A header may carry an `offset` and the reader seeks to it, because the receiver is the side that
 * knows what it already holds. The digest is computed from **byte 0 regardless** — the rule the
 * payload proposal spends its longest section on, and getting it wrong on a resumed transfer reports
 * `CHECKSUM_MISMATCH` on a perfectly good file and then deletes it. Sender and receiver are mirror
 * images: seek to `offset` to *send* from, read the partial back to *digest* from zero.
 *
 * ### The length is the other half of that, and it is the half that was missing
 *
 * A digest is agreed only below a 64 MB ceiling, so on large files there is nothing to compare and
 * **the agreed length is the only witness that a stream ended early.** [receiveFrom] asks
 * [FsPartials.arrivalVerdict] rather than deciding for itself, because deciding for itself inline is
 * the shape defect 56 shipped in — a truncated push committed as the finished file.
 */
object BulkTransfers {

    /** How often progress may be reported. A chunk is 256 KB, so a fast LAN would emit hundreds. */
    private const val PROGRESS_INTERVAL_MS = 250L

    /** The chunk size this build sends, and the `chunkMax` it advertises. */
    private const val CHUNK = 256 * 1024

    /**
     * A transfer that has been agreed on the control channel and not yet claimed by a socket.
     *
     * Held by `transferId` rather than by session so a Mac may open the bulk socket whenever it is
     * ready. It is dropped when the session ends: a transfer authorised by a token whose session is
     * gone is a transfer with nobody to report to, and on a pull it would mean reading the user's
     * files for a peer that no longer exists.
     */
    data class Pending(
        val transferId: String,
        val name: String,
        val mime: String,
        val size: Long,
        val sessionId: String,
        /**
         * The digest agreed **in advance**, or null when the sender chose not to pre-hash.
         *
         * A null here is not a missing feature: `fs.transfer.done` reports `verified: false` and
         * says plainly that nothing compared the bytes against a digest agreed beforehand. That is
         * the honest answer, and it is a separate field from `ok` precisely so a success nobody
         * checked cannot look like a success that was.
         */
        val sha256: String?,
        /**
         * Opens the source. A supplier rather than a `Uri` because `fs.*` reads through an
         * [FsStore] — a SAF document or an app-private file — and `media.original` reads through
         * `MediaStore`. One streaming path, two ways of naming a source.
         */
        val open: () -> InputStream?,
        /**
         * Share pulls only (docs/protocol.md → Share → Version 2): the session token that began it.
         * A claim from any other session is refused **without consuming** this entry. Null for every
         * Files and Photos pull, which keep today's unbound behaviour — that gap is defect 148.
         */
        val boundSessionToken: String? = null,
        /** Share pulls only: there is no resume, so a bulk header asking for any offset but 0 is refused. */
        val requireOffsetZero: Boolean = false,
        /**
         * Debug builds only: flip this absolute byte after the digest has taken it. Scoped to this one
         * transfer — there is no global switch. Set only by `ShareFeature.debugArmCorruption` (a share
         * pull) or [FsCorruptionProbe.claim] (the one T4-A Files block pull), and both refuse in a
         * non-debuggable build.
         */
        val debugCorruptAtByte: Long? = null,
        /** Share pulls only: told how the phone's own stream ended. That is never a save. */
        val onEnded: ((ShareOffer.PullEnd) -> Unit)? = null,
        /**
         * Files pulls above 64 MiB on a session that negotiated `fs.blocks` (docs/protocol.md →
         * Block-verified, resumable pulls): streamed by [BlockPullSender], claimable only at the offset
         * the ack agreed. Null for every other pull, which keeps its old path exactly.
         */
        val blocks: BlockPlan? = null,
    )

    /**
     * How one block pull is sent: its block size, the agreed last-modified, an accepted resume, and a re-stat.
     * [stat] is given the stream being read, so the check reads the same descriptor the bytes come from
     * (defect 166) and can tell an in-place write from a replacement.
     */
    data class BlockPlan(
        val blockSize: Int,
        val mtimeMs: Long,
        val resume: FsBlocks.Resume?,
        val stat: (InputStream?) -> Pair<Long, Long>?,
    )

    private val pending = ConcurrentHashMap<String, Pending>()

    /**
     * A push the phone has agreed to receive and no socket has claimed yet.
     *
     * Separate from [pending] rather than a `direction` field on it, because the two share almost
     * nothing: a pull holds a source and streams out, a push holds a partial on disk, a resume
     * offset the phone chose, and a Room row that outlives the process. One type carrying both would
     * be half-null in either direction, and the half that is null is different each time.
     */
    data class Incoming(
        val transferId: String,
        val name: String,
        val size: Long,
        val sessionId: String,
        /** The digest the **Mac** agreed before sending, or null when it did not pre-hash. */
        val sha256: String?,
        /** Where the phone told the Mac to start. The digest must still cover byte 0 onward. */
        val offset: Long,
        val partial: FsPartial,
        /** `rootId/path` and the file name — how the Room row is found again on a later attempt. */
        val recordPath: String,
        val rootLabel: String,
        /**
         * The **application** context, for the record writes on the socket thread.
         *
         * Application rather than whatever was handed in: this map outlives any activity, and an
         * unclaimed push can sit here for the length of a session.
         */
        val context: Context,
    )

    private val incoming = ConcurrentHashMap<String, Incoming>()

    /** The ids of pushes this process is receiving now. Records with these ids are never cleaned up. */
    fun liveIncomingIds(): Set<String> = incoming.keys.toSet()

    /**
     * Transfers a `fs.transfer.cancel` has asked to stop, checked once per chunk.
     *
     * Cancelling **keeps** the partial, with its record — the opposite policy from a checksum
     * mismatch, and the difference is the whole point: an interrupted partial is a resumable
     * artifact, a checksum-failed partial is corrupt. Two states that both look like half a file on
     * disk and want opposite treatment.
     */
    private val cancelled = LiveStops()
    private val liveSockets = LiveSockets()
    private val counter = AtomicLong(0)

    private val completed = AtomicLong(0)
    private val failed = AtomicLong(0)
    /** Pulls that ended because the stream was closed or stopped — not completed, and not a fault. */
    private val stopped = AtomicLong(0)

    private fun tally(): String = "${completed.get()} completed / ${stopped.get()} stopped / ${failed.get()} failed since start"

    /**
     * Registers a `media.original` pull and returns its id, or null when the item is gone.
     *
     * The size and mime come from `MediaStore` at this moment rather than from the Mac's cached
     * `media.list` row: the file is the phone's truth, and a photo deleted between listing and
     * fetching must be a `NOT_FOUND` here rather than a transfer that streams a wrong length.
     */
    fun registerMediaPull(context: Context, id: Long, sessionId: String): Pending? {
        val uri = ContentUris.withAppendedId(
            MediaStore.Files.getContentUri(MediaStore.VOLUME_EXTERNAL),
            id,
        )
        val row = context.contentResolver.query(
            uri,
            arrayOf(
                MediaPayloads.COL_DISPLAY_NAME,
                MediaPayloads.COL_MIME,
                MediaPayloads.COL_SIZE,
            ),
            null,
            null,
            null,
        )?.use { cursor ->
            if (!cursor.moveToFirst()) return@use null
            Triple(
                cursor.getString(0) ?: "photo-$id",
                cursor.getString(1) ?: "application/octet-stream",
                cursor.getLong(2),
            )
        } ?: return null

        val transferId = nextId()
        val entry = Pending(
            transferId = transferId,
            name = row.first,
            mime = row.second,
            size = row.third,
            sessionId = sessionId,
            // Pre-hashed at or below the ceiling, as a Files pull is (docs/protocol.md → media.original,
            // 2026-09-29); null above it, so a 4 GB video never stalls this ack. Was always null.
            sha256 = prehashStream(row.first, row.third) { context.contentResolver.openInputStream(uri) },
            open = { context.contentResolver.openInputStream(uri) },
        )
        pending[transferId] = entry
        owners[transferId] = entry.sessionId
        LinkLog.i(
            "bulk",
            "media.original registered $transferId → ${row.first}, ${row.third} bytes, ${row.second}; " +
                "${pending.size} pending",
        )
        return entry
    }

    /** 128 random bits, never a counter and a clock (defect 148: `t-<n>-<millis mod 100000>` was guessable). */
    private fun nextId(): String = BulkClaim.newFilesTransferId().also { counter.incrementAndGet() }

    /**
     * The session token that agreed each transfer, kept from registration until its socket is done —
     * **including while it is live**, when it is in neither [pending] nor [incoming]. It is what
     * `fs.transfer.cancel` is checked against ([cancelFor]).
     */
    private val owners = ConcurrentHashMap<String, String>()

    /**
     * The largest file this will digest before answering `fs.transfer.begin`.
     *
     * Pre-hashing is what makes `verified: true` possible at all — without a digest agreed in
     * advance there is nothing for the receiver to compare against, and every transfer in this
     * project so far has reported `verified: false` for exactly that reason. It is bounded because
     * the hash happens **inside the ack**, on the control channel, with nothing able to report
     * progress: a 4 GB video would hold that channel for the length of a full read, which is the
     * argument `media.original` still stands on.
     *
     * 64 MB at the ~250 MB/s this handset reads at is a few hundred milliseconds. Above it the ack
     * carries `sha256: null` and says so, which is the same honest answer `media.original` gives —
     * and the log line beside it carries the size and the elapsed time, so the threshold can be
     * moved on evidence rather than on taste.
     */
    private const val PREHASH_MAX_BYTES = 64L * 1024 * 1024

    /**
     * Registers an `fs.transfer.begin` pull, pre-hashing where the file is small enough.
     *
     * The digest is computed **here**, before the ack, over the whole file — never over the part
     * that will be sent. On a resume the sender seeks to `offset` to send from while its digest
     * still covers everything from byte 0, which is the mirror image of the receiver's obligation
     * and the failure the payload spec spends its longest section on.
     */
    fun registerFsPull(
        store: FsStore,
        entry: FsPaths.Entry,
        sessionId: String,
    ): Pending? {
        if (entry.dir) return null
        val sha = prehash(store, entry)
        val transferId = nextId()
        val pendingEntry = Pending(
            transferId = transferId,
            name = entry.name,
            mime = entry.mime,
            size = entry.size,
            sessionId = sessionId,
            sha256 = sha,
            open = { store.openStream(entry.id) },
        )
        pending[transferId] = pendingEntry
        owners[transferId] = sessionId
        LinkLog.i(
            "bulk",
            "fs.transfer.begin registered $transferId → ${entry.name}, ${entry.size} bytes, " +
                "sha256=${sha?.take(12)?.plus("…") ?: "null (not pre-hashed)"}; ${pending.size} pending",
        )
        return pendingEntry
    }

    /**
     * Registers an `fs.blocks` pull: no pre-hash (the blocks are the verification), a re-stat of the
     * source for [BlockPullSender]'s stability check, and the accepted resume if there is one.
     */
    fun registerBlockPull(
        store: FsStore,
        entry: FsPaths.Entry,
        sessionId: String,
        blockSize: Int,
        resume: FsBlocks.Resume?,
        /** The byte [FsCorruptionProbe.claim] bound to this one transfer, or null — always null outside T4-A. */
        debugCorruptAtByte: Long? = null,
    ): Pending {
        val transferId = nextId()
        val pendingEntry = Pending(
            transferId = transferId,
            name = entry.name,
            mime = entry.mime,
            size = entry.size,
            sessionId = sessionId,
            sha256 = null,
            open = { store.openStream(entry.id) },
            debugCorruptAtByte = debugCorruptAtByte,
            // The same rule the ack used ([SourceStability]), now with the descriptor being read.
            blocks = BlockPlan(blockSize, entry.mtimeMs, resume) { handle -> SourceStability.recheck(store, entry.id, LiveStat.ofStream(handle)) },
        )
        pending[transferId] = pendingEntry
        owners[transferId] = sessionId
        if (debugCorruptAtByte != null) {
            LinkLog.e(
                "bulk",
                "PROBE BOUND (T4-A): $transferId → ${entry.name} will have byte $debugCorruptAtByte flipped after the " +
                    "phone hashes it; no other transfer carries it",
            )
        }
        LinkLog.i(
            "bulk",
            "fs.transfer.begin registered $transferId → ${entry.name}, ${entry.size} bytes, block-verified " +
                "(blockSize=$blockSize, ${FsBlocks.blockCountFor(entry.size, blockSize)} blocks" +
                (resume?.let { ", resuming at block ${it.verifiedBlocks} = byte ${it.from(blockSize)}" } ?: ", from byte 0") +
                "); ${pending.size} pending",
        )
        return pendingEntry
    }

    /**
     * Registers a **share** pull (docs/protocol.md → Share → Version 2): the staged private copy only,
     * bound to the session that began it, from byte 0, with the offer's digest agreed in advance.
     */
    fun registerSharePull(
        transferId: String,
        name: String,
        mime: String,
        size: Long,
        sha256: String,
        sessionToken: String,
        open: () -> InputStream?,
        debugCorruptAtByte: Long?,
        onEnded: (ShareOffer.PullEnd) -> Unit,
    ): Pending {
        val entry = Pending(
            transferId = transferId, name = name, mime = mime, size = size, sessionId = sessionToken,
            sha256 = sha256, open = open, boundSessionToken = sessionToken, requireOffsetZero = true,
            debugCorruptAtByte = debugCorruptAtByte, onEnded = onEnded,
        )
        pending[transferId] = entry
        owners[transferId] = entry.sessionId
        LinkLog.i("bulk", "share pull registered $transferId: $size bytes, bound to its session, offset 0 only; ${pending.size} pending")
        return entry
    }

    /**
     * The whole-file digest, or null when the file is too big to hash inside an ack.
     *
     * Both outcomes are logged at the same volume with the size and the elapsed time beside them,
     * per the counter rule: "12 unhashed" with no hashed count and no denominator of bytes reads as
     * whichever story the reader already believes.
     */
    private fun prehash(store: FsStore, entry: FsPaths.Entry): String? =
        prehashStream(entry.name, entry.size) { store.openStream(entry.id) }

    /** [prehash] for any source: Files entries and `MediaStore` originals share one rule and one log line. */
    private fun prehashStream(name: String, size: Long, open: () -> InputStream?): String? {
        if (size > PREHASH_MAX_BYTES) {
            LinkLog.i(
                "bulk",
                "not pre-hashing $name: $size bytes is over the ${PREHASH_MAX_BYTES} " +
                    "byte ceiling, so the ack carries sha256=null and the transfer will report " +
                    "verified=false",
            )
            return null
        }
        val startedAt = System.currentTimeMillis()
        val digest = MessageDigest.getInstance("SHA-256")
        val read = runCatching {
            open()?.use { input ->
                val buffer = ByteArray(CHUNK)
                var total = 0L
                while (true) {
                    val n = input.read(buffer)
                    if (n <= 0) break
                    digest.update(buffer, 0, n)
                    total += n
                }
                total
            }
        }.getOrElse {
            LinkLog.w("bulk", "pre-hash of $name failed; the ack will carry sha256=null", it)
            null
        } ?: return null

        val sha = digest.digest().joinToString("") { "%02x".format(it) }
        val elapsed = System.currentTimeMillis() - startedAt
        LinkLog.i(
            "bulk",
            "pre-hashed $name: $read bytes in ${elapsed}ms (${rateOf(read, elapsed)}), " +
                "sha256=${sha.take(12)}… — this is what makes verified=true possible",
        )
        return sha
    }

    /**
     * Stops a transfer, whether it has been claimed by a socket yet or not.
     *
     * Both states have to be handled and they are genuinely different: an unclaimed transfer is a
     * row in [pending] with no socket, and a live one is a thread inside [streamTo]. Answering
     * `stopped: true` for the first and forgetting the second would leave a cancelled transfer
     * still sending.
     */
    /**
     * `fs.transfer.cancel` from a Mac: honoured **only for the session's own transfers** (defect 148).
     * Another session's id, an id nobody owns, or a finished one is answered `stopped: false` and
     * nothing is flagged.
     */
    fun cancelFor(claimantToken: String?, transferId: String, reason: String): Boolean {
        val owner = owners[transferId]
        if (!BulkClaim.mayCancel(owner, claimantToken)) {
            LinkLog.w(
                "bulk",
                "fs.transfer.cancel $transferId (reason=$reason) refused: " +
                    (if (owner == null) "no such transfer is live or waiting" else "it belongs to a different session"),
            )
            return false
        }
        return cancel(transferId, reason)
    }

    /** Internal stop, for owners that already hold the transfer (Share's own offer ending). */
    fun cancel(transferId: String, reason: String): Boolean {
        val wasPending = pending.remove(transferId) != null
        cancelled.flag(transferId, reason)
        LinkLog.i(
            "bulk",
            "fs.transfer.cancel $transferId (reason=$reason): " +
                (if (wasPending) "it had not been claimed by a socket yet" else "flagged for the live stream") +
                "; ${pending.size} pending",
        )
        return true
    }

    private val endedSessions = EndedSessions()

    fun chunkMax(): Int = CHUNK

    /** Drops everything a dead session authorised, once per session. See [Pending]. */
    fun forgetSession(sessionId: String) {
        // Two features hear the same session end (defect 161): only the first call acts, and the
        // repeat says it is a repeat rather than reporting a second stop.
        if (!endedSessions.firstEnd(sessionId)) {
            LinkLog.i("bulk", "session end already handled for this session; nothing more to stop")
            return
        }
        val plan = BulkStops.sessionEndPlan(
            pendingOwners = pending.mapValues { it.value.sessionId },
            incomingOwners = incoming.mapValues { it.value.sessionId },
            owners = HashMap(owners),
            endedToken = sessionId,
        )
        plan.dropPending.forEach { pending.remove(it); owners.remove(it) }
        // An unclaimed push is dropped too, and its partial is **kept**: the bytes on disk are a
        // resumable artifact and the record beside them is what a later attempt looks up. Deleting
        // here would turn every dropped session into a restart from zero.
        plan.abandonPushes.forEach { incoming.remove(it)?.partial?.keep(); owners.remove(it) }
        // A live stream the ended session agreed is stopped before its next chunk (defect 157): its
        // digests and verdict could only have reached the Mac over that session. A push stopped this
        // way keeps its partial, exactly as a Mac's cancel does.
        plan.stopLive.forEach { cancelled.flagIfAbsent(it, BulkStops.SESSION_ENDED) }
        // And its socket is closed (defect 231): a stream blocked reading a dead socket never reaches
        // the flag above, so its catch — which records the true byte count — would never run.
        val closedSockets = liveSockets.close(plan.stopLive)
        // A T4-A arm names one session; once that session is gone nothing may use it.
        FsCorruptionProbe.sessionEnded(sessionId)
        if (plan.dropPending.isNotEmpty() || plan.abandonPushes.isNotEmpty() || plan.stopLive.isNotEmpty()) {
            LinkLog.i(
                "bulk",
                "session ended: dropped ${plan.dropPending.size} unclaimed pull(s) and " +
                    "${plan.abandonPushes.size} unclaimed push(es); partials kept; " +
                    "stopping ${plan.stopLive.size} live stream(s) it agreed, closing " +
                    "${closedSockets.size} socket(s)",
            )
        }
    }

    /**
     * Serves one bulk socket, start to finish, on the thread the accept loop hands over.
     *
     * The stream from [AuthenticatedChannel] is the same one the token was read from and must not be
     * re-wrapped — the header frame is very likely already sitting in that buffer.
     */
    fun serve(channel: AuthenticatedChannel) {
        val framing = BulkFraming(
            input = channel.input,
            output = channel.output,
            onViolation = { message ->
                // The cap refusal closes the socket and says which cap and which length, with the
                // frames and bytes already accepted beside it — a refusal with no denominator
                // cannot tell the first frame of a broken channel from the ten-thousandth frame of
                // a transfer that has moved 2 GB.
                LinkLog.e("bulk", message)
                channel.close()
            },
        )

        val header = try {
            framing.readHeader()
        } catch (e: Exception) {
            LinkLog.w("bulk", "no usable header frame; closing", e)
            channel.close()
            return
        }
        if (header == null) {
            LinkLog.w("bulk", "bulk socket closed before sending a header")
            channel.close()
            return
        }

        val parsed = runCatching {
            kotlinx.serialization.json.Json.parseToJsonElement(String(header, Charsets.UTF_8))
        }.getOrNull()
        val obj = parsed as? kotlinx.serialization.json.JsonObject
        val transferId = obj?.get("transferId")?.let {
            (it as? kotlinx.serialization.json.JsonPrimitive)?.content
        }
        val offset = obj?.get("offset")?.let {
            (it as? kotlinx.serialization.json.JsonPrimitive)?.content?.toLongOrNull()
        } ?: 0L

        // A push is claimed only by the session that agreed it (defect 148). Looked at before it is
        // taken, so a claim from another session cannot consume the rightful one's entry.
        val arrivingCandidate = transferId?.let { incoming[it] }
        if (arrivingCandidate != null) {
            if (BulkClaim.decidePush(true, arrivingCandidate.sessionId, channel.session.token) != BulkClaim.Decision.Claim) {
                failed.incrementAndGet()
                LinkLog.w("bulk", "push $transferId claimed by a DIFFERENT session — refused and closed, entry kept. ${tally()}")
                channel.close()
                return
            }
            val arriving = incoming.remove(transferId)
            if (arriving != null) {
                liveSockets.register(arriving.transferId) { channel.close() }
                try {
                    receiveFrom(channel, framing, arriving)
                } finally {
                    liveSockets.release(arriving.transferId)
                    owners.remove(transferId)
                    cancelled.forget(transferId)
                }
                return
            }
        }

        // Look before taking: a pull refuses a claim from the wrong session or at the wrong offset
        // WITHOUT consuming the entry, so a bad claim cannot take the rightful one's transfer. Every
        // pull is bound — a share pull to its own token, a Files or Photos pull to the session that
        // agreed it (defect 148; until 2026-09-29 those were claimable from any trusted session).
        val candidate = transferId?.let { pending[it] }
        val claimToken = candidate?.let { BulkClaim.claimToken(it.boundSessionToken, it.sessionId) }
        val requiredOffset = candidate?.blocks?.let { FsBlocks.requiredOffset(it.resume, it.blockSize) }
        when (BulkClaim.decide(candidate != null, claimToken, candidate?.requireOffsetZero ?: false, channel.session.token, offset, requiredOffset)) {
            BulkClaim.Decision.WrongSession -> {
                failed.incrementAndGet()
                LinkLog.w("bulk", "pull $transferId claimed by a DIFFERENT session — refused and closed, entry kept. ${tally()}")
                channel.close()
                return
            }
            BulkClaim.Decision.WrongOffset -> {
                failed.incrementAndGet()
                LinkLog.w(
                    "bulk",
                    if (requiredOffset != null) {
                        "block pull $transferId asked for offset $offset where its ack agreed $requiredOffset; refused and closed, entry kept. ${tally()}"
                    } else {
                        "share pull $transferId asked for offset $offset — share has no resume; refused and closed, entry kept. ${tally()}"
                    },
                )
                channel.close()
                return
            }
            BulkClaim.Decision.Claim, BulkClaim.Decision.Unknown -> Unit
        }
        val entry = transferId?.let { id -> candidate?.takeIf { pending.remove(id, it) } }
        if (entry == null) {
            failed.incrementAndGet()
            LinkLog.w(
                "bulk",
                "bulk header names transferId=$transferId, which is not pending — refusing. ${tally()}",
            )
            channel.session.sendError(
                requestId = java.util.UUID.randomUUID().toString(),
                code = ErrorCode.NOT_FOUND,
                message = "That transfer is not waiting on this phone.",
                // No `feature` (defect 149): the id names no transfer, so which feature it was is
                // unknown — it was hard-coded "photos" whatever the Mac had asked for.
                feature = null,
            )
            channel.close()
            return
        }

        liveSockets.register(entry.transferId) { channel.close() }
        try {
            streamTo(channel, framing, entry, offset)
        } finally {
            liveSockets.release(entry.transferId)
            owners.remove(entry.transferId)
            cancelled.forget(entry.transferId)
        }
    }

    /**
     * Agrees a push and returns what the ack must carry, or null when the destination is unusable.
     *
     * ### The resume offset is decided here, from the record and never from the filename
     *
     * `docs/protocol.md`: *anything that decides to append to, delete or overwrite consults the
     * transfer record, not the filename.* A granted tree is `DCIM` or `Documents`, shared with every
     * downloader on the device, and all of them write `.part` files. Resuming from an unrecorded
     * partial would mean **appending our bytes to a stranger's half-finished download and then
     * renaming the result over their file** — so [FsPartials.resumeFrom] refuses without a record
     * and the refusal is logged with its reason.
     */
    /** What [registerFsPush] agreed, or why it could not. */
    sealed interface PushRegistration {
        data class Agreed(val entry: Incoming) : PushRegistration
        /** The destination is unusable: no parent, not writable, or the provider refused. */
        object Unusable : PushRegistration
        /** An unrecorded `.part` that may be another app's sits at the destination (defect 229). */
        data class ForeignPartial(val partName: String) : PushRegistration
    }

    fun registerFsPush(
        context: Context,
        store: FsStore,
        segments: List<String>,
        name: String,
        size: Long,
        sha256: String?,
        sessionId: String,
    ): PushRegistration {
        val partial = store.openPartial(segments, name) ?: return PushRegistration.Unusable
        val recordPath = "${store.rootId}/${FsPaths.joinPath(segments)}"
        val recorded = runBlocking {
            runCatching {
                ConnectSuiteDatabase.get(context).transferDao().findIncomingAt(recordPath, name)
            }.getOrNull()
        }
        // Passed straight through, not `takeIf { it > 0 }`. `openPartial` always leaves a partial,
        // so an empty one is "the partial is empty" and never "there is no partial file" — two
        // reasons that exist precisely to be told apart in the log, and collapsing them once
        // already made a zero-byte resume read as a missing file.
        val decision = FsPartials.resumeFrom(
            partBytes = partial.bytesOnDisk,
            recordedBytes = recorded?.bytesTransferred,
            totalBytes = size,
            createdNow = partial.createdNow,
            digestAgreed = sha256 != null,
        )
        val offset = when (decision) {
            is FsPartials.Resume.FromOffset -> decision.offset
            is FsPartials.Resume.FromZero -> {
                // Starting at 0 empties the partial (defect 229), which is only safe on one that is
                // provably ours. A stranger's `.part` in a shared folder is left alone instead.
                if (!FsPartials.mayStartOver(partial.bytesOnDisk, recorded?.bytesTransferred, store.ownsEveryPartial)) {
                    LinkLog.w(
                        "bulk",
                        "push of $name into ${store.rootId} refused: ${decision.why}; it is left alone " +
                            "rather than emptied",
                    )
                    return PushRegistration.ForeignPartial(FsPartials.partNameFor(name))
                }
                // Logged with the reason on the line, because "starting from zero" and "resuming"
                // are indistinguishable in a byte count and the reason is what tells a stranger's
                // partial from our own.
                LinkLog.i(
                    "bulk",
                    "push of $name into ${store.rootId} starts at 0, replacing what the partial held: ${decision.why}",
                )
                0L
            }
        }

        val transferId = nextId()
        val now = System.currentTimeMillis()
        runBlocking {
            runCatching {
                // Defect 236: this row replaces the unfinished one it continues, in one transaction,
                // or a resumed push leaves "Paused · resumes when the Mac is back" beside a file
                // that has arrived. A transfer still live here is never retired.
                ConnectSuiteDatabase.get(context).transferDao().recordIncomingPush(
                    TransferEntity(
                        transferId = transferId,
                        jobId = sessionId,
                        peerDeviceId = sessionId,
                        direction = TransferDirection.INCOMING,
                        fileName = name,
                        relativePath = recordPath,
                        mimeType = "application/octet-stream",
                        totalBytes = size,
                        bytesTransferred = offset,
                        status = TransferStatus.PENDING,
                        checksum = sha256,
                        localUri = null,
                        startedAtMillis = now,
                        updatedAtMillis = now,
                    ),
                    liveIds = incoming.keys.toSet(),
                )
            }.onSuccess { retired ->
                if (retired > 0) {
                    LinkLog.i(
                        "bulk",
                        "push $transferId of $name replaces $retired unfinished record(s) at this destination " +
                            "(the push it continues or restarts)",
                    )
                }
            }.onFailure {
                // A push with no row is a push that cannot resume. It is allowed to proceed — losing
                // resume is better than refusing the transfer — and the loss is said out loud rather
                // than discovered later as "resume does not work".
                LinkLog.w("bulk", "push $transferId has no record; it will not be resumable", it)
            }
        }

        val entry = Incoming(
            transferId = transferId,
            name = name,
            size = size,
            sessionId = sessionId,
            sha256 = sha256,
            offset = offset,
            partial = partial,
            recordPath = recordPath,
            rootLabel = store.label,
            context = context.applicationContext,
        )
        incoming[transferId] = entry
        owners[transferId] = sessionId
        return PushRegistration.Agreed(entry)
    }

    /**
     * Receives one push, start to finish.
     *
     * The mirror of [streamTo], and the digest rule is the same one from the other side: **it covers
     * the whole file, not the part that moved.** On a resume the bytes already on disk are read back
     * and fed through the digest before the first arriving chunk, because the digest the Mac agreed
     * is over the whole file — a digest that started at the offset would report `CHECKSUM_MISMATCH`
     * on a byte-perfect file and then delete the partial the phone already held.
     */
    private fun receiveFrom(channel: AuthenticatedChannel, framing: BulkFraming, entry: Incoming) {
        val startedAt = System.currentTimeMillis()
        var received = 0L
        var lastReport = 0L
        var lastRecord = 0L
        val digest = MessageDigest.getInstance("SHA-256")
        val context = entry.context

        try {
            if (entry.offset > 0) {
                digestExistingPartial(entry, digest)
                LinkLog.i(
                    "bulk",
                    "${entry.transferId} resuming at ${entry.offset} of ${entry.size}; the digest " +
                        "covers the bytes already on disk",
                )
            }

            // Offset 0 replaces the partial; anything else appends (defect 229). FsPartials decides.
            val out = FsPartials.sinkFor(entry.partial, entry.offset)
                ?: throw IllegalStateException("the partial could not be opened for writing")
            out.use { sink ->
                while (true) {
                    cancelled.take(entry.transferId)?.let { why ->
                        throw java.io.InterruptedIOException("${BulkStops.describe(why)} after $received bytes")
                    }
                    val chunk = framing.readChunk() ?: break
                    if (chunk.isEmpty()) continue
                    sink.write(chunk)
                    digest.update(chunk, 0, chunk.size)
                    received += chunk.size

                    val now = System.currentTimeMillis()
                    if (now - lastReport >= PROGRESS_INTERVAL_MS) {
                        lastReport = now
                        reportIncoming(channel, entry, entry.offset + received, startedAt)
                    }
                    // The record is what a later attempt resumes from, so it is written as the bytes
                    // land rather than at the end. A row updated only on success would make every
                    // interruption — the one case resume exists for — restart from zero.
                    if (now - lastRecord >= 1_000) {
                        lastRecord = now
                        updateRecord(context, entry, entry.offset + received, TransferStatus.RUNNING)
                    }
                }
                sink.flush()
            }

            val total = entry.offset + received
            val elapsed = System.currentTimeMillis() - startedAt
            val sha = digest.digest().joinToString("") { "%02x".format(it) }
            val expected = entry.sha256

            // **Defect 56 — the most serious thing found in Phase 5, and this is the line that
            // catches it.** A stream that ended early is an interruption, not a completion, and
            // when the Mac agreed no digest there is nothing else that knows: the length agreed on
            // the control channel is the only witness. Above the 64 MB pre-hash ceiling *every*
            // push agrees no digest, so this was the ordinary large-file path, not an edge.
            //
            // The decision is [FsPartials.arrivalVerdict]'s and not this function's, because the
            // original defect was exactly this branch deciding for itself where no test could
            // reach it. `FsArrivalTest` owns the rule, including the ordering — length before
            // digest — that keeps a truncated arrival resumable instead of destroying it as
            // corrupt.
            val verdict = FsPartials.arrivalVerdict(
                received = total,
                agreed = entry.size,
                expectedSha = expected,
                actualSha = sha,
                // The file as the store measures it now the stream is closed (defect 229): the digest
                // covers only what streamed, so a longer file is caught here and never certified.
                onDisk = runCatching { entry.partial.bytesOnDisk }.getOrNull(),
            )

            // The partial is KEPT and the record holds what arrived, which is what makes the next
            // attempt resume rather than restart.
            if (verdict is FsPartials.Arrival.Short) {
                failed.incrementAndGet()
                entry.partial.keep()
                updateRecord(context, entry, total, TransferStatus.PAUSED)
                LinkLog.w(
                    "bulk",
                    "${entry.transferId} ${entry.name} ended early: $total of ${entry.size} bytes. " +
                        "The partial is kept and the next attempt resumes from it — ${tally()}",
                )
                sendDone(channel, entry.transferId) {
                    put("ok", false)
                    put("code", ErrorCode.TRANSFER_FAILED)
                    put(
                        "message",
                        "${entry.name} stopped after $total of ${entry.size} bytes and can be " +
                            "resumed.",
                    )
                    put("bytes", total)
                    put("elapsedMs", elapsed)
                    put("verified", false)
                }
                return
            }
            if (verdict is FsPartials.Arrival.Overrun) {
                // More than was agreed. The digest would catch it when one exists, and nothing would
                // when it does not — so it is caught here, and the bytes go rather than being
                // committed at the final name.
                failed.incrementAndGet()
                entry.partial.discardAsFailed(
                    FsPartials.sidecarText(
                        name = entry.name,
                        whenIso = nowIso(),
                        bytes = total,
                        expected = "${entry.size} bytes",
                        actual = "${verdict.received} bytes",
                    ),
                )
                updateRecord(context, entry, 0L, TransferStatus.FAILED)
                LinkLog.e(
                    "bulk",
                    "${entry.transferId} ${entry.name} overran: ${verdict.received} bytes on disk " +
                        "($total streamed) where ${entry.size} were agreed. The partial was deleted — ${tally()}",
                )
                sendDone(channel, entry.transferId) {
                    put("ok", false)
                    put("code", ErrorCode.TRANSFER_FAILED)
                    put("message", "${entry.name} sent more bytes than were agreed, so it was discarded.")
                    put("bytes", total)
                    put("elapsedMs", elapsed)
                    put("verified", false)
                }
                return
            }

            if (verdict is FsPartials.Arrival.Corrupt) {
                failed.incrementAndGet()
                entry.partial.discardAsFailed(
                    FsPartials.sidecarText(
                        name = entry.name,
                        whenIso = nowIso(),
                        bytes = total,
                        expected = verdict.expected,
                        actual = verdict.actual,
                    ),
                )
                updateRecord(context, entry, 0L, TransferStatus.FAILED)
                LinkLog.e(
                    "bulk",
                    "${entry.transferId} ${entry.name} arrived corrupt: agreed " +
                        "${verdict.expected.take(12)}…, " +
                        "received ${sha.take(12)}… over $total bytes. The partial was deleted and a " +
                        "${FsPartials.failedNameFor(entry.name)} note left in its place — ${tally()}",
                )
                sendDone(channel, entry.transferId) {
                    put("ok", false)
                    put("code", ErrorCode.CHECKSUM_MISMATCH)
                    put(
                        "message",
                        "${entry.name} arrived on the phone with the wrong contents, so it was " +
                            "deleted. Sending it again starts from zero.",
                    )
                    put("bytes", total)
                    put("elapsedMs", elapsed)
                    put("verified", false)
                    put("sha256", sha)
                }
                return
            }

            // Where the time after the bytes goes, per file (2026-09-29): a 1 MiB push spent
            // ≈ 50 ms on bytes and ≈ 165 ms after them, and only the split says which step owns it.
            val lastByteAt = System.currentTimeMillis()
            val finished = entry.partial.commit()
            val publishedAt = System.currentTimeMillis()
            if (finished == null) {
                failed.incrementAndGet()
                updateRecord(context, entry, total, TransferStatus.FAILED)
                LinkLog.e(
                    "bulk",
                    "${entry.transferId} received all $total bytes and could not rename the partial " +
                        "to ${entry.name}; the partial is kept — ${tally()}",
                )
                sendDone(channel, entry.transferId) {
                    put("ok", false)
                    put("code", ErrorCode.TRANSFER_FAILED)
                    put(
                        "message",
                        "${entry.name} arrived but the phone could not put it in place. The partial " +
                            "is still there and sending again will resume.",
                    )
                    put("bytes", total)
                    put("elapsedMs", elapsed)
                    put("verified", false)
                }
                return
            }

            // Everything below is the one remaining verdict, and it is read off the verdict rather
            // than recomputed: `verified` is the difference between "the bytes were checked" and
            // "nobody looked", and deriving it a second time here is how the two answers drift.
            val verified = (verdict as FsPartials.Arrival.Complete).verified
            completed.incrementAndGet()
            updateRecord(context, entry, total, TransferStatus.COMPLETED)
            val recordedAt = System.currentTimeMillis()
            reportIncoming(channel, entry, total, startedAt)
            sendDone(channel, entry.transferId) {
                put("ok", true)
                put("bytes", total)
                put("elapsedMs", elapsed)
                put("verified", verified)
                put("sha256", sha)
            }
            LinkLog.i(
                "bulk",
                "${entry.transferId} received ${entry.name} into ${entry.rootLabel}: $total bytes " +
                    "in ${elapsed}ms (${rateOf(received, elapsed)}), sha256=${sha.take(12)}…, " +
                    "verified=$verified " +
                    (if (verified) "(agreed in advance and matched)" else "(nothing was agreed in advance)") +
                    "; after the bytes were closed and checked: publish ${publishedAt - lastByteAt} ms, record ${recordedAt - publishedAt} ms, " +
                    "verdict sent at +${System.currentTimeMillis() - lastByteAt} ms" +
                    " — ${tally()}; ${framing.tally.summary()}",
            )
            // Only here, after the Complete verdict: a stopped, short, overrun or corrupt arrival
            // is not "received", and the notification must never say it was.
            ReceivedFileNotifications.arrived(
                context = context,
                name = entry.name,
                sizeBytes = total,
                folderLabel = entry.rootLabel,
                peerName = channel.session.peerName,
                verified = verified,
            )
        } catch (e: Exception) {
            val total = entry.offset + received
            val elapsed = System.currentTimeMillis() - startedAt
            // The partial is KEPT. An interrupted push is a resumable artifact and the record beside
            // it is what the next attempt looks up — the opposite of the checksum path above, and
            // the difference is the whole reason both exist.
            entry.partial.keep()
            updateRecord(context, entry, total, TransferStatus.PAUSED)
            val how = BulkStops.classifyFailure(null, e)
            // Counted before the line is built: the line carries the tally, and it must include this stop.
            if (how.expected) stopped.incrementAndGet() else failed.incrementAndGet()
            val line = "${entry.transferId} push ${how.words} after $received bytes ($total of ${entry.size}) in " +
                "${elapsed}ms; the partial is kept and is resumable — ${tally()}; " + framing.tally.summary()
            if (how.expected) LinkLog.i("bulk", "$line (${e.javaClass.simpleName})") else LinkLog.e("bulk", line, e)
            runCatching {
                sendDone(channel, entry.transferId) {
                    put("ok", false)
                    put("code", ErrorCode.TRANSFER_FAILED)
                    put("message", "${entry.name} stopped after $total bytes and can be resumed.")
                    put("bytes", total)
                    put("elapsedMs", elapsed)
                    put("verified", false)
                }
            }
        } finally {
            channel.close()
        }
    }

    /**
     * Feeds the bytes already on disk through [digest] before the first arriving chunk.
     *
     * The receive-side twin of [digestSkipped]. It reads the partial back rather than trusting the
     * recorded length, because the digest must cover the bytes that are **actually there**.
     */
    private fun digestExistingPartial(entry: Incoming, digest: MessageDigest) {
        val stream = entry.partial.read()
            ?: throw IllegalStateException("the partial could not be read back for the digest")
        stream.use { input ->
            val buffer = ByteArray(CHUNK)
            var covered = 0L
            while (covered < entry.offset) {
                val want = minOf(CHUNK.toLong(), entry.offset - covered).toInt()
                val read = input.read(buffer, 0, want)
                if (read <= 0) break
                digest.update(buffer, 0, read)
                covered += read
            }
            if (covered != entry.offset) {
                throw IllegalStateException(
                    "the partial holds $covered bytes where the resume offset says ${entry.offset}",
                )
            }
        }
    }

    private fun nowIso(): String = java.text.SimpleDateFormat(
        "yyyy-MM-dd'T'HH:mm:ssXXX",
        java.util.Locale.US,
    ).format(java.util.Date())

    private fun updateRecord(
        context: Context,
        entry: Incoming,
        bytes: Long,
        status: TransferStatus,
    ) {
        runBlocking {
            runCatching {
                val dao = ConnectSuiteDatabase.get(context).transferDao()
                dao.updateProgress(entry.transferId, bytes, System.currentTimeMillis())
                dao.updateStatus(entry.transferId, status, null, System.currentTimeMillis())
            }.onFailure { LinkLog.w("bulk", "${entry.transferId} record update failed", it) }
        }
    }

    private fun reportIncoming(
        channel: AuthenticatedChannel,
        entry: Incoming,
        bytes: Long,
        startedAt: Long,
    ) {
        val elapsed = (System.currentTimeMillis() - startedAt).coerceAtLeast(1)
        channel.session.send(
            Envelope(
                type = MessageType.FS_TRANSFER_PROGRESS,
                payload = buildJsonObject {
                    put("transferId", entry.transferId)
                    put("bytes", bytes)
                    put("total", entry.size)
                    put("bytesPerSecond", (bytes - entry.offset) * 1000 / elapsed)
                },
            ),
        )
    }

    private fun sendDone(
        channel: AuthenticatedChannel,
        transferId: String,
        body: kotlinx.serialization.json.JsonObjectBuilder.() -> Unit,
    ) {
        channel.session.send(
            Envelope(
                type = MessageType.FS_TRANSFER_DONE,
                payload = buildJsonObject {
                    put("transferId", transferId)
                    body()
                },
            ),
        )
    }

    private fun streamTo(
        channel: AuthenticatedChannel,
        framing: BulkFraming,
        entry: Pending,
        offset: Long,
    ) {
        entry.blocks?.let { return streamBlocks(channel, framing, entry, it) }
        val startedAt = System.currentTimeMillis()
        var sent = 0L
        var lastReport = 0L
        val digest = MessageDigest.getInstance("SHA-256")
        // How the stream ended, for a share pull's `onEnded`. FAILED unless a branch below says otherwise.
        var end = ShareOffer.PullEnd.FAILED

        try {
            entry.open().use { input ->
                if (input == null) throw IllegalStateException("the file could not be opened")

                // The digest covers the whole file; the *send* starts at `offset`. Those are two
                // different positions and conflating them is the failure the payload proposal
                // spends its longest section on: a resumed transfer whose digest starts at the
                // offset reports CHECKSUM_MISMATCH on a byte-perfect file, and the deletion rule
                // then throws away the partial the receiver already held.
                if (offset > 0) {
                    digestSkipped(input, digest, offset)
                    LinkLog.i(
                        "bulk",
                        "${entry.transferId} resuming at $offset of ${entry.size}; the digest covers " +
                            "the skipped bytes too",
                    )
                }

                val buffer = ByteArray(CHUNK)
                while (true) {
                    cancelled.take(entry.transferId)?.let { why ->
                        throw java.io.InterruptedIOException("${BulkStops.describe(why)} after $sent of ${entry.size} bytes")
                    }
                    val read = input.read(buffer)
                    if (read <= 0) break
                    val chunk = if (read == buffer.size) buffer else buffer.copyOf(read)
                    // The digest takes the TRUE bytes first. Anything the probe does below is
                    // invisible to it, which is the point: a corrupt link leaves the sender's
                    // digest correct and the receiver's wrong, and that disagreement is the thing
                    // `CHECKSUM_MISMATCH` exists to report.
                    digest.update(chunk, 0, read)
                    corruptIfArmed(entry, chunk, offset + sent)
                    framing.writeChunk(chunk)
                    sent += read

                    val now = System.currentTimeMillis()
                    if (now - lastReport >= PROGRESS_INTERVAL_MS) {
                        lastReport = now
                        report(channel, entry, offset + sent, startedAt)
                    }
                }
            }

            val elapsed = System.currentTimeMillis() - startedAt
            val sha = digest.digest().joinToString("") { "%02x".format(it) }

            // The phone's own verdict, and it is a real check rather than a formality: the digest
            // was agreed before a byte moved, and this one covers the whole file including any
            // bytes skipped by a resume. They disagree when the file changed under the read — or
            // when a resumed digest started in the wrong place, which is the failure that reports
            // corruption on a perfect file and then deletes it.
            val expected = entry.sha256
            if (expected != null && expected != sha) {
                end = ShareOffer.PullEnd.SOURCE_CHANGED
                failed.incrementAndGet()
                LinkLog.e(
                    "bulk",
                    "${entry.transferId} the file changed while it was being sent: agreed " +
                        "${expected.take(12)}…, read ${sha.take(12)}… over ${offset + sent} bytes — " +
                        "${tally()}",
                )
                channel.session.send(
                    Envelope(
                        type = MessageType.FS_TRANSFER_DONE,
                        payload = buildJsonObject {
                            put("transferId", entry.transferId)
                            put("ok", false)
                            put("code", ErrorCode.CHECKSUM_MISMATCH)
                            put(
                                "message",
                                "${entry.name} changed on the phone while it was being sent, so " +
                                    "what arrived does not match what was agreed.",
                            )
                            put("bytes", offset + sent)
                            put("elapsedMs", elapsed)
                            put("verified", false)
                            put("sha256", sha)
                        },
                    ),
                )
                return
            }
            completed.incrementAndGet()
            end = ShareOffer.PullEnd.SENT

            // The final progress event is never throttled. Most transfers on a LAN finish inside one
            // 250 ms window, so the common case is a transfer with no intermediate progress at all —
            // and a Mac that waits for a stream before believing a transfer started would show every
            // small file as stalled. `bytes == total` always arrives.
            report(channel, entry, offset + sent, startedAt)
            channel.session.send(
                Envelope(
                    type = MessageType.FS_TRANSFER_DONE,
                    payload = buildJsonObject {
                        put("transferId", entry.transferId)
                        put("ok", true)
                        put("bytes", offset + sent)
                        put("elapsedMs", elapsed)
                        // True only when a digest was agreed **before** the transfer and the one
                        // computed while streaming matches it. `media.original` acks
                        // `sha256: null`, so it still reports false; `fs.transfer.begin` pre-hashes
                        // and is the first thing in this project that can report true.
                        //
                        // A separate field from `ok` precisely so a success nobody checked cannot
                        // look like a success that was.
                        put("verified", expected != null)
                        put("sha256", sha)
                    },
                ),
            )
            LinkLog.i(
                "bulk",
                "${entry.transferId} sent ${offset + sent} of ${entry.size} bytes in ${elapsed}ms " +
                    "(${rateOf(sent, elapsed)}), sha256=${sha.take(12)}…, " +
                    "verified=${expected != null} " +
                    (if (expected != null) "(agreed in advance and matched)" else "(nothing was agreed in advance)") +
                    " — " +
                    "${tally()}; ${framing.tally.summary()}",
            )
        } catch (e: Exception) {
            val elapsed = System.currentTimeMillis() - startedAt
            val how = BulkStops.classifyFailure(null, e)
            // Counted before the line is built: the line carries the tally, and it must include this stop.
            if (how.expected) stopped.incrementAndGet() else failed.incrementAndGet()
            val line = "${entry.transferId} pull ${how.words} after $sent of ${entry.size} bytes in ${elapsed}ms — " +
                "${tally()}; ${framing.tally.summary()}"
            if (how.expected) LinkLog.i("bulk", "$line (${e.javaClass.simpleName})") else LinkLog.e("bulk", line, e)
            runCatching {
                channel.session.send(
                    Envelope(
                        type = MessageType.FS_TRANSFER_DONE,
                        payload = buildJsonObject {
                            put("transferId", entry.transferId)
                            put("ok", false)
                            put("code", ErrorCode.TRANSFER_FAILED)
                            put("message", "${entry.name} stopped after $sent bytes.")
                            put("bytes", offset + sent)
                            put("elapsedMs", elapsed)
                            put("verified", false)
                        },
                    ),
                )
            }
        } finally {
            channel.close()
            // Share pulls only. Guarded: a failing listener must not turn a finished stream into a crash.
            entry.onEnded?.let { listener ->
                runCatching { listener(end) }.onFailure { LinkLog.w("bulk", "${entry.transferId} onEnded failed: ${it.message}") }
            }
        }
    }

    /**
     * The `fs.blocks` path: [BlockPullSender] does the reading, hashing and source checks; this only
     * connects it to the socket and the control channel. The debug corruption probe still flips a byte
     * **after** the sender hashed it, so the Mac's block check is what must catch it.
     */
    private fun streamBlocks(channel: AuthenticatedChannel, framing: BulkFraming, entry: Pending, plan: BlockPlan) {
        val startedAt = System.currentTimeMillis()
        val from = FsBlocks.requiredOffset(plan.resume, plan.blockSize)
        // Why the stream was stopped, when it was: the Mac's own request, or its session ending.
        var stopWhy: String? = null
        try {
            val outcome = (entry.open() ?: throw IllegalStateException("the file could not be opened")).use { input ->
                BlockPullSender(entry.size, plan.mtimeMs, plan.blockSize, plan.resume, chunk = CHUNK).run(
                    input,
                    { plan.stat(input) },
                    { cancelled.take(entry.transferId)?.also { stopWhy = it } != null },
                    object : BlockPullSender.Sink {
                        override fun chunk(buffer: ByteArray, length: Int, absoluteStart: Long) {
                            val out = if (length == buffer.size) buffer else buffer.copyOf(length)
                            corruptIfArmed(entry, out, absoluteStart, plan.blockSize.toLong())
                            framing.writeChunk(out)
                        }
                        override fun blocks(first: Long, digests: List<String>) {
                            channel.session.send(Envelope(type = MessageType.FS_TRANSFER_BLOCKS, payload = FsBlocks.blocksPayload(entry.transferId, first, digests)))
                        }
                        override fun progress(phase: String, bytes: Long) {
                            val elapsed = maxOf(1L, System.currentTimeMillis() - startedAt)
                            channel.session.send(
                                Envelope(
                                    type = MessageType.FS_TRANSFER_PROGRESS,
                                    payload = buildJsonObject {
                                        put("transferId", entry.transferId)
                                        put("bytes", bytes)
                                        put("total", entry.size)
                                        put("bytesPerSecond", maxOf(0L, bytes - from) * 1000 / elapsed)
                                        put("phase", phase)
                                    },
                                ),
                            )
                        }
                    },
                )
            }
            val elapsed = System.currentTimeMillis() - startedAt
            // The verdict first, then the count: a pull whose verdict could not be handed to a live
            // session is not "sent in full" — the Mac cannot confirm it (defect 157).
            val verdictQueued = channel.session.send(
                Envelope(
                    type = MessageType.FS_TRANSFER_DONE,
                    payload = FsBlocks.donePayload(entry.transferId, entry.name, outcome, entry.size, plan.blockSize, plan.resume, elapsed),
                ),
            )
            val sentInFull = BulkStops.sentInFull(outcome is BlockPullSender.Outcome.Sent, verdictQueued)
            val end = BulkStops.endOf(sentInFull, stoppedByRequest = outcome is BlockPullSender.Outcome.Cancelled)
            when (end) {
                BulkStops.End.COMPLETED -> completed.incrementAndGet()
                BulkStops.End.STOPPED -> stopped.incrementAndGet()
                BulkStops.End.FAILED -> failed.incrementAndGet()
            }
            val line = "${entry.transferId} block pull ${BulkStops.outcomeWord(end == BulkStops.End.STOPPED, outcome.javaClass.simpleName)}: ${from + outcome.bytesSent} of ${entry.size} bytes " +
                "(${outcome.bytesSent} sent this time${if (from > 0) ", resumed at $from" else ""}) in ${elapsed}ms " +
                "(${rateOf(outcome.bytesSent, elapsed)})" +
                when (outcome) {
                    is BlockPullSender.Outcome.Sent -> ", ${outcome.blockCount} blocks, manifest ${outcome.manifestRoot.take(12)}…" +
                        (if (sentInFull) "" else " — every byte went out, but its verdict could not be sent: the session had ended, so the Mac cannot confirm it; not counted as completed")
                    is BlockPullSender.Outcome.SourceChanged -> " — ${outcome.why}: ${outcome.detail}"
                    is BlockPullSender.Outcome.Cancelled -> " — ${BulkStops.describe(stopWhy ?: "")}"
                } + " — ${tally()}; ${framing.tally.summary()}"
            if (end.warn) LinkLog.w("bulk", line) else LinkLog.i("bulk", line)
        } catch (e: Exception) {
            val elapsed = System.currentTimeMillis() - startedAt
            val how = BulkStops.classifyFailure(stopWhy, e)
            if (how.expected) {
                // Not completed, and not a fault either: a normal-level line with no stack trace.
                stopped.incrementAndGet()
                LinkLog.i("bulk", "${entry.transferId} block pull ${how.words} after ${elapsed}ms (${e.javaClass.simpleName}) — ${tally()}; ${framing.tally.summary()}")
            } else {
                failed.incrementAndGet()
                LinkLog.e("bulk", "${entry.transferId} block pull ${how.words} in ${elapsed}ms — ${tally()}; ${framing.tally.summary()}", e)
            }
            runCatching {
                channel.session.send(
                    Envelope(
                        type = MessageType.FS_TRANSFER_DONE,
                        payload = buildJsonObject {
                            put("transferId", entry.transferId)
                            put("ok", false)
                            put("code", ErrorCode.TRANSFER_FAILED)
                            put("message", "${entry.name} stopped.")
                            put("elapsedMs", elapsed)
                            put("verified", false)
                        },
                    ),
                )
            }
        } finally {
            channel.close()
        }
    }

    /**
     * Feeds [count] bytes through [digest] without sending them, then leaves the stream positioned.
     *
     * `skip` is not usable here: it may skip fewer bytes than asked and, more to the point, skipping
     * would leave those bytes out of the digest — which is the bug this whole method exists to
     * prevent. v1's `TransferManager.skipBuffer` did the same thing for the same reason.
     */
    private fun digestSkipped(input: InputStream, digest: MessageDigest, count: Long) {
        val buffer = ByteArray(CHUNK)
        var remaining = count
        while (remaining > 0) {
            val want = minOf(remaining, buffer.size.toLong()).toInt()
            val read = input.read(buffer, 0, want)
            if (read <= 0) break
            digest.update(buffer, 0, read)
            remaining -= read
        }
    }

    /**
     * Flips one byte of the outgoing stream, **only** when this transfer's own entry carries one
     * ([Pending.debugCorruptAtByte]). There is no global hook: a transfer nobody bound is never touched.
     *
     * The checksum-mismatch branch cannot be run without corruption that the digest does **not** see,
     * so the byte is flipped *after* the digest has taken the true bytes — which is what a corrupt link
     * does: the sender's digest is right, the receiver's is not, and the disagreement is the finding.
     * It is here rather than in a standalone tool for the reason `BulkClient.interruptAfterBytes` is in
     * `bulk.ts`: **the stimulus is injected; the mechanism under test stays the product's.**
     *
     * Refuses silently for no offset, and shouts when it does act — an `E` line naming the transfer
     * and the offset, so a `CHECKSUM_MISMATCH` in a log can always be traced to whether somebody
     * asked for it.
     */
    private fun corruptIfArmed(entry: Pending, chunk: ByteArray, absoluteStart: Long, blockSize: Long? = null) {
        val at = entry.debugCorruptAtByte ?: return
        val was = FsCorruptionProbe.flip(chunk, absoluteStart, at) ?: return
        val index = (at - absoluteStart).toInt()
        LinkLog.e(
            "bulk",
            "PROBE: ${entry.transferId} byte $at deliberately flipped from $was to ${chunk[index]} " +
                "AFTER the digest took the true value. ${FsCorruptionProbe.expectation(at, blockSize)} " +
                "Nothing in a release build can reach this line.",
        )
    }

    private fun report(channel: AuthenticatedChannel, entry: Pending, bytes: Long, startedAt: Long) {
        val elapsed = maxOf(1L, System.currentTimeMillis() - startedAt)
        channel.session.send(
            Envelope(
                type = MessageType.FS_TRANSFER_PROGRESS,
                payload = buildJsonObject {
                    put("transferId", entry.transferId)
                    put("bytes", bytes)
                    put("total", entry.size)
                    put("bytesPerSecond", bytes * 1000 / elapsed)
                },
            ),
        )
    }

    private fun rateOf(bytes: Long, elapsedMs: Long): String {
        if (elapsedMs <= 0) return "instant"
        val mbps = bytes * 8.0 / elapsedMs / 1000.0
        return "%.1f Mbit/s".format(mbps)
    }

    /** Exposed for the contract test: the caps this channel writes under are the protocol's. */
    fun capsInUse(): Pair<Int, Int> = Link.MAX_BULK_HEADER_FRAME to Link.MAX_BULK_FRAME
}
