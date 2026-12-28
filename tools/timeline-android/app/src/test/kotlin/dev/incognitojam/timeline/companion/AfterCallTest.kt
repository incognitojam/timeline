package dev.incognitojam.timeline.companion

import org.junit.Assert.assertEquals
import org.junit.Test

class AfterCallTest {
    private val now = 1_000_000_000L

    /** The pass that follows a call log change at [now], over a recording last written at [written]. */
    private fun passAfterCall(written: Long, reply: Response = Response(200, """{"success":true}""")): PassReport {
        val file = Recording("id", "a.amr", 100, written)
        val at = now + CALL_LOG_QUIET_MILLIS + CALL_PASS_DELAY_MILLIS
        return runPass({ listOf(file) }, {}, { at }, UploadedList(emptySet()), { reply }) {}
    }

    @Test
    fun onePassSendsARecordingFinishedSoonAfterTheCall() {
        assertEquals(PassEnd.DONE, passEnd(passAfterCall(written = now - 1000)))
        assertEquals(PassEnd.DONE, passEnd(passAfterCall(written = now + 15_000)))
        assertEquals(PassEnd.WAITING, passEnd(passAfterCall(written = now + 60_000)))
    }

    @Test
    fun aPassThatStoppedIsRetriedOnlyWhenTheHostCouldNotBeReached() {
        assertEquals(PassEnd.RETRY, passEnd(passAfterCall(now, Response(502, "Bad gateway"))))
        assertEquals(PassEnd.DONE, passEnd(passAfterCall(now, Response(401, "{}"))))
        assertEquals(PassEnd.DONE, passEnd(passAfterCall(now, Response(429, "{}"))))
        // A hold outranks a recording still being written: another pass now would be held back.
        val waiting = FileResult("b.amr", Outcome.WAITING)
        assertEquals(PassEnd.WAITING, passEnd(PassReport(listOf(waiting), 0)))
        assertEquals(PassEnd.DONE, passEnd(PassReport(listOf(waiting), 0, Stop.RateLimited(600))))
        assertEquals(PassEnd.RETRY, passEnd(PassReport(listOf(waiting), 0, Stop.Failed)))
    }

    @Test
    fun aCallSchedulesThePassThenWatchesAgain() {
        val replaced = mutableListOf<Int>()
        assertEquals(JobEnd.REPLACED, afterCallLogChange { replaced += it; true })
        assertEquals(listOf(CALL_PASS_JOB_ID, CALL_LOG_JOB_ID), replaced)
    }

    @Test
    fun theWatchIsRetriedWhenAndroidDeclinesEitherJob() {
        for (declined in listOf(CALL_PASS_JOB_ID, CALL_LOG_JOB_ID)) {
            assertEquals(JobEnd.RETRY, afterCallLogChange { it != declined })
        }
    }

    @Test
    fun anUnfinishedRecordingGetsOneExtraTry() {
        // Each scheduled job runs with the flag it was scheduled with, over a file that never settles.
        val tries = mutableListOf(false)
        val ends = mutableListOf<JobEnd>()
        while (ends.size < tries.size && ends.size < 5) {
            ends += afterPass(CALL_PASS_JOB_ID, PassEnd.WAITING, tries.last()) { tries += it; true }
        }
        assertEquals(listOf(JobEnd.REPLACED, JobEnd.FINISHED), ends)
        assertEquals(JobEnd.FINISHED, afterPass(CALL_PASS_JOB_ID, PassEnd.WAITING, extraTry = false) { false })
    }

    @Test
    fun otherPassesEndWithoutAnExtraTry() {
        val never = { _: Boolean -> error("scheduled an extra try") }
        assertEquals(JobEnd.FINISHED, afterPass(JOB_ID, PassEnd.WAITING, extraTry = false, never))
        for (job in listOf(JOB_ID, CALL_PASS_JOB_ID)) {
            assertEquals(JobEnd.FINISHED, afterPass(job, PassEnd.DONE, extraTry = false, never))
            assertEquals(JobEnd.RETRY, afterPass(job, PassEnd.RETRY, extraTry = false, never))
        }
    }
}
