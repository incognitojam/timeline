package dev.incognitojam.timeline.companion

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.atomic.AtomicBoolean

class UploadJob : JobService() {
    /** Each job's stop flag; Android runs these jobs on one instance, sometimes together. */
    private val stopped = mutableMapOf<Int, AtomicBoolean>()
    // Android can start several scheduled passes together. Queue their workers without blocking onStopJob.
    private val backgroundPass = Any()

    override fun onStartJob(params: JobParameters): Boolean {
        val prefs = Uploader.prefs(this)
        val backup = BackupCheck.entries.firstOrNull { it.jobId != 0 && it.jobId == params.jobId }
        val ready = when {
            params.jobId == PIXEL_JOB_ID -> Uploader.pixelReady(prefs) && prefs.getBoolean("pixel_auto", false)
            backup != null -> Uploader.whatsAppProblem(prefs) == null
            else -> Uploader.problem(prefs) == null
        }
        if (!ready) return false
        val stopped = AtomicBoolean(false).also { synchronized(this.stopped) { this.stopped[params.jobId] = it } }
        Thread {
            val retry = synchronized(backgroundPass) {
                if (stopped.get()) return@Thread
                when {
                    params.jobId == PIXEL_JOB_ID -> Uploader.uploadPixel(applicationContext, background = true, cancelled = stopped::get)
                    backup != null -> Uploader.uploadWhatsApp(applicationContext, backup, cancelled = stopped::get)
                    else -> Uploader.run(applicationContext, "Background", background = true, cancelled = stopped::get)
                }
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
