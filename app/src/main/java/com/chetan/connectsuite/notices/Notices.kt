package com.chetan.connectsuite.notices

/**
 * One library in the release build and its licences, as `scripts/android-licences.mjs build` wrote them from the
 * library's POM (PKT-013, DEC-06). Nothing here is typed by hand: the list comes from `assets/licences/notices.tsv`
 * and each licence's text from `assets/licences/<id>.txt`.
 */
data class Notice(
    val group: String,
    val artifact: String,
    val version: String,
    /** Every licence the POM lists; all of them apply. */
    val licenceIds: List<String>,
    /** The licence names exactly as the POM gives them, or why they could not be read. */
    val licenceNames: String,
) {
    val readable: Boolean get() = licenceIds != listOf(UNREADABLE)

    companion object {
        /** A library whose licence could not be read from its POM; shown as such, never hidden. */
        const val UNREADABLE = "UNREADABLE"
        const val LIST_ASSET = "licences/notices.tsv"
        fun textAsset(licenceId: String) = "licences/$licenceId.txt"

        /**
         * Where a text did not come from the library itself. These two BSD texts are not inside their artifacts;
         * they are the upstream projects' own, taken from Chromium's licence file (owner, 2026-11-26).
         */
        val SOURCE_NOTES = mapOf(
            "BSD-3-Clause-libyuv" to "The libyuv project's licence, as reproduced in Chromium's licence file.",
            "BSD-3-Clause-protobuf" to "The Protocol Buffers project's licence, as reproduced in Chromium's licence file.",
        )
    }
}

/** Parses `notices.tsv`. A malformed row or a blank field throws: a notice must never be drawn blank. */
fun parseNotices(tsv: String): List<Notice> = tsv.lineSequence()
    .filter { it.isNotBlank() && !it.startsWith("#") }
    .map { line ->
        val f = line.split('\t')
        require(f.size == 5 && f.all { it.isNotBlank() }) { "notices.tsv: malformed row: $line" }
        val ids = f[3].split('+')
        require(ids.all { it.isNotBlank() }) { "notices.tsv: blank licence id: $line" }
        Notice(f[0], f[1], f[2], ids, f[4])
    }
    .toList()
