package com.chetan.connectsuite.sync.v2

import android.content.Context
import com.chetan.connectsuite.core.data.ConnectSuiteDatabase
import com.chetan.connectsuite.core.data.TransferDao
import com.chetan.connectsuite.core.link.LinkLog
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch

/**
 * The one-time cleanup of stale incoming `PAUSED` transfer records (owner-approved 2026-11-12).
 *
 * Defect 236's fix makes a resumed push replace the record it continues, so no new stale rows are
 * written. Rows written **before** that build stay, reading *"Paused · resumes when the Mac is back"*
 * for files that arrived or were deleted long ago, until a file of the same name is pushed to the
 * same folder. This removes them, once, under the owner's rules:
 *
 * - **Database rows only, never files.** [run] is handed a read-only probe and a DAO; it has no
 *   way to reach a file.
 * - **`PAUSED` only.** [TransferDao.incomingPaused] reads nothing else, and
 *   [TransferDao.deletePausedByIds] deletes nothing that stopped being `PAUSED` in between.
 * - **Only where there is no resumable partial**, asked of the app's own store for the record's
 *   root through [FsStore.probePartial]: deleted on `None` or an empty partial, kept on a partial
 *   holding bytes, on `Unknown`, and when no store serves that root any more.
 * - **Once per install**, through [OnceFlag]. A run that throws is not marked done.
 */
object StalePausedCleanup {

    /** Whether this install has run the cleanup. Cleared by an uninstall, kept by an update. */
    interface OnceFlag {
        fun isDone(): Boolean
        fun markDone()
    }

    data class Outcome(
        val examined: Int,
        val deleted: List<String>,
        val keptResumable: Int,
        val keptLive: Int,
        /** One line per record kept because nothing could be established about it, with the reason. */
        val keptUnknownWhy: List<String>,
    ) {
        val keptUnknown: Int get() = keptUnknownWhy.size
    }

    /** `<rootId>/<segments…>`, as `registerFsPush` writes `relativePath`. Null when it has no root. */
    fun destinationOf(relativePath: String): Pair<String, List<String>>? {
        val slash = relativePath.indexOf('/')
        if (slash <= 0) return null
        return relativePath.substring(0, slash) to relativePath.substring(slash + 1).split('/').filter { it.isNotEmpty() }
    }

    /**
     * Runs the cleanup unless [flag] says it has run. Returns null when it did not run.
     *
     * @param probe asks the store serving `rootId` about a partial; null when no store serves it
     */
    suspend fun runOnce(
        flag: OnceFlag,
        dao: TransferDao,
        liveIds: Set<String>,
        probe: (rootId: String, segments: List<String>, name: String) -> FsStore.PartialProbe?,
    ): Outcome? {
        if (flag.isDone()) return null
        val outcome = run(dao, liveIds, probe)
        flag.markDone()
        return outcome
    }

    suspend fun run(
        dao: TransferDao,
        liveIds: Set<String>,
        probe: (rootId: String, segments: List<String>, name: String) -> FsStore.PartialProbe?,
    ): Outcome {
        val paused = dao.incomingPaused()
        val delete = mutableListOf<String>()
        var resumable = 0
        val unknown = mutableListOf<String>()
        var live = 0
        for (record in paused) {
            if (record.transferId in liveIds) {
                live++
                continue
            }
            val destination = destinationOf(record.relativePath)
            val answer = destination?.let { (rootId, segments) -> probe(rootId, segments, record.fileName) }
            when {
                answer == FsStore.PartialProbe.None -> delete += record.transferId
                answer is FsStore.PartialProbe.Present && answer.bytes == 0L -> delete += record.transferId
                answer is FsStore.PartialProbe.Present -> resumable++
                else -> {
                    val why = when (answer) {
                        is FsStore.PartialProbe.Unknown -> answer.why
                        null -> if (destination == null) "no root in '${record.relativePath}'" else "no store serves ${destination.first}"
                        else -> "unreachable"
                    }
                    unknown += "${record.transferId} (${record.fileName}): $why"
                }
            }
        }
        if (delete.isNotEmpty()) dao.deletePausedByIds(delete)
        return Outcome(paused.size, delete, resumable, live, unknown)
    }

    /** Starts the cleanup off the main thread, once per install. Called from [FsFeature.install]. */
    fun startOnce(context: Context) {
        val app = context.applicationContext
        val prefs = app.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
        val flag = object : OnceFlag {
            override fun isDone() = prefs.getBoolean(KEY_DONE, false)
            override fun markDone() { prefs.edit().putBoolean(KEY_DONE, true).apply() }
        }
        if (flag.isDone()) return
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            runCatching {
                val stores = FsRoots.all(app).associateBy { it.rootId }
                runOnce(flag, ConnectSuiteDatabase.get(app).transferDao(), BulkTransfers.liveIncomingIds()) { rootId, segments, name ->
                    stores[rootId]?.probePartial(segments, name)
                }
            }.onSuccess { outcome ->
                outcome?.keptUnknownWhy?.forEach { LinkLog.w("bulk", "stale-record cleanup keeps $it") }
                if (outcome != null) {
                    LinkLog.i(
                        "bulk",
                        "stale-record cleanup (once per install): ${outcome.examined} PAUSED incoming record(s) examined — " +
                            "${outcome.deleted.size} deleted, ${outcome.keptResumable} kept with a resumable partial, " +
                            "${outcome.keptUnknown} kept unknown, ${outcome.keptLive} kept live. Rows only; no file touched",
                    )
                }
            }.onFailure {
                LinkLog.w("bulk", "stale-record cleanup failed and is not marked done; it runs again next start", it)
            }
        }
    }

    private const val PREFS = "connectsuite_maintenance"
    private const val KEY_DONE = "stale_paused_cleanup_v1_done"
}
