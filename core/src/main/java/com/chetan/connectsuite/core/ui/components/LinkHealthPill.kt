package com.chetan.connectsuite.core.ui.components

import androidx.compose.runtime.Composable
import androidx.compose.ui.Modifier
import com.chetan.connectsuite.core.link.LinkQuality
import com.chetan.connectsuite.core.link.MacLinkHealth

/**
 * The words and colour of the Mac link's status pill — one rule for every screen that draws it.
 *
 * Connected with no health to draw is the pill it always was. Green keeps the word *Connected* and
 * gains the latency; amber and red say what is wrong in its place. A missed heartbeat is named
 * without the latency, which is a figure from before the silence.
 */
object LinkHealthPillModel {
    data class Pill(val text: String, val kind: StatusKind)

    fun of(connected: Boolean, health: MacLinkHealth, offlineText: String): Pill {
        if (!connected) return Pill(offlineText, StatusKind.Neutral)
        val latency = health.rttMs?.let { " · $it ms" }.orEmpty()
        return when (health.quality) {
            null -> Pill("Connected", StatusKind.Connected)
            LinkQuality.OPTIMAL, LinkQuality.GOOD -> Pill("Connected$latency", StatusKind.Connected)
            // HIGH from the latency carries it; HIGH from a missed heartbeat does not.
            LinkQuality.HIGH -> Pill(
                LinkQuality.HIGH.label + if (health.missed == 0) latency else "",
                StatusKind.Warning,
            )
            LinkQuality.UNSTABLE -> Pill(LinkQuality.UNSTABLE.label, StatusKind.Error)
        }
    }
}

@Composable
fun LinkHealthPill(
    connected: Boolean,
    health: MacLinkHealth,
    offlineText: String,
    modifier: Modifier = Modifier,
    showBackground: Boolean = true,
) {
    val pill = LinkHealthPillModel.of(connected, health, offlineText)
    StatusPill(text = pill.text, kind = pill.kind, modifier = modifier, showBackground = showBackground)
}
