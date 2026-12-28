package dev.incognitojam.timeline.companion

/** Started by a change to the call log. It waits [CALL_PASS_DELAY_MILLIS], then schedules [CALL_PASS_JOB_ID] and itself. */
const val CALL_LOG_JOB_ID = 5

/** Runs the background pass after a call, as soon as there is a network. */
const val CALL_PASS_JOB_ID = 6

/** How long the call log must be left alone to start the watch: Android can write to it several times for one call. */
const val CALL_LOG_QUIET_MILLIS = 2_000L
const val CALL_LOG_MAX_WAIT_MILLIS = 10_000L

/**
 * How long the watch waits before the pass. A pass skips a recording changed in the last
 * [SETTLE_MILLIS], and the recorder can finish it some seconds after the call. The running job
 * keeps the phone awake for the wait; a delay set on either job could last until the phone next wakes.
 */
const val CALL_PASS_DELAY_MILLIS = SETTLE_MILLIS + 15_000L

/** How a pass ended, for the job that ran it. */
enum class PassEnd {
    DONE,

    /** A recording was still being written. */
    WAITING,

    /** Another pass was running, or the host could not be reached. */
    RETRY,
}

fun passEnd(report: PassReport): PassEnd = when {
    report.stop == Stop.Failed -> PassEnd.RETRY
    report.stop == null && report.results.any { it.outcome == Outcome.WAITING } -> PassEnd.WAITING
    else -> PassEnd.DONE
}

/** What Android is told when a job ends. */
enum class JobEnd {
    FINISHED,

    /** Run it again with backoff. */
    RETRY,

    /** Nothing: scheduling a job under a running job's id ends the running one. */
    REPLACED,
}

/**
 * Ends the watch's run. Its replacement gets any change Android saw meanwhile, and a retry keeps
 * the watch too, so no call is missed. The pass is scheduled first, in case the app dies in between.
 * [replace] schedules a job over any with the same id, and returns false if Android declined.
 */
fun afterCallLogChange(replace: (jobId: Int) -> Boolean): JobEnd =
    if (replace(CALL_PASS_JOB_ID) && replace(CALL_LOG_JOB_ID)) JobEnd.REPLACED else JobEnd.RETRY

/**
 * Ends the run of a job that ran a pass. A recording not settled after a call gets one
 * [extraTry]; after that the periodic pass sends it. [replace] schedules the after-call pass
 * again, marked with the flag it is given, and returns false if it couldn't.
 */
fun afterPass(jobId: Int, end: PassEnd, extraTry: Boolean, replace: (extraTry: Boolean) -> Boolean): JobEnd = when {
    end == PassEnd.RETRY -> JobEnd.RETRY
    end == PassEnd.WAITING && jobId == CALL_PASS_JOB_ID && !extraTry && replace(true) -> JobEnd.REPLACED
    else -> JobEnd.FINISHED
}
