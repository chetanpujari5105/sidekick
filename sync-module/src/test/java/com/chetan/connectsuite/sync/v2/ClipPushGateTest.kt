package com.chetan.connectsuite.sync.v2

import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * Phase D, D2 on the phone: what an arriving `clip.push` may become (`docs/phase-d-clip-image-test-plan.md`
 * §2.2). These call [ClipboardPayloads.pushGate] — the function `ClipFeature.onPush` calls before its first
 * write — with whole payloads, so there is no second copy of the rule here. D5's image checks are in
 * `ClipImageReceiveTest`.
 *
 * **What this cannot reach:** `onPush` itself. Its refusal branch returns before `echo.arrived`, the text
 * `history.add` and the clipboard write, but the method needs a `ControlSession` and `LinkLog` needs
 * `android.util.Log`. The ordering is read in the source, not proven by a test; the decision is proven here.
 */
class ClipPushGateTest {

    private fun push(kind: String?, text: String?): JsonObject = buildJsonObject {
        if (kind != null) put("kind", kind)
        if (text != null) put("text", text)
        put("atMs", 1L)
        put("source", "mac")
    }

    private fun gate(kind: String?, text: String?) = ClipboardPayloads.pushGate(push(kind, text), nowMs = 5L)

    @Test
    fun `an image push with no data is refused, never accepted as empty text`() {
        val g = gate(ClipImagePayloads.KIND_IMAGE, null)
        assertTrue(g is ClipboardPayloads.PushGate.Refuse)
    }

    @Test
    fun `an image push that also carries a text field is still refused`() {
        // A buggy or hostile peer: the kind decides, not the presence of a string.
        assertTrue(gate(ClipImagePayloads.KIND_IMAGE, "caption") is ClipboardPayloads.PushGate.Refuse)
    }

    @Test
    fun `a kind from a later build is refused with the no-text sentence and keeps nothing`() {
        val g = gate("hologram", null) as ClipboardPayloads.PushGate.Refuse
        assertEquals(ClipboardPayloads.NO_TEXT_MESSAGE, g.message)
        assertEquals(ClipboardPayloads.Refusal.NO_TEXT, g.why)
        assertNull(g.keep)
    }

    @Test
    fun `a text push with no body is refused rather than applied as nothing`() {
        assertTrue(gate(ClipboardPayloads.KIND_TEXT, null) is ClipboardPayloads.PushGate.Refuse)
    }

    @Test
    fun `control - a text push is accepted with its text, and a missing kind means text`() {
        assertEquals(ClipboardPayloads.PushGate.Accept("hello"), gate(ClipboardPayloads.KIND_TEXT, "hello"))
        assertEquals(ClipboardPayloads.PushGate.Accept("hello"), gate(null, "hello"))
    }

    @Test
    fun `too large text is refused with its size and counted as text too large`() {
        val big = "x".repeat(ClipboardPayloads.MAX_TEXT_BYTES + 1)
        val g = gate(ClipboardPayloads.KIND_TEXT, big) as ClipboardPayloads.PushGate.Refuse
        assertEquals(ClipboardPayloads.Refusal.TEXT_TOO_LARGE, g.why)
        assertTrue(g.message.contains("${ClipboardPayloads.MAX_TEXT_BYTES + 1} bytes"))
    }
}
