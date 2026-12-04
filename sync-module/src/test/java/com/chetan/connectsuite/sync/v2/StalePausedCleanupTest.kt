package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.core.data.TransferDao
import com.chetan.connectsuite.core.data.TransferDirection
import com.chetan.connectsuite.core.data.TransferEntity
import com.chetan.connectsuite.core.data.TransferStatus
import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The one-time cleanup of stale incoming `PAUSED` records (owner-approved 2026-11-12, after defect 236).
 *
 * Defect 236's fix stops new stale rows; rows written before it stay until a file of the same name is
 * pushed to the same folder again. Three were on the SM-S938B. The owner's rules, each a test here:
 * database rows only, never files; `PAUSED` only; "no resumable partial" decided through the app's own
 * storage; once per install, guarded.
 *
 * Every case runs the production [StalePausedCleanup.runOnce] / [StalePausedCleanup.run]. The fake DAO
 * answers [TransferDao.incomingPaused] and [TransferDao.deletePausedByIds] by filtering a list, so
 * Room's SQL is **not** reached, and neither are the three stores' `probePartial` implementations
 * (they need a `ContentResolver` or the app's files dir); the probe here is a stand-in that records
 * what it was asked.
 */
class StalePausedCleanupTest {

    private class FakeDao : TransferDao {
        val rows = linkedMapOf<String, TransferEntity>()
        override fun observeRecent(): Flow<List<TransferEntity>> = flowOf(rows.values.toList())
        override fun observeActive(): Flow<List<TransferEntity>> = flowOf(rows.values.toList())
        override suspend fun find(transferId: String) = rows[transferId]
        override suspend fun resumable(peerDeviceId: String) = rows.values.filter { it.status == TransferStatus.PAUSED }
        override suspend fun findIncomingAt(relativePath: String, fileName: String) =
            incomingAt(relativePath, fileName).maxByOrNull { it.updatedAtMillis }
        override suspend fun incomingAt(relativePath: String, fileName: String) = rows.values.filter {
            it.direction == TransferDirection.INCOMING && it.relativePath == relativePath && it.fileName == fileName
        }
        override suspend fun incomingPaused() = rows.values.filter {
            it.direction == TransferDirection.INCOMING && it.status == TransferStatus.PAUSED
        }
        override suspend fun deleteByIds(transferIds: List<String>) { transferIds.forEach { rows.remove(it) } }
        override suspend fun deletePausedByIds(transferIds: List<String>) {
            transferIds.filter { rows[it]?.status == TransferStatus.PAUSED }.forEach { rows.remove(it) }
        }
        override suspend fun upsert(transfer: TransferEntity) { rows[transfer.transferId] = transfer }
        override suspend fun updateProgress(transferId: String, bytes: Long, now: Long) {}
        override suspend fun updateStatus(transferId: String, status: TransferStatus, error: String?, now: Long) {}
        override suspend fun pauseAllRunning(now: Long) {}
        override suspend fun pruneOlderThan(before: Long) {}
    }

    private class Flag : StalePausedCleanup.OnceFlag {
        var done = false
        override fun isDone() = done
        override fun markDone() { done = true }
    }

    /** What the cleanup asked the stores, and the answers it was given. */
    private class Probe(private val answers: Map<String, FsStore.PartialProbe?>) {
        val asked = mutableListOf<Triple<String, List<String>, String>>()
        fun invoke(rootId: String, segments: List<String>, name: String): FsStore.PartialProbe? {
            asked += Triple(rootId, segments, name)
            return answers.getOrDefault(name, FsStore.PartialProbe.None)
        }
    }

    private fun row(
        id: String,
        name: String,
        status: TransferStatus = TransferStatus.PAUSED,
        relativePath: String = "downloads:connectsuite/",
        direction: TransferDirection = TransferDirection.INCOMING,
    ) = TransferEntity(
        transferId = id, jobId = "s", peerDeviceId = "s", direction = direction, fileName = name,
        relativePath = relativePath, mimeType = "application/octet-stream", totalBytes = 419_430_400,
        bytesTransferred = 67_371_008, status = status, checksum = null, localUri = null,
        startedAtMillis = 1, updatedAtMillis = 1,
    )

    private fun dao(vararg rows: TransferEntity) = FakeDao().apply { rows.forEach { this.rows[it.transferId] = it } }

    @Test
    fun `a paused record with no partial left is deleted`() = runBlocking {
        val dao = dao(row("tf-a", "rt-plain2.bin"), row("tf-b", "rt-r230.bin"), row("tf-c", "rt-r229b.bin"))
        val out = StalePausedCleanup.run(dao, liveIds = emptySet(), probe = Probe(emptyMap())::invoke)
        assertEquals(emptySet<String>(), dao.rows.keys)
        assertEquals(3, out.examined)
        assertEquals(3, out.deleted.size)
    }

    @Test
    fun `a resumable partial survives the cleanup, and so does its record`() = runBlocking {
        val dao = dao(row("tf-keep", "half.bin"), row("tf-gone", "done.bin"))
        val probe = Probe(mapOf("half.bin" to FsStore.PartialProbe.Present(67_371_008)))
        val out = StalePausedCleanup.run(dao, liveIds = emptySet(), probe = probe::invoke)
        assertEquals(setOf("tf-keep"), dao.rows.keys)
        assertEquals(1, out.keptResumable)
        assertEquals("control: the other row was deleted in the same run", listOf("tf-gone"), out.deleted)
    }

    @Test
    fun `an empty partial is not a resumable one`() = runBlocking {
        val dao = dao(row("tf-empty", "empty.bin"))
        StalePausedCleanup.run(dao, emptySet(), Probe(mapOf("empty.bin" to FsStore.PartialProbe.Present(0)))::invoke)
        assertEquals(emptySet<String>(), dao.rows.keys)
    }

    @Test
    fun `a store that cannot tell, or no store at all, keeps the record`() = runBlocking {
        val dao = dao(row("tf-unknown", "u.bin"), row("tf-nostore", "n.bin", relativePath = "saf:primary%3ADCIM/Camera"))
        val probe = Probe(mapOf("u.bin" to FsStore.PartialProbe.Unknown("the provider refused"), "n.bin" to null))
        val out = StalePausedCleanup.run(dao, emptySet(), probe::invoke)
        assertEquals(setOf("tf-unknown", "tf-nostore"), dao.rows.keys)
        assertEquals(2, out.keptUnknown)
    }

    @Test
    fun `only PAUSED incoming records are examined - never RUNNING, PENDING, finished or outgoing`() = runBlocking {
        val dao = dao(
            row("tf-run", "a.bin", TransferStatus.RUNNING),
            row("tf-pend", "b.bin", TransferStatus.PENDING),
            row("tf-done", "c.bin", TransferStatus.COMPLETED),
            row("tf-out", "d.bin", direction = TransferDirection.OUTGOING),
            row("tf-paused", "e.bin"),
        )
        val probe = Probe(emptyMap())
        StalePausedCleanup.run(dao, emptySet(), probe::invoke)
        assertEquals(setOf("tf-run", "tf-pend", "tf-done", "tf-out"), dao.rows.keys)
        assertEquals("only the PAUSED incoming row was looked up", listOf("e.bin"), probe.asked.map { it.third })
    }

    @Test
    fun `a record whose transfer is live is never deleted`() = runBlocking {
        val dao = dao(row("tf-live", "live.bin"))
        StalePausedCleanup.run(dao, liveIds = setOf("tf-live"), probe = Probe(emptyMap())::invoke)
        assertEquals(setOf("tf-live"), dao.rows.keys)
    }

    @Test
    fun `the probe is asked about the record's own root, folder and name`() = runBlocking {
        val dao = dao(row("tf-saf", "clip.mp4", relativePath = "saf:primary%3ADCIM/Camera/2026"), row("tf-dl", "x.bin"))
        val probe = Probe(emptyMap())
        StalePausedCleanup.run(dao, emptySet(), probe::invoke)
        assertEquals(
            setOf(
                Triple("saf:primary%3ADCIM", listOf("Camera", "2026"), "clip.mp4"),
                Triple("downloads:connectsuite", emptyList<String>(), "x.bin"),
            ),
            probe.asked.toSet(),
        )
    }

    @Test
    fun `it runs once per install - the second start examines nothing`() = runBlocking {
        val flag = Flag()
        val dao = dao(row("tf-a", "a.bin"))
        val first = StalePausedCleanup.runOnce(flag, dao, emptySet(), Probe(emptyMap())::invoke)
        assertTrue(flag.done)
        assertEquals(1, first?.deleted?.size)
        dao.rows["tf-b"] = row("tf-b", "b.bin")
        val probe = Probe(emptyMap())
        val second = StalePausedCleanup.runOnce(flag, dao, emptySet(), probe::invoke)
        assertEquals(null, second)
        assertTrue("a row stopped after the cleanup ran is left alone", "tf-b" in dao.rows)
        assertTrue(probe.asked.isEmpty())
    }

    @Test
    fun `a run that fails is not marked done, so the next start tries again`() = runBlocking {
        val flag = Flag()
        val dao = dao(row("tf-a", "a.bin"))
        val failing: (String, List<String>, String) -> FsStore.PartialProbe? = { _, _, _ -> error("storage unavailable") }
        val out = runCatching { StalePausedCleanup.runOnce(flag, dao, emptySet(), failing) }
        assertTrue(out.isFailure)
        assertFalse(flag.done)
        assertEquals(setOf("tf-a"), dao.rows.keys)
    }
}
