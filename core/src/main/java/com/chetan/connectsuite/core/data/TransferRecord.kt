package com.chetan.connectsuite.core.data

import androidx.room.Dao
import androidx.room.Entity
import androidx.room.Insert
import androidx.room.OnConflictStrategy
import androidx.room.PrimaryKey
import androidx.room.Query
import androidx.room.Transaction
import kotlinx.coroutines.flow.Flow

enum class TransferDirection { INCOMING, OUTGOING }

enum class TransferStatus { PENDING, RUNNING, PAUSED, COMPLETED, FAILED, CANCELLED }

/**
 * One file inside a transfer job. Rows survive process death, which is what makes
 * resume-after-drop possible: [bytesTransferred] is the byte offset to restart from.
 */
@Entity(tableName = "transfers")
data class TransferEntity(
    @PrimaryKey val transferId: String,
    val jobId: String,
    val peerDeviceId: String,
    val direction: TransferDirection,
    val fileName: String,
    val relativePath: String,
    val mimeType: String,
    val totalBytes: Long,
    val bytesTransferred: Long,
    val status: TransferStatus,
    val checksum: String?,
    /** Content URI (outgoing) or absolute path of the partial file (incoming). */
    val localUri: String?,
    val startedAtMillis: Long,
    val updatedAtMillis: Long,
    val errorMessage: String? = null,
)

@Dao
interface TransferDao {

    @Query("SELECT * FROM transfers ORDER BY updatedAtMillis DESC LIMIT 200")
    fun observeRecent(): Flow<List<TransferEntity>>

    @Query("SELECT * FROM transfers WHERE status IN ('RUNNING', 'PENDING', 'PAUSED') ORDER BY startedAtMillis")
    fun observeActive(): Flow<List<TransferEntity>>

    @Query("SELECT * FROM transfers WHERE transferId = :transferId")
    suspend fun find(transferId: String): TransferEntity?

    @Query("SELECT * FROM transfers WHERE peerDeviceId = :peerDeviceId AND status = 'PAUSED'")
    suspend fun resumable(peerDeviceId: String): List<TransferEntity>

    /**
     * The most recent incoming record for one destination, for resuming an `fs.*` push.
     *
     * **Looked up by where the file is going, not by `transferId`**, because a retry after a dropped
     * socket is a *new* transfer with a new id arriving at the same place. Without this the record
     * could never be found again and every interruption would restart from zero — which would look
     * like resume being unimplemented rather than unfindable.
     *
     * This is the row `docs/protocol.md` means by *"anything that decides to append consults the
     * transfer record, not the filename"*. A `.part` with no row here is a stranger's file.
     */
    @Query(
        "SELECT * FROM transfers WHERE relativePath = :relativePath AND fileName = :fileName " +
            "AND direction = 'INCOMING' ORDER BY updatedAtMillis DESC LIMIT 1",
    )
    suspend fun findIncomingAt(relativePath: String, fileName: String): TransferEntity?

    /** Every incoming record for one destination, whatever its status. See [recordIncomingPush]. */
    @Query(
        "SELECT * FROM transfers WHERE relativePath = :relativePath AND fileName = :fileName " +
            "AND direction = 'INCOMING'",
    )
    suspend fun incomingAt(relativePath: String, fileName: String): List<TransferEntity>

    @Query("DELETE FROM transfers WHERE transferId IN (:transferIds)")
    suspend fun deleteByIds(transferIds: List<String>)

    /** Every incoming `PAUSED` record — what the one-time stale-row cleanup examines. */
    @Query("SELECT * FROM transfers WHERE direction = 'INCOMING' AND status = 'PAUSED'")
    suspend fun incomingPaused(): List<TransferEntity>

    /**
     * Deletes these records **only if they are still `PAUSED`** when the delete runs, so a record a
     * push picked up between the cleanup's read and its delete is not removed from under it.
     */
    @Query("DELETE FROM transfers WHERE transferId IN (:transferIds) AND status = 'PAUSED'")
    suspend fun deletePausedByIds(transferIds: List<String>)

    /**
     * The record an `fs.*` push writes when it is agreed, **replacing** the unfinished record it
     * continues (defect 236).
     *
     * A resend is a new transfer with a new id at the same destination, so inserting its row alone
     * left the stopped one beside it, reading *"Paused · resumes when the Mac is back"* under a file
     * that had already arrived, and counted under Received. The new row carries the offset forward,
     * which is all the old one held, so the old one is deleted in the same transaction: there is never
     * a moment with two, or with none.
     *
     * Only [SUPERSEDED_BY_A_NEW_PUSH] statuses are retired. A finished, failed or cancelled record is
     * history about an earlier copy and stays. A record whose transfer is still live in this process
     * ([liveIds]) is never touched, whatever its status says.
     *
     * @return how many records were retired, for the log line
     */
    @Transaction
    suspend fun recordIncomingPush(push: TransferEntity, liveIds: Set<String>): Int {
        val retired = incomingAt(push.relativePath, push.fileName)
            .filter { it.transferId != push.transferId && it.transferId !in liveIds && it.status in SUPERSEDED_BY_A_NEW_PUSH }
            .map { it.transferId }
        if (retired.isNotEmpty()) deleteByIds(retired)
        upsert(push)
        return retired.size
    }

    @Insert(onConflict = OnConflictStrategy.REPLACE)
    suspend fun upsert(transfer: TransferEntity)

    @Query("UPDATE transfers SET bytesTransferred = :bytes, updatedAtMillis = :now WHERE transferId = :transferId")
    suspend fun updateProgress(transferId: String, bytes: Long, now: Long)

    @Query("UPDATE transfers SET status = :status, errorMessage = :error, updatedAtMillis = :now WHERE transferId = :transferId")
    suspend fun updateStatus(transferId: String, status: TransferStatus, error: String?, now: Long)

    @Query("UPDATE transfers SET status = 'PAUSED', updatedAtMillis = :now WHERE status = 'RUNNING'")
    suspend fun pauseAllRunning(now: Long)

    @Query("DELETE FROM transfers WHERE status IN ('COMPLETED', 'CANCELLED') AND updatedAtMillis < :before")
    suspend fun pruneOlderThan(before: Long)

    companion object {
        /** The statuses of a record a new push to the same destination continues or replaces. */
        val SUPERSEDED_BY_A_NEW_PUSH: Set<TransferStatus> =
            setOf(TransferStatus.PAUSED, TransferStatus.PENDING, TransferStatus.RUNNING)
    }
}
