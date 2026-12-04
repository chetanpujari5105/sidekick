package com.chetan.connectsuite.sync.ui.devices

/** Copy on the Devices home screen that depends on state. Pure, so a JVM test reaches the rule. */
object DevicesCopy {

    /**
     * The hero's line under the phone's name, or nothing. While the link is up it says nothing: the
     * header pill is the one live status and the Your Mac card names the Mac (UI polish A4 — the
     * screen read "Connected" three times). When it is not up, the line says what is missing.
     */
    fun heroLinkLine(connected: Boolean, macName: String?): String? = when {
        connected -> null
        macName != null -> "Paired with $macName · waiting for it to connect"
        else -> "No Mac paired yet"
    }
}
