package com.chetan.connectsuite.sync.v2

import java.io.File

/**
 * The one file this namespace writes to disk (Phase D, D7): `cacheDir/clip/current.png` or `.jpg`.
 *
 * `docs/protocol.md` → *The first file written to disk by this namespace, stated as one*. A pasted
 * `content://` URI has to point at a file, so the image the phone's clipboard holds is the single
 * exception to "memory only". It is:
 *
 * - **overwritten** by the next image applied, and a `.jpg` removes a `.png` and the other way round, so
 *   there is never more than one;
 * - **deleted** by [clear], and at the next start by [deleteAtStart];
 * - **left alone** by a disconnect, because a paste after a Wi-Fi drop must still work;
 * - never shared beyond the `FileProvider` grant, never listed in Files, and never logged.
 *
 * Plain `java.io.File`, so a JVM test reaches it on a real directory.
 */
class ClipImageStore(private val dir: File) {

    /** Writes [data] as the current image, replacing whatever was there. Returns the file the clipboard should point at. */
    fun write(mime: String, data: ByteArray): File {
        dir.mkdirs()
        val name = nameFor(mime)
        val target = File(dir, name)
        val partial = File(dir, "$name.partial")
        partial.writeBytes(data)
        if (!partial.renameTo(target)) {
            target.delete()
            check(partial.renameTo(target)) { "could not put the clipboard image in place" }
        }
        NAMES.filter { it != name }.forEach { File(dir, it).delete() }
        return target
    }

    /** The current image file, if one is held. */
    fun current(): File? = NAMES.map { File(dir, it) }.firstOrNull { it.isFile }

    /** Deletes the current image (Clear). Returns whether there was one. */
    fun clear(): Boolean {
        var had = false
        (NAMES + NAMES.map { "$it.partial" }).forEach { if (File(dir, it).delete()) had = true }
        return had
    }

    /** The start-up rule: whatever a previous process left is deleted. Returns whether anything was. */
    fun deleteAtStart(): Boolean = clear()

    companion object {
        private val NAMES = listOf("current.png", "current.jpg")

        fun nameFor(mime: String): String = if (mime == ClipImagePayloads.MIME_JPEG) "current.jpg" else "current.png"
    }
}
