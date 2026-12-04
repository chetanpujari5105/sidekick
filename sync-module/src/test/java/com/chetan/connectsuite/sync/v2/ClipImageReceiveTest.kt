package com.chetan.connectsuite.sync.v2

import com.chetan.connectsuite.sync.ui.clipboard.ClipHistoryRows
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * Phase D, D5 — the phone's receiver checks (`docs/phase-d-clip-image-test-plan.md` §2.4). Driven through
 * [ClipboardPayloads.pushGate], the decision `ClipFeature.onPush` makes before its first write, and through
 * the real [ClipboardPayloads.History] for what is kept. Payloads are built by [ClipImagePayloads.build],
 * the sender's own code, so a "good" image here has a true length and digest.
 *
 * **What this cannot reach:** `onPush` (a `ControlSession`, `LinkLog`), so that a refusal is sent as
 * `BAD_REQUEST`, that `gate.keep` is the only thing added to the history, and that no clipboard write
 * follows, are read in its source. "Not decoded" is not measured here: `java.util.Base64` cannot be spied
 * on without a mocking library this module does not have. The order in [ClipImagePayloads.verifyArriving]
 * is read in source and proven on the Mac, whose test does spy on the decode.
 */
class ClipImageReceiveTest {

    private fun good(): JsonObject {
        val built = ClipImagePayloads.build(
            ClipImagePayloads.ImageSource(
                mime = ClipImagePayloads.MIME_PNG, width = 64, height = 48,
                data = ByteArray(4000) { (it % 251).toByte() },
                thumb = ClipImagePayloads.ThumbSource(ClipImagePayloads.MIME_JPEG, 64, 48, ByteArray(60) { 9 }),
                atMs = 7L, source = ClipboardPayloads.SOURCE_MAC,
            ),
        )
        return (built as ClipImagePayloads.Built.Ok).payload
    }

    private fun with(o: JsonObject, key: String, value: JsonPrimitive) = JsonObject(o + (key to value))

    private fun dataOf(o: JsonObject): ByteArray = Base64.getDecoder().decode((o["data"] as JsonPrimitive).content)

    @Test fun `same length, wrong digest - refused as damaged, with the contract's sentence and one refused entry`() {
        val payload = good()
        val bytes = dataOf(payload).also { it[100] = (it[100].toInt() xor 0xff).toByte() }
        val damaged = with(payload, "data", JsonPrimitive(Base64.getEncoder().encodeToString(bytes)))

        assertEquals("digest", (ClipImagePayloads.verifyArriving(damaged) as ClipImagePayloads.Arrival.Damaged).why)
        val g = ClipboardPayloads.pushGate(damaged, nowMs = 42L) as ClipboardPayloads.PushGate.Refuse
        assertEquals(ClipImagePayloads.DAMAGED_MESSAGE, g.message)
        assertEquals(ClipboardPayloads.Refusal.IMAGE_DAMAGED, g.why)

        // Through the real History: what the phone keeps is the refused entry and nothing else.
        val history = ClipboardPayloads.History()
        g.keep?.let(history::add)
        val held = history.newestFirst()
        assertEquals(1, held.size)
        assertTrue(held[0].damaged)
        assertNull("a damaged image kept text", held[0].text)
        assertEquals(ClipImagePayloads.DAMAGED_MESSAGE, ClipHistoryRows.noteOf(held[0]))
    }

    @Test fun `control - the same image with its true digest passes the check and, from D7, is accepted`() {
        assertTrue(ClipImagePayloads.verifyArriving(good()) is ClipImagePayloads.Arrival.Ok)
        assertTrue(ClipboardPayloads.pushGate(good(), nowMs = 1L) is ClipboardPayloads.PushGate.AcceptImage)
        assertNull(ClipHistoryRows.noteOf(ClipboardPayloads.History.Item("image", null, 1L, "mac")))
    }

    @Test fun `a sender that sends more than it declares is refused on length`() {
        val payload = good()
        val longer = dataOf(payload) + ByteArray(3000) { 1 }
        val lying = with(payload, "data", JsonPrimitive(Base64.getEncoder().encodeToString(longer)))
        assertEquals("length", (ClipImagePayloads.verifyArriving(lying) as ClipImagePayloads.Arrival.Damaged).why)
        assertEquals(ClipboardPayloads.Refusal.IMAGE_DAMAGED, (ClipboardPayloads.pushGate(lying, 1L) as ClipboardPayloads.PushGate.Refuse).why)
    }

    @Test fun `over the 8 MiB limit is refused as too large, with its size, and keeps nothing`() {
        val big = with(good(), "bytes", JsonPrimitive(ClipImagePayloads.MAX_BYTES + 1L))
        assertEquals(ClipImagePayloads.MAX_BYTES + 1L, (ClipImagePayloads.verifyArriving(big) as ClipImagePayloads.Arrival.TooLarge).bytes)
        val g = ClipboardPayloads.pushGate(big, 1L) as ClipboardPayloads.PushGate.Refuse
        assertEquals(ClipboardPayloads.Refusal.IMAGE_TOO_LARGE, g.why)
        assertTrue(g.message.contains("${ClipImagePayloads.MAX_BYTES + 1} bytes"))
        assertNull(g.keep)
        // Exactly the limit is not refused for size.
        val atLimit = with(good(), "bytes", JsonPrimitive(ClipImagePayloads.MAX_BYTES.toLong()))
        assertFalse(ClipImagePayloads.verifyArriving(atLimit) is ClipImagePayloads.Arrival.TooLarge)
    }

    @Test fun `no data, a bad digest field, or broken base64 is damaged, never accepted`() {
        val g = good()
        for (bad in listOf(
            JsonObject(g - "data"),
            with(g, "sha256", JsonPrimitive("A".repeat(64))),
            with(g, "data", JsonPrimitive("not base64!")),
        )) {
            assertTrue(ClipImagePayloads.verifyArriving(bad) is ClipImagePayloads.Arrival.Damaged)
        }
    }

    @Test fun `a refused image's messages carry no digest, data or thumbnail`() {
        val payload = good()
        val sha = (payload["sha256"] as JsonPrimitive).content
        val bytes = dataOf(payload).also { it[0] = (it[0].toInt() xor 0xff).toByte() }
        val damaged = with(payload, "data", JsonPrimitive(Base64.getEncoder().encodeToString(bytes)))
        val message = (ClipboardPayloads.pushGate(damaged, 1L) as ClipboardPayloads.PushGate.Refuse).message
        assertFalse(message.contains(sha.take(8)))
        assertFalse(message.contains(ClipImagePayloads.sha256Hex(bytes).take(8)))
    }
}
