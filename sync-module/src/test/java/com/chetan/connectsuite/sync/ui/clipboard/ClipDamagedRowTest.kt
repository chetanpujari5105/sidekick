package com.chetan.connectsuite.sync.ui.clipboard

import com.chetan.connectsuite.sync.v2.ClipImagePayloads
import com.chetan.connectsuite.sync.v2.ClipboardPayloads
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import kotlinx.serialization.json.put
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.Base64

/**
 * The owner's ruling (e), 2026-11-13: an arrival with nothing to apply — a damaged image — must not take **Copy to this phone** away from the text row below it, and must never claim to be on
 * the clipboard.
 *
 * The input is built the way the product builds it: the refused entries come out of
 * [ClipboardPayloads.pushGate]'s `keep`, which is what `ClipFeature.onPush` adds, and everything goes
 * through the real [ClipboardPayloads.History]. The accepted text is the `History.Item` `onPush` builds
 * after an `Accept`, written here in its one shape. What this cannot reach is `onPush` itself (a
 * `ControlSession` and `LinkLog`); that it adds `gate.keep` and nothing else is read in its source.
 */
class ClipDamagedRowTest {

    private fun acceptedText(text: String, atMs: Long): ClipboardPayloads.History.Item {
        val gate = ClipboardPayloads.pushGate(
            buildJsonObject { put("kind", "text"); put("text", text); put("atMs", atMs); put("source", "mac") },
            nowMs = atMs,
        )
        assertTrue("fixture: the text was refused", gate is ClipboardPayloads.PushGate.Accept)
        return ClipboardPayloads.History.Item(
            kind = ClipboardPayloads.KIND_TEXT, text = (gate as ClipboardPayloads.PushGate.Accept).text,
            atMs = atMs, source = ClipboardPayloads.SOURCE_MAC,
        )
    }

    private fun damagedImage(): JsonObject {
        val built = ClipImagePayloads.build(
            ClipImagePayloads.ImageSource(
                mime = ClipImagePayloads.MIME_PNG, width = 64, height = 48,
                data = ByteArray(4000) { (it % 251).toByte() },
                thumb = ClipImagePayloads.ThumbSource(ClipImagePayloads.MIME_JPEG, 64, 48, ByteArray(60) { 9 }),
                atMs = 9L, source = ClipboardPayloads.SOURCE_MAC,
            ),
        ) as ClipImagePayloads.Built.Ok
        val p = built.payload
        val bytes = Base64.getDecoder().decode((p["data"] as JsonPrimitive).content).also { it[10] = (it[10].toInt() xor 0xff).toByte() }
        return JsonObject(p + ("data" to JsonPrimitive(Base64.getEncoder().encodeToString(bytes))))
    }

    private fun refusedKeep(payload: JsonObject): ClipboardPayloads.History.Item {
        val g = ClipboardPayloads.pushGate(payload, nowMs = 10L) as ClipboardPayloads.PushGate.Refuse
        return requireNotNull(g.keep) { "fixture: the refusal kept nothing" }
    }

    private fun rowsWithAbove(above: ClipboardPayloads.History.Item, applied: Boolean): List<ClipHistoryRows.Row> {
        val history = ClipboardPayloads.History()
        history.add(acceptedText("the text the Mac sent", 5L))
        history.add(above)
        return ClipHistoryRows.of(history.newestFirst(), lastReceivedApplied = applied)
    }

    @Test fun `control - the text row alone offers Copy to this phone`() {
        val history = ClipboardPayloads.History()
        history.add(acceptedText("the text the Mac sent", 5L))
        val rows = ClipHistoryRows.of(history.newestFirst(), lastReceivedApplied = false)
        assertEquals(ClipHistoryRows.Action.COPY_TO_PHONE, rows.single().action)
    }

    @Test fun `a damaged image above the text does not take its button`() {
        val damaged = refusedKeep(damagedImage())
        assertTrue("fixture: the kept entry is not the damaged one", damaged.damaged)
        val rows = rowsWithAbove(damaged, applied = false)
        assertEquals(2, rows.size)
        assertEquals(ClipHistoryRows.Action.NONE, rows[0].action)
        assertFalse("the damaged row claimed the latest-from-Mac slot", rows[0].isLatestFromMac)
        assertEquals("the text row lost Copy to this phone", ClipHistoryRows.Action.COPY_TO_PHONE, rows[1].action)
        assertTrue(rows[1].isLatestFromMac)
    }

    @Test fun `a damaged image never says it is on the clipboard - the applied text does`() {
        val rows = rowsWithAbove(refusedKeep(damagedImage()), applied = true)
        assertEquals("a damaged image was drawn as on this phone's clipboard", ClipHistoryRows.Action.NONE, rows[0].action)
        assertEquals(ClipHistoryRows.Action.ON_CLIPBOARD, rows[1].action)
    }
}
