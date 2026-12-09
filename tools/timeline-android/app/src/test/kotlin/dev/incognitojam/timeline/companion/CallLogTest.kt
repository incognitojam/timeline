package dev.incognitojam.timeline.companion

import java.io.File
import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

class CallLogTest {
    /** The calls behind the fixture Timeline's parser test imports (src/platforms/phone/parser.test.ts). */
    private val fixtureCalls = listOf(
        Call(1, "07700900123", 1767261600000, 65, 2, "Alice & Bob"),
        Call(2, "+447700900124", 1767265200000, 312, 1, "Zoë \"Z\" O'Neil <work>"),
        Call(3, "07700900125", 1767268800000, 0, 3, null),
        Call(4, "07700900126", 1767272400000, 40, 7, "Sam"),
        Call(5, "", 1767276000000, 0, 1, " "),
    )

    @Test
    fun writesTheFormatTimelineReads() {
        // Gradle runs unit tests from the app module; the fixture belongs to Timeline's parser.
        val fixture = File("../../../src/platforms/phone/fixtures/companion-calls.xml").readText()
        assertEquals(fixture, callsXml(fixtureCalls))
    }

    @Test
    fun splitsLargeLogsIntoFilesUnderTheLimit() {
        val calls = (0 until 60_000L).map { Call(it, "0770090%04d".format(it % 10_000), 1767261600000 + it * 1000, 1, 1, "Caller $it") }
        val files = callFiles(calls)
        assertTrue(files.size > 1)
        assertTrue(files.all { it.size <= MAX_CALLS_FILE_BYTES && it.size <= 4.5 * 1024 * 1024 })
        val sent = files.flatMap { Regex("""date="(\d+)"""").findAll(String(it)).map { m -> m.groupValues[1].toLong() }.toList() }
        assertEquals(calls.map { it.date }, sent)
    }

    @Test
    fun replacesCharactersXmlForbids() {
        val xml = callsXml(listOf(Call(1, "0770\u000B0900123", 1, 1, 1, "Ann\u0000 \uD83D\uDCDE \uD800")))
        assertTrue(xml.contains("number=\"0770\uFFFD0900123\""))
        assertTrue(xml.contains("contact_name=\"Ann\uFFFD \uD83D\uDCDE \uFFFD\""))
    }

    private val ok = Response(200, """{"success":true}""")

    @Test
    fun sendsOnlyWhenThereIsANewCallAndMovesTheCursor() {
        val sent = mutableListOf<String>()
        var cursor = CallCursor(0, 0)
        val calls = fixtureCalls.take(2)
        val (results, stop) = sendCallLog(calls, cursor, 5000, { name, _ -> sent += name; ok }) { cursor = it }
        assertEquals(listOf("calls-5000.xml"), sent)
        assertEquals(Outcome.UPLOADED, results.single().outcome)
        assertEquals(null, stop)
        assertEquals(CallCursor(2, 1767265200000), cursor)

        // The overlap re-reads the last day, but no new row means no upload.
        assertEquals(emptyList<FileResult>() to null, sendCallLog(calls, cursor, 6000, { _, _ -> error("sent") }) {})
    }

    @Test
    fun sendsARowWrittenLateOrWithTheSameDate() {
        val cursor = CallCursor(2, 1767265200000)
        val late = Call(3, "07700900127", 1767265100000, 10, 1, "Late")
        val sameDate = Call(4, "07700900128", 1767265200000, 10, 1, "Same")
        for (row in listOf(late, sameDate)) {
            var moved: CallCursor? = null
            val (results, _) = sendCallLog(fixtureCalls.take(2) + row, cursor, 1, { _, _ -> ok }) { moved = it }
            assertEquals(Outcome.UPLOADED, results.single().outcome)
            assertEquals(CallCursor(row.id, 1767265200000), moved)
        }
    }

    @Test
    fun aStoppedJobSendsNoFurtherFile() {
        val calls = (0 until 60_000L).map { Call(it + 1, "07700900123", 1767261600000 + it * 1000, 1, 1, "Caller $it") }
        var posts = 0
        var moved = false
        val (_, stop) = sendCallLog(calls, CallCursor(0, 0), 1, { _, _ -> posts++; ok }, cancelled = { posts >= 1 }) { moved = true }
        assertEquals(1, posts)
        assertEquals(Stop.Failed, stop)
        assertTrue(!moved)
    }

    @Test
    fun keepsTheCursorWhenAFileIsNotAccepted() {
        var moved = false
        val (_, stop) = sendCallLog(fixtureCalls, CallCursor(0, 0), 1, { _, _ -> Response(409, "{}") }) { moved = true }
        assertEquals(null, stop)
        assertTrue(!moved)
        assertEquals(Stop.Failed, sendCallLog(fixtureCalls, CallCursor(0, 0), 1, { _, _ -> throw IOException("down") }) {}.second)
        assertEquals(Stop.Rejected, sendCallLog(fixtureCalls, CallCursor(0, 0), 1, { _, _ -> Response(401, "{}") }) {}.second)
    }

    @Test
    fun aTokenWithoutTheCallLogSourceStillUploadsRecordings() {
        val (results, stop) = sendCallLog(fixtureCalls, CallCursor(0, 0), 1, { _, _ -> Response(403, """{"error":"source_out_of_scope"}""") }) {}
        assertEquals(Outcome.ERROR, results.single().outcome)
        assertEquals(null, stop)
    }
}
