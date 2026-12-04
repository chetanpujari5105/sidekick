package com.chetan.connectsuite.mirror.v2

/**
 * Whether a `MediaProjection.Callback.onStop` is Android taking the capture away, or the echo of our
 * own [MirrorEngine.stop] (defect 248).
 *
 * `MirrorEngine.stop` clears its projection reference **before** calling `MediaProjection.stop()`, and
 * that call fires `onStop` too — on the callback's own looper, concurrently with the stop that caused
 * it. Treated as a revoke, the echo ran a second `stop()` that set `owner = null` while the first was
 * about to send `mirror.state stopped`, so the Mac lost the message on 3 of 6 menu-bar stops
 * (2026-11-14, `NOT sent: no session to send it on`).
 *
 * So the rule is identity: the projection that stopped is still the current one only when nothing in
 * this app stopped it. Not a null check — a new session's projection being current is not a revoke of
 * the old one either.
 */
internal object ProjectionStop {
    fun isRevoke(current: Any?, stopped: Any): Boolean = current === stopped
}
