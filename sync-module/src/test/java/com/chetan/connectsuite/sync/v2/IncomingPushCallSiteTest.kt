package com.chetan.connectsuite.sync.v2

import org.junit.Assert.assertEquals
import org.junit.Test
import java.io.File

/**
 * Defect 236's call site. `IncomingPushRecordTest` (core) proves [com.chetan.connectsuite.core.data.TransferDao.recordIncomingPush]
 * retires the stopped record. It cannot reach `registerFsPush`, which needs a `Context` and a
 * database, so an edit back to a plain `upsert` there would leave that test green over the defect.
 * This scan is what sees that edit: the v2 push path writes its record through the replacing write,
 * once, and through no bare insert.
 *
 * Comments are stripped before counting, as in [FsDeleteGuardTest], so the KDoc explaining the rule
 * does not count as a use of it.
 */
class IncomingPushCallSiteTest {

    private fun v2Sources(): List<File> {
        var dir = File(System.getProperty("user.dir")!!).absoluteFile
        while (!File(dir, "src/main/java/com/chetan/connectsuite/sync/v2").isDirectory) {
            val candidate = File(dir, "sync-module")
            if (File(candidate, "src/main/java/com/chetan/connectsuite/sync/v2").isDirectory) { dir = candidate; break }
            dir = dir.parentFile ?: error("could not find sync-module from ${System.getProperty("user.dir")}")
        }
        return File(dir, "src/main/java/com/chetan/connectsuite/sync/v2")
            .listFiles { f -> f.name.endsWith(".kt") }!!
            .sortedBy { it.name }
    }

    private fun callSites(source: String, needle: String): Int =
        source.lineSequence()
            .map { it.substringBefore("//") }
            .filterNot { it.trimStart().startsWith("*") }
            .count { it.contains(needle) }

    private fun total(needle: String): Int = v2Sources().sumOf { callSites(it.readText(), needle) }

    @Test
    fun `the push path records through the replacing write, exactly once`() {
        assertEquals(1, total(".recordIncomingPush("))
    }

    @Test
    fun `no v2 code inserts a transfer record without retiring the one it continues`() {
        assertEquals(0, total("transferDao().upsert("))
    }

    @Test
    fun `control - the scan sees a call and ignores a comment`() {
        assertEquals(1, callSites("    dao.transferDao().upsert(x)\n", "transferDao().upsert("))
        assertEquals(0, callSites("    // transferDao().upsert(x)\n     * transferDao().upsert(x)\n", "transferDao().upsert("))
        assertEquals("control: the source set is not empty", true, v2Sources().any { it.name == "BulkTransfers.kt" })
    }
}
