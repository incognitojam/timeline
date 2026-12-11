package dev.incognitojam.timeline.companion

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The periodic background work: the recordings pass, retried with backoff when it could not
 * reach the host, and the hourly WhatsApp check, retried only when another upload held it up.
 */
class UploadJob : JobService() {
    /** Each job's stop flag; Android runs both jobs on one instance, sometimes together. */
    private val stopped = mutableMapOf<Int, AtomicBoolean>()

    override fun onStartJob(params: JobParameters): Boolean {
        val whatsApp = params.jobId == WHATSAPP_JOB_ID
        val prefs = Uploader.prefs(this)
        if ((if (whatsApp) Uploader.whatsAppProblem(prefs) else Uploader.problem(prefs)) != null) return false
        val stopped = AtomicBoolean(false).also { synchronized(this.stopped) { this.stopped[params.jobId] = it } }
        Thread {
            // A check that found another upload running is retried soon, with backoff; a failed one waits for the next run.
            val retry = if (whatsApp) {
                !Uploader.uploadWhatsApp(applicationContext, background = true, cancelled = stopped::get)
            } else {
                Uploader.run(applicationContext, "Background", background = true, cancelled = stopped::get)
            }
            if (!stopped.get()) jobFinished(params, retry)
        }.start()
        return true
    }

    /** The upload in flight ends at once; the job runs again later. */
    override fun onStopJob(params: JobParameters): Boolean {
        synchronized(stopped) { stopped[params.jobId] }?.set(true)
        Uploader.stopBackground(params.jobId)
        return true
    }
}
