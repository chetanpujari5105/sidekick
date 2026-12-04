package com.chetan.connectsuite.onboarding

import com.chetan.connectsuite.core.ui.Motion
import java.io.File
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertSame
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * UI polish A1: onboarding's page change comes from the app's motion tokens.
 *
 * It used Compose's default `AnimatedContent` transition — a fade with a scale-in — which none of
 * the tokens describe. A page change is a route change, so it takes `--dur-route` and `--ease`, and
 * slides the way the person is going. Onboarding has only Next today; the direction comes from the
 * two page indices, so a Back would slide the other way without another edit. The drawn frames are
 * not reachable here; this holds the rule and the wiring.
 */
class OnboardingMotionTest {

    private val screen = File("src/main/java/com/chetan/connectsuite/onboarding/OnboardingScreen.kt").readText()
    private val change = screen.substringAfter("AnimatedContent(").substringBefore(") { current ->")

    @Test
    fun `a page change is a route change - the route duration and the arrival curve`() {
        assertEquals(Motion.ROUTE_MS, OnboardingMotion.DURATION_MS)
        assertSame(Motion.ease, OnboardingMotion.easing)
    }

    @Test
    fun `forward enters from the right, back from the left`() {
        assertEquals(1, OnboardingMotion.enterSign(from = 0, to = 1))
        assertEquals(-1, OnboardingMotion.enterSign(from = 3, to = 2))
    }

    @Test
    fun `control - the page change was found`() {
        assertTrue(change, change.contains("targetState = page"))
    }

    @Test
    fun `the page change names its transition, from the tokens, and slides`() {
        assertTrue(change, change.contains("transitionSpec = { OnboardingMotion.transition(initialState, targetState) }"))
        val rule = File("src/main/java/com/chetan/connectsuite/onboarding/OnboardingMotion.kt").readText()
        assertTrue(rule.contains("slideInHorizontally("))
        assertTrue(rule.contains("slideOutHorizontally("))
        assertTrue(Regex("""tween(<IntOffset>)?\(DURATION_MS, easing = easing\)""").containsMatchIn(rule))
        for (default in listOf("scaleIn", "scaleOut", "spring(")) assertFalse(default, rule.contains(default))
    }
}
