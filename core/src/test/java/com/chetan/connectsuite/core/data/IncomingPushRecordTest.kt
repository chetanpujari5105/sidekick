package com.chetan.connectsuite.core.data

import kotlinx.coroutines.flow.Flow
import kotlinx.coroutines.flow.flowOf
import kotlinx.coroutines.runBlocking
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * Defect 236: a resumed push left its paused record behind.
 *
 * Read on the SM-S938B, 2026-11-12 (UI polish A2): after a Wi-Fi-off stop and a resend that resumed,
 * Transfers showed the finished file **and** a second row reading *"Paused · resumes when the Mac is
 * back"* for the same file, counted under Received too. A resend is a new transfer with a new id
 * ([TransferDao.findIncomingAt] explains why), and `registerFsPush` inserted its row beside the old
 * one; nothing retired the old one.
 *
 * Every case calls [TransferDao.recordIncomingPush], the write `registerFsPush` makes, and its
 * default body is the production code. What this does **not** reach is Room's SQL for
 * [TransferDao.incomingAt] and [TransferDao.deleteByIds]: the fake below answers those two by
 * filtering a list, and the hardware reading is what proves the queries.
 */
class IncomingPushRecordTest {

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
        override suspend fun deleteByIds(transferIds: List<String>) { transferIds.forEach { rows.remove(it) } }
        override suspend fun incomingPaused() = rows.values.filter {
            it.direction == TransferDirection.INCOMING && it.status == TransferStatus.PAUSED
        }
        override suspend fun deletePausedByIds(transferIds: List<String>) {
            transferIds.filter { rows[it]?.status == TransferStatus.PAUSED }.forEach { rows.remove(it) }
        }
        override suspend fun upsert(transfer: TransferEntity) { rows[transfer.transferId] = transfer }
        override suspend fun updateProgress(transferId: String, bytes: Long, now: Long) {}
        override suspend fun updateStatus(transferId: String, status: TransferStatus, error: String?, now: Long) {
            rows[transferId]?.let { rows[transferId] = it.copy(status = status, errorMessage = error, updatedAtMillis = now) }
        }
        override suspend fun pauseAllRunning(now: Long) {}
        override suspend fun pruneOlderThan(before: Long) {}
    }

    private val path = "downloads:connectsuite/"
    private fun row(
        id: String,
        status: TransferStatus,
        bytes: Long,
        name: String = "big.bin",
        at: Long = 1_000,
        relativePath: String = path,
    ) = TransferEntity(
        transferId = id, jobId = "s", peerDeviceId = "s", direction = TransferDirection.INCOMING,
        fileName = name, relativePath = relativePath, mimeType = "application/octet-stream",
        totalBytes = 419_430_400, bytesTransferred = bytes, status = status, checksum = null,
        localUri = null, startedAtMillis = at, updatedAtMillis = at,
    )

    @Test
    fun `a paused record and a resumed push leave one row, the new one`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-old", TransferStatus.PAUSED, bytes = 67_371_008))
        val superseded = dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 67_371_008, at = 2_000), liveIds = emptySet())
        assertEquals(listOf("tf-new"), dao.rows.keys.toList())
        assertEquals(1, superseded)
        assertEquals("the resume offset survives in the new row", 67_371_008L, dao.rows.getValue("tf-new").bytesTransferred)
    }

    @Test
    fun `a restart from zero over a paused record also leaves one row`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-old", TransferStatus.PAUSED, bytes = 68_157_440))
        dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 0, at = 2_000), liveIds = emptySet())
        assertEquals(listOf("tf-new"), dao.rows.keys.toList())
    }

    @Test
    fun `a finished earlier copy of the same name stays in the history`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-done", TransferStatus.COMPLETED, bytes = 419_430_400))
        dao.upsert(row("tf-failed", TransferStatus.FAILED, bytes = 10))
        dao.upsert(row("tf-cancelled", TransferStatus.CANCELLED, bytes = 10))
        val superseded = dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 0, at = 2_000), liveIds = emptySet())
        assertEquals(0, superseded)
        assertEquals(setOf("tf-done", "tf-failed", "tf-cancelled", "tf-new"), dao.rows.keys)
    }

    @Test
    fun `a live push's row is never retired, whatever its status`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-live", TransferStatus.PENDING, bytes = 0))
        dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 0, at = 2_000), liveIds = setOf("tf-live"))
        assertEquals(setOf("tf-live", "tf-new"), dao.rows.keys)
    }

    @Test
    fun `only this destination's records are retired`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-other-name", TransferStatus.PAUSED, bytes = 5, name = "other.bin"))
        dao.upsert(row("tf-other-root", TransferStatus.PAUSED, bytes = 5, relativePath = "saf:primary%3ADCIM/"))
        dao.upsert(row("tf-old", TransferStatus.PAUSED, bytes = 5))
        dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 5, at = 2_000), liveIds = emptySet())
        assertEquals(setOf("tf-other-name", "tf-other-root", "tf-new"), dao.rows.keys)
    }

    @Test
    fun `an outgoing record at the same name is not an incoming one`() = runBlocking {
        val dao = FakeDao()
        dao.upsert(row("tf-out", TransferStatus.PAUSED, bytes = 5).copy(direction = TransferDirection.OUTGOING))
        dao.recordIncomingPush(row("tf-new", TransferStatus.PENDING, bytes = 0, at = 2_000), liveIds = emptySet())
        assertEquals(setOf("tf-out", "tf-new"), dao.rows.keys)
    }

    @Test
    fun `which statuses are superseded is one rule`() {
        assertEquals(setOf(TransferStatus.PAUSED, TransferStatus.PENDING, TransferStatus.RUNNING), TransferDao.SUPERSEDED_BY_A_NEW_PUSH)
    }
}
