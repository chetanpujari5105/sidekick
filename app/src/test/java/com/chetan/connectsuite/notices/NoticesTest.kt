package com.chetan.connectsuite.notices

import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * PKT-013: the notices screen's data, read from the **real** checked-in assets rather than a fixture copy.
 *
 * 151 is the number of code coordinates in `releaseRuntimeClasspath`, read offline on 2026-11-26 (154 less three
 * BOMs). When dependencies change, `node scripts/android-licences.mjs check` names the drift; this count is the
 * second place that notices it.
 */
class NoticesTest {
    private val assets = File("src/main/assets")
    private fun notices(): List<Notice> {
        val list = File(assets, Notice.LIST_ASSET)
        assertTrue("missing ${list.path}: run scripts/android-licences.mjs build", list.isFile)
        return parseNotices(list.readText())
    }

    @Test
    fun `the checked-in list has one row per code coordinate of the release classpath`() {
        assertEquals(151, notices().size)
    }

    @Test
    fun `known positive - ZXing core is Apache-2,0, as read from its POM`() {
        val zxing = notices().single { it.group == "com.google.zxing" && it.artifact == "core" }
        assertEquals("3.5.3", zxing.version)
        assertEquals(listOf("Apache-2.0"), zxing.licenceIds)
    }

    @Test
    fun `every readable licence has a non-empty text file`() {
        val ids = notices().filter { it.readable }.flatMap { it.licenceIds }.toSet()
        assertTrue("no readable licence at all", ids.isNotEmpty())
        for (id in ids) {
            val text = File(assets, Notice.textAsset(id))
            assertTrue("no text for $id at ${text.path}", text.isFile && text.length() > 0)
        }
    }

    @Test
    fun `camera-core carries both its licences, and each Chromium-sourced text says so`() {
        val camera = notices().single { it.group == "androidx.camera" && it.artifact == "camera-core" }
        assertEquals(listOf("Apache-2.0", "BSD-3-Clause-libyuv"), camera.licenceIds)
        val bsd = notices().flatMap { it.licenceIds }.filter { it.startsWith("BSD") }.toSet()
        assertEquals(setOf("BSD-3-Clause-libyuv", "BSD-3-Clause-protobuf"), bsd)
        for (id in bsd) assertTrue("no source note for $id", Notice.SOURCE_NOTES[id]?.contains("Chromium") == true)
    }

    @Test
    fun `a row with an empty licence field is refused, and a full row is accepted`() {
        assertThrows(IllegalArgumentException::class.java) {
            parseNotices("com.example\tlib\t1.0.0\t\tThe Apache Software License, Version 2.0\n")
        }
        assertEquals(1, parseNotices("# header\ncom.example\tlib\t1.0.0\tApache-2.0\tApache 2.0\n").size)
    }
}
