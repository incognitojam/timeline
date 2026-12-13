package dev.incognitojam.timeline.companion

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.atomic.AtomicBoolean

class UploadJob : JobService() {
    /** Each job's stop flag; Android runs these jobs on one instance, sometimes together. */
    private val stopped = mutableMapOf<Int, AtomicBoolean>()

    override fun onStartJob(params: JobParameters): Boolean {
        val prefs = Uploader.prefs(this)
        val ready = when (params.jobId) {
            PIXEL_JOB_ID -> Uploader.pixelReady(prefs) && prefs.getBoolean("pixel_auto", false)
            WHATSAPP_JOB_ID -> Uploader.whatsAppProblem(prefs) == null
            else -> Uploader.problem(prefs) == null
        }
        if (!ready) return false
        val stopped = AtomicBoolean(false).also { synchronized(this.stopped) { this.stopped[params.jobId] = it } }
        Thread {
            // All jobs retry contention. Only Pixel and calls also back off when the host is offline.
            val retry = when (params.jobId) {
                PIXEL_JOB_ID -> Uploader.uploadPixel(applicationContext, background = true, cancelled = stopped::get)
                WHATSAPP_JOB_ID -> !Uploader.uploadWhatsApp(applicationContext, background = true, cancelled = stopped::get)
                else -> Uploader.run(applicationContext, "Background", background = true, cancelled = stopped::get)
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
