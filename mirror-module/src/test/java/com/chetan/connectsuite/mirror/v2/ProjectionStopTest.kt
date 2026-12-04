package com.chetan.connectsuite.mirror.v2

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Defect 248. Reaches the rule; not reached: `MirrorEngine`'s callback calling it, which needs a
 * MediaProjection and is read on hardware (no `Projection stopped by Android` on a Mac stop).
 */
class ProjectionStopTest {
    private val stopped = Any()

    @Test
    fun `our own stop cleared the reference first, so its onStop is not a revoke`() {
        assertFalse(ProjectionStop.isRevoke(current = null, stopped = stopped))
    }

    @Test
    fun `a newer session's projection being current is not a revoke of the old one`() {
        assertFalse(ProjectionStop.isRevoke(current = Any(), stopped = stopped))
    }

    @Test
    fun `the current projection stopping is Android taking it away`() {
        assertTrue(ProjectionStop.isRevoke(current = stopped, stopped = stopped))
    }
}
