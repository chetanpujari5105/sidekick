package com.chetan.connectsuite.onboarding

import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.tween
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.ui.unit.IntOffset
import com.chetan.connectsuite.core.ui.Motion

/**
 * Onboarding's page change (UI polish A1). A page change is a route change: `--dur-route` with
 * `--ease`, and the pages slide the way the person is going. It replaces Compose's default
 * `AnimatedContent` fade-and-scale, which no token describes. Android's animator scale applies, so
 * *Remove animations* removes it.
 */
internal object OnboardingMotion {
    const val DURATION_MS = Motion.ROUTE_MS
    val easing = Motion.ease

    /** Which side the next page enters from: +1 the right (forward), -1 the left (back). */
    fun enterSign(from: Int, to: Int): Int = if (to >= from) 1 else -1

    fun transition(from: Int, to: Int): ContentTransform {
        val sign = enterSign(from, to)
        val spec = tween<IntOffset>(DURATION_MS, easing = easing)
        return slideInHorizontally(spec) { width -> sign * width } togetherWith
            slideOutHorizontally(spec) { width -> -sign * width }
    }
}
