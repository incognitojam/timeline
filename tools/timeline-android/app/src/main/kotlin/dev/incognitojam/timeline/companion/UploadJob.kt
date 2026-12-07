package dev.incognitojam.timeline.companion

import android.app.job.JobParameters
import android.app.job.JobService
import java.util.concurrent.atomic.AtomicBoolean

/** The periodic background pass. A pass that could not reach the host is retried with backoff. */
class UploadJob : JobService() {
    private var stopped: AtomicBoolean? = null

    override fun onStartJob(params: JobParameters): Boolean {
        if (Uploader.problem(Uploader.prefs(this)) != null) return false
        val stopped = AtomicBoolean(false).also { this.stopped = it }
        Thread {
            val retry = Uploader.run(applicationContext, "Background", background = true, cancelled = stopped::get)
            if (!stopped.get()) jobFinished(params, retry)
        }.start()
        return true
    }

    /** The pass stops before its next file; the job runs again later. */
    override fun onStopJob(params: JobParameters): Boolean {
        stopped?.set(true)
        Uploader.stopBackground()
        return true
    }
}
