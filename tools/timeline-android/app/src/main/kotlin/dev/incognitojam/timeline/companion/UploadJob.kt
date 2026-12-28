package dev.incognitojam.timeline.companion

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.atomic.AtomicBoolean

class UploadJob : JobService() {
    /** Each job's stop flag; Android runs these jobs on one instance, sometimes together. */
    private val stopped = mutableMapOf<Int, AtomicBoolean>()
    // Android can start several scheduled passes together. Queue their workers without blocking onStopJob.
    private val backgroundPass = Any()
    /** Held through an after-call pass, so the call log watch never replaces one that is uploading. */
    private val afterCallPass = Any()

    override fun onStartJob(params: JobParameters): Boolean {
        val prefs = Uploader.prefs(this)
        val backup = BackupCheck.entries.firstOrNull { it.jobId != 0 && it.jobId == params.jobId }
        val ready = when {
            params.jobId == PIXEL_JOB_ID -> Uploader.pixelReady(prefs) && prefs.getBoolean("pixel_auto", false)
            backup != null -> Uploader.whatsAppProblem(prefs) == null
            params.jobId == CALL_LOG_JOB_ID || params.jobId == CALL_PASS_JOB_ID -> Uploader.watchesCallLog(this)
            else -> Uploader.problem(prefs) == null
        }
        if (!ready) return false
        val stopped = AtomicBoolean(false).also { synchronized(this.stopped) { this.stopped[params.jobId] = it } }
        val work = {
            if (!stopped.get()) {
                val end = when {
                    params.jobId == PIXEL_JOB_ID ->
                        retryIf(Uploader.uploadPixel(applicationContext, background = true, cancelled = stopped::get))
                    backup != null -> retryIf(Uploader.uploadWhatsApp(applicationContext, backup, cancelled = stopped::get))
                    params.jobId == CALL_LOG_JOB_ID ->
                        afterCallLogChange { Uploader.schedule(applicationContext, it, replace = true) }
                    else -> uploadPass(params, stopped::get)
                }
                if (end != JobEnd.REPLACED && !stopped.get()) jobFinished(params, end == JobEnd.RETRY)
            }
        }
        Thread {
            when (params.jobId) {
                CALL_LOG_JOB_ID -> {
                    Thread.sleep(CALL_PASS_DELAY_MILLIS)
                    synchronized(afterCallPass, work)
                }
                CALL_PASS_JOB_ID -> synchronized(afterCallPass) { synchronized(backgroundPass, work) }
                else -> synchronized(backgroundPass, work)
            }
        }.start()
        return true
    }

    private fun retryIf(retry: Boolean) = if (retry) JobEnd.RETRY else JobEnd.FINISHED

    private fun uploadPass(params: JobParameters, stopped: () -> Boolean): JobEnd {
        // A reboot drops the call log watch, so the periodic pass puts it back.
        Uploader.scheduleUploads(applicationContext)
        val label = if (params.jobId == CALL_PASS_JOB_ID) "After-call" else "Background"
        val pass = Uploader.run(applicationContext, label, params.jobId, stopped)
        return afterPass(params.jobId, pass, params.extras.getBoolean(EXTRA_TRY)) {
            // Android runs a job it stopped again by itself.
            !stopped() && Uploader.schedule(applicationContext, CALL_PASS_JOB_ID, replace = true, extraTry = it)
        }
    }

    /** The upload in flight ends at once; the job runs again later. */
    override fun onStopJob(params: JobParameters): Boolean {
        synchronized(stopped) { stopped[params.jobId] }?.set(true)
        Uploader.stopBackground(params.jobId)
        return true
    }
}
