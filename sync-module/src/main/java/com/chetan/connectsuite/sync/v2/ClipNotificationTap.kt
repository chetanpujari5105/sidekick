package com.chetan.connectsuite.sync.v2

/**
 * What a tap on the body of a clipboard notification does (defect 239). Pure, so a JVM test can hold it.
 *
 * The body opens Sidekick at Clip. It dismisses a **report** — *on your clipboard* has nothing left to do —
 * and leaves an **offer** in place: an offered image over 1 MiB keeps only its thumbnail in the history, so the
 * notification's *Copy to this phone* is the only one there is, and a body tap must not take it away (the
 * shape of defect 237).
 */
object ClipNotificationTap {
    /** The tab a body tap asks `MainActivity` for; routed to the Clip section of the Sync host. */
    const val TAB_CLIP = "clip"

    fun dismissesOnOpen(applied: Boolean): Boolean = applied
}
