package com.chetan.connectsuite.core.link

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

/**
 * Phase D, D3 on the phone — `docs/phase-d-clip-image-test-plan.md` §2.3. These call
 * [Extensions.handshake], the function `ControlSession.completeHandshake` calls, so what is advertised
 * and negotiated here is what goes on the wire, not a copy of the rule.
 *
 * **What this cannot reach:** `completeHandshake` itself (it needs a socket and `LinkLog`). That it logs
 * [Extensions.Handshake.clipImageLine] is read from its source below, which proves the line is there and
 * nothing more. And the phone sends no image yet, so [Extensions.clipImageNegotiated] has no caller until
 * D8's sender; it is proven here as a rule.
 */
class ClipImageExtTest {

    /** What the Mac advertises from D3 (`macAdvertisement` in `desktop/src/shared/extensions.ts`). */
    private val macFromD3 = mapOf("share.file" to 1, Extensions.CLIP_IMAGE to 1)

    @Test fun `D7 - this build has the receiver and advertises it by default`() {
        assertTrue("D7 built the receiver; this build must say so", Extensions.CLIP_IMAGE_RECEIVE_READY)
        val h = Extensions.handshake(debuggable = false, devV2Armed = false, macExt = macFromD3)
        assertEquals(1, h.advertised[Extensions.CLIP_IMAGE])
        assertEquals(1, h.negotiated[Extensions.CLIP_IMAGE])
    }

    @Test fun `a build without the receiver promises nothing - clip image is not advertised and not negotiated`() {
        val h = Extensions.handshake(debuggable = true, devV2Armed = false, macExt = macFromD3, clipImageReady = false)
        assertNull(h.advertised[Extensions.CLIP_IMAGE])
        assertNull(h.negotiated[Extensions.CLIP_IMAGE])
        assertTrue(h.clipImageLine, h.clipImageLine.contains("images do not cross on this session"))
    }

    @Test fun `with the receiver built, clip image 1 is advertised and negotiates against a Mac that has it`() {
        val h = Extensions.handshake(debuggable = false, devV2Armed = false, macExt = macFromD3, clipImageReady = true)
        assertEquals(1, h.advertised[Extensions.CLIP_IMAGE])
        assertEquals(1, h.negotiated[Extensions.CLIP_IMAGE])
        assertTrue(Extensions.clipImageNegotiated(h.negotiated))
        assertTrue(h.clipImageLine, h.clipImageLine.contains("images may cross on this session"))
    }

    @Test fun `an older Mac that does not advertise it negotiates nothing, whatever this phone advertises`() {
        val h = Extensions.handshake(debuggable = true, devV2Armed = false, macExt = mapOf("share.file" to 1), clipImageReady = true)
        assertNull(h.negotiated[Extensions.CLIP_IMAGE])
        assertFalse(Extensions.clipImageNegotiated(h.negotiated))
        assertTrue(h.clipImageLine, h.clipImageLine.contains("Mac advertises none"))
    }

    @Test fun `its own key - a webcam or fs blocks version is not a clip image version`() {
        assertFalse(Extensions.clipImageNegotiated(mapOf(Extensions.WEBCAM to 2, Extensions.FS_BLOCKS to 1)))
        assertFalse(Extensions.clipImageNegotiated(null))
        assertFalse(Extensions.clipImageNegotiated(emptyMap()))
        assertTrue(Extensions.clipImageNegotiated(mapOf(Extensions.CLIP_IMAGE to 1)))
    }

    @Test fun `advertising clip image changes no other key`() {
        val mac = macFromD3 + mapOf(Extensions.WEBCAM to 2, Extensions.FS_BLOCKS to 1)
        val off = Extensions.handshake(true, false, mac, webcamInstalled = true, clipImageReady = false)
        val on = Extensions.handshake(true, false, mac, webcamInstalled = true, clipImageReady = true)
        assertEquals(off.advertised, on.advertised - Extensions.CLIP_IMAGE)
        assertEquals(off.negotiated, on.negotiated - Extensions.CLIP_IMAGE)
    }

    @Test fun `the handshake logs the clip image line beside the others`() {
        val src = listOf(
            "src/main/java/com/chetan/connectsuite/core/link/ControlSession.kt",
            "core/src/main/java/com/chetan/connectsuite/core/link/ControlSession.kt",
        ).map(::File).first { it.isFile }.readText()
        assertTrue("control: the webcam line is found, so an absence below means something", src.contains("LinkLog.i(\"control\", handshake.webcamLine)"))
        assertTrue(src.contains("LinkLog.i(\"control\", handshake.clipImageLine)"))
    }
}
