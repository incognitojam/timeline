package dev.incognitojam.timeline.companion

import java.io.IOException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class UploadPassTest {
    private val now = 1_000_000_000L
    private val old = now - SETTLE_MILLIS - 1

    private fun file(name: String, size: Long = 100, modified: Long = old) = Recording("id:$name", name, size, modified)

    @Test
    fun settledNeedsTwoMinutesAndNoChange() {
        val a = file("a.amr")
        assertTrue(settled(a, a, now))
        assertTrue(settled(file("a.amr", modified = now - SETTLE_MILLIS), file("a.amr", modified = now - SETTLE_MILLIS), now))
        assertFalse(settled(file("a.amr", modified = now - 1000), file("a.amr", modified = now - 1000), now))
        assertFalse(settled(a, a.copy(size = 101), now))
        assertFalse(settled(a, a.copy(lastModified = old - 5), now))
        // What the folder lister records when the provider does not know a time or size.
        assertFalse(settled(a.copy(lastModified = 0), a.copy(lastModified = 0), now))
        assertFalse(settled(a.copy(size = -1), a.copy(size = -1), now))
    }

    @Test
    fun uploadedListMatchesNameSizeAndTime() {
        val a = file("a.amr")
        val list = UploadedList(emptySet()) + a
        assertTrue(a in list)
        assertFalse(a.copy(size = 101) in list)
        assertFalse(a.copy(lastModified = old + 1) in list)
        assertEquals(listOf("b.amr", "a.amr"), (list + file("b.amr")).names())
    }

    private class Server(vararg replies: Response) {
        val replies = replies.toMutableList()
        val sent = mutableListOf<String>()
        fun send(file: Recording): Response {
            sent += file.name
            return if (replies.isEmpty()) Response(200, """{"success": true, "filename": "${file.name}"}""") else replies.removeAt(0)
        }
    }

    private fun pass(
        first: List<Recording>,
        second: List<Recording> = first,
        uploaded: UploadedList = UploadedList(emptySet()),
        server: Server = Server(),
        saved: MutableList<Recording> = mutableListOf(),
    ): PassReport {
        val looks = mutableListOf(first, second)
        return runPass({ looks.removeAt(0) }, {}, { now }, uploaded, server::send) { saved += it }
    }

    @Test
    fun uploadsSettledRecordingsInNameOrderAndRemembersThem() {
        val server = Server()
        val saved = mutableListOf<Recording>()
        val files = listOf(file("b.amr"), file("a.AMR"), file("notes.txt"))
        val report = pass(files, server = server, saved = saved)
        assertEquals(listOf("a.AMR", "b.amr"), server.sent)
        assertEquals(listOf("a.AMR", "b.amr"), saved.map { it.name })
        assertEquals(listOf(Outcome.UPLOADED, Outcome.UPLOADED), report.results.map { it.outcome })

        val again = Server()
        val second = pass(files, uploaded = saved.fold(UploadedList(emptySet()), UploadedList::plus), server = again)
        assertEquals(emptyList<String>(), again.sent)
        assertEquals(emptyList<FileResult>(), second.results)
    }

    @Test
    fun holdsBackFilesStillBeingWritten() {
        val server = Server()
        val report = pass(
            first = listOf(file("growing.amr", 100), file("new.amr", modified = now - 1000), file("done.amr")),
            second = listOf(file("growing.amr", 200), file("new.amr", modified = now - 1000), file("done.amr")),
            server = server,
        )
        assertEquals(listOf("done.amr"), server.sent)
        assertEquals(
            listOf("done.amr" to Outcome.UPLOADED, "growing.amr" to Outcome.WAITING, "new.amr" to Outcome.WAITING),
            report.results.map { it.name to it.outcome }.sortedBy { it.first },
        )
    }

    @Test
    fun streamsFilesOverTheFormLimitAndSkipsThoseOverTheStreamedOne() {
        val server = Server()
        val limit = MAX_REQUEST_BYTES - Multipart(SOURCE, "fits.amr").length(0)
        val files = listOf(file("fits.amr", limit), file("large.amr", limit + 1), file("huge.amr", MAX_STREAMED_BYTES + 1))
        val report = pass(files, server = server)
        assertEquals(listOf("fits.amr", "large.amr"), server.sent)
        assertEquals(listOf(false, true), files.take(2).map(::streamed))
        assertEquals(Outcome.TOO_LARGE, report.results.single { it.name == "huge.amr" }.outcome)
    }

    @Test
    fun anOlderTimelineRefusesOnlyTheLargeFile() {
        val reply = Response(403, """{"error":"forbidden"}""", streamed = true)
        assertEquals(Outcome.TOO_LARGE to null, judge(reply))
        assertEquals("over 5 MiB; update Timeline to send it", detail(reply))
        assertEquals(Outcome.ERROR to Stop.Rejected, judge(Response(403, """{"error":"login_mismatch"}""", streamed = true)))
        // The same reply to a form upload is a refusal of the token.
        assertEquals(Outcome.ERROR to Stop.Rejected, judge(Response(403, """{"error":"forbidden"}""")))
    }

    @Test
    fun encodesStreamedNames() {
        assertEquals("/api/inbox/upload/phone-recordings/Zo%C3%AB%20%2B%20Lee_01.amr", streamedPath(SOURCE, "Zoë + Lee_01.amr"))
    }

    @Test
    fun keepsGoingAfterAConflictButStopsOnARefusal() {
        val server = Server(Response(409, "{}"), Response(403, "{}"))
        val saved = mutableListOf<Recording>()
        val report = pass(listOf(file("a.amr"), file("b.amr"), file("c.amr"), file("d.amr")), server = server, saved = saved)
        assertEquals(listOf("a.amr", "b.amr"), server.sent)
        assertEquals(listOf(Outcome.CONFLICT, Outcome.ERROR), report.results.map { it.outcome })
        assertEquals("HTTP 403 {}", report.results[1].detail)
        assertEquals(2, report.notTried)
        assertEquals(Stop.Rejected, report.stop)
        assertTrue(saved.isEmpty())
    }

    @Test
    fun saysWhyAPassStopped() {
        fun stopFor(reply: Response) = pass(listOf(file("a.amr"), file("b.amr")), server = Server(reply)).stop
        assertEquals(Stop.Rejected, stopFor(Response(401, "{}")))
        assertEquals(Stop.RateLimited(1200), stopFor(Response(429, "{}", retryAfter = "1200")))
        assertEquals(Stop.RateLimited(3600), stopFor(Response(429, "{}")))
        assertEquals(Stop.Failed, stopFor(Response(502, "Bad gateway")))
        assertEquals(null, pass(listOf(file("a.amr")), server = Server(Response(409, "{}"))).stop)
        assertEquals(null, pass(listOf(file("a.amr"))).stop)
    }

    @Test
    fun aSuccessThatIsNotTheEndpointsIsNotAnUpload() {
        val server = Server(Response(200, "<html>Sign in</html>"))
        val saved = mutableListOf<Recording>()
        val report = pass(listOf(file("a.amr"), file("b.amr")), server = server, saved = saved)
        assertEquals(listOf("a.amr"), server.sent)
        assertEquals(Outcome.ERROR, report.results.single().outcome)
        assertEquals(1, report.notTried)
        assertTrue(saved.isEmpty())
    }

    @Test
    fun refusesNamesTheFormHeaderCannotCarry() {
        val server = Server()
        val report = pass(listOf(file("phone_20260101-120000_\"Al\".amr")), server = server)
        assertTrue(server.sent.isEmpty())
        assertEquals(Outcome.ERROR, report.results.single().outcome)
    }

    @Test
    fun aCancelledPassStartsNoFurtherFile() {
        val looks = mutableListOf(listOf(file("a.amr"), file("b.amr")), listOf(file("a.amr"), file("b.amr")))
        var stopped = false
        val sent = mutableListOf<String>()
        val report = runPass({ looks.removeAt(0) }, {}, { now }, UploadedList(emptySet()), {
            sent += it.name
            stopped = true // the job is stopped while this file is in flight
            Response(200, """{"success":true}""")
        }, cancelled = { stopped }, onUploaded = {})
        assertEquals(listOf("a.amr"), sent)
        assertEquals(1, report.notTried)
        assertEquals(Stop.Failed, report.stop)
    }

    @Test
    fun holdsBackgroundPassesAfterARefusalOrRateLimit() {
        val clear = Hold(false, 0)
        val limited = clear.after(Stop.RateLimited(600), now)
        assertFalse(limited.allowsBackground(now + 599_000))
        assertTrue(limited.allowsBackground(now + 600_000))
        // A manual pass that cannot reach the host keeps the service's deadline.
        assertEquals(limited, limited.after(Stop.Failed, now + 1000))
        assertFalse(clear.after(Stop.Rejected, now).allowsBackground(now))
        assertEquals(clear, limited.after(null, now).also { assertTrue(it.allowsBackground(now)) })
        assertEquals(clear, clear.after(Stop.Rejected, now).after(null, now))
    }

    @Test
    fun stopsWhenTheServerIsUnreachable() {
        val looks = mutableListOf(listOf(file("a.amr"), file("b.amr")), listOf(file("a.amr"), file("b.amr")))
        val report = runPass({ looks.removeAt(0) }, {}, { now }, UploadedList(emptySet()), { throw IOException("timeout") }) {}
        assertEquals(Outcome.ERROR, report.results.single().outcome)
        assertEquals(1, report.notTried)
        assertEquals(Stop.Failed, report.stop)
    }
}
