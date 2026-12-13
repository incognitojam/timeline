package dev.incognitojam.timeline.companion

import java.io.ByteArrayOutputStream
import java.io.DataOutputStream
import java.io.File
import java.io.IOException
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class PixelTest {
    @get:Rule val temp = TemporaryFolder()

    private fun box(type: String, bytes: ByteArray): ByteArray {
        val out = ByteArrayOutputStream()
        DataOutputStream(out).apply { writeInt(8 + bytes.size); writeBytes(type); write(bytes) }
        return out.toByteArray()
    }

    private val mime = "application/transcription_2\u0000".toByteArray()
    private fun track(type: String, payload: ByteArray) =
        listOf("stbl", "minf", "mdia", "trak").fold(box("stsd", ByteArray(8) + box(type, payload))) { bytes, name -> box(name, bytes) }
    private val audio = box("mdat", mime) + box("moov", track("mp4a", mime))
    private val bytes = box("mdat", mime) + box("moov", track("mp4a", mime) + track("mett", ByteArray(8) + mime))
    private val old = Recording("1", "Tuesday at 09_42.m4a", bytes.size.toLong(), 1)
    private val fresh = old.copy(id = "2", name = "3 Sep at 12-15.m4a")
    private val copies = listOf(old.copy(id = "6", name = "Copy of ${old.name}"),
        fresh.copy(id = "7", name = "Copy of ${fresh.name}"), old.copy(id = "8", name = "Copy of custom.m4a"))
    private val files = copies + listOf(old, fresh, old.copy(id = "3", name = "custom.m4a"),
        old.copy(id = "4", name = "other.amr"), old.copy(id = "5", name = "Wednesday at 12_15.m4a", size = audio.size.toLong()))
    private var sent = UploadedList(emptySet())
    private val accepted = Response(200, """{"success":true}""")
    private fun pass(
        excluded: Set<String> = emptySet(),
        first: List<Recording> = files,
        second: List<Recording> = first,
        cancelled: () -> Boolean = { false },
        send: ((Recording, File) -> Response)? = null,
    ) = pixelPass(first, { second }, {}, { SETTLE_MILLIS + 2 }, excluded, sent, temp.newFile(),
        { file, target ->
            assertFalse(file in copies)
            target.writeBytes(if (file.id == "5") audio else bytes)
        }, cancelled, { sent += it }, send)

    @Test fun recorderNames() {
        for (name in listOf("12 Mar at 12_15", "3 Sep at 12-15", "Sunday at 23-59")) {
            assertTrue(name, pixelName("$name.m4a"))
        }
        for (name in listOf("Tue", "Yesterday", "Copy of Tuesday", "Copy of Copy of Tuesday", "Meeting Tuesday")) {
            assertFalse(name, pixelName("$name at 09_42.m4a"))
        }
        assertFalse(pixelName("Tuesday at 24_00.m4a"))
        assertFalse(pixelName("Tuesday at 09:42.m4a"))
        assertFalse(pixelName("Tuesday at 09_42.M4A"))
    }

    @Test fun copiesAloneNeedNoInspectionOrRetry() {
        val empty = PassReport(emptyList(), 0)
        assertEquals(empty, pass(first = copies))
        assertEquals(empty, pass(first = copies, cancelled = { error("unexpected work") }) { _, _ -> error("upload") })
    }

    @Test fun previewAndBothChoices() {
        assertEquals(listOf(Outcome.ELIGIBLE, Outcome.ELIGIBLE, Outcome.ERROR, Outcome.ERROR), pass().results.map { it.outcome })
        assertTrue(sent.entries.isEmpty())
        pass(setOf(old.name)) { file, snapshot ->
            assertEquals(fresh, file)
            assertArrayEquals(bytes, snapshot.readBytes())
            accepted
        }
        assertEquals(listOf(fresh.name), sent.names())
        pass { file, _ -> assertEquals(old, file); accepted }
        assertEquals(2, sent.entries.size)
        pass { _, _ -> error("duplicate") }
    }

    @Test fun changedOrTruncated() {
        val changed = files.map { it.copy(lastModified = 2) }
        assertEquals(3, pass(second = changed) { _, _ -> error("changed") }.results.count { it.outcome == Outcome.WAITING })
        val snapshot = temp.newFile()
        snapshot.writeBytes(bytes.dropLast(1).toByteArray())
        assertFalse(hasTranscript(snapshot))
    }

    @Test fun offlineRetryKeepsExclusions() {
        val excluded = setOf(old.name)
        assertEquals(Stop.Failed, pass(excluded) { _, _ -> throw IOException("offline") }.stop)
        assertTrue(sent.entries.isEmpty())
        pass(excluded) { file, _ -> assertEquals(fresh, file); accepted }
        assertEquals(listOf(fresh.name), sent.names())
    }

    @Test fun stoppedDuringInspectionDoesNotStartTransfer() {
        var checks = 0
        val stopped = pass(cancelled = { ++checks > 1 }) { _, _ -> error("cancelled") }
        assertEquals(Stop.Failed, stopped.stop)
        assertTrue(sent.entries.isEmpty())
    }

    @Test fun retryAfterAndRefusalStopThePassWithoutMarkingFilesSent() {
        val now = 1000L
        val clear = Hold(false, 0)
        val limited = pass { _, _ -> Response(429, "", "60") }
        val paused = clear.after(limited.stop, now)
        assertFalse(paused.allowsBackground(now))
        assertTrue(paused.allowsBackground(now + 60000))
        val refused = pass { _, _ -> Response(403, """{"error":"source_out_of_scope"}""") }
        assertEquals(Stop.Rejected, refused.stop)
        assertFalse(clear.after(refused.stop, now).allowsBackground(Long.MAX_VALUE))
        assertTrue(sent.entries.isEmpty())
    }
}
