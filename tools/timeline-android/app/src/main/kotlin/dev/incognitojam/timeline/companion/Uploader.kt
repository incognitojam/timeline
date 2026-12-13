package dev.incognitojam.timeline.companion

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.Manifest
import android.provider.CallLog.Calls
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import java.io.IOException
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import java.net.URL
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.atomic.AtomicBoolean

private const val SECOND_LOOK_MILLIS = 3000L
private const val JOB_ID = 1
private const val PERIOD_MILLIS = 15 * 60 * 1000L
private const val BACKOFF_MILLIS = 5 * 60 * 1000L
const val PIXEL_JOB_ID = 3
const val WHATSAPP_JOB_ID = 2
/** Finding no new backup costs one look at the folder, so hourly is cheap. */
const val WHATSAPP_PERIOD_MILLIS = 60 * 60 * 1000L

/** Runs passes from the saved settings, for the screen and the background job alike, one at a time. */
object Uploader {
    @Volatile var sendingPixel = false
        private set

    fun previewPixel(context: Context, tree: Uri): PixelPreview {
        val first = listFolder(context, tree)
        val prefs = prefs(context)
        val history = uploaded(prefs, "pixel_uploaded ${prefs.getString("url", "")}")
        val result = inspectPixel(context, tree, first, emptySet(), history, { false }, {}, null)
        check(result.stop == null) { describe(result) }
        val count = result.results.count { it.outcome == Outcome.ELIGIBLE }
        val summary = if (result.results.isEmpty()) "No new M4A files here." else "$count eligible\n" + describe(result)
        return PixelPreview(first.map { it.name }.toSet(), summary)
    }

    @Synchronized
    private fun inspectPixel(
        context: Context, tree: Uri, first: List<Recording>, excluded: Set<String>, uploaded: UploadedList,
        cancelled: () -> Boolean, onUploaded: (Recording) -> Unit, send: ((Recording, java.io.File) -> Response)?,
    ): PassReport {
        return pixelPass(
            first = first, list = { listFolder(context, tree) },
            pause = { Thread.sleep(SECOND_LOOK_MILLIS) }, now = System::currentTimeMillis,
            excluded = excluded, uploaded = uploaded, cache = java.io.File(context.cacheDir, "pixel-snapshot"),
            copy = { file, target ->
                val uri = DocumentsContract.buildDocumentUriUsingTree(tree, file.id)
                val stream = context.contentResolver.openInputStream(uri) ?: throw IOException("Cannot open recording")
                stream.use { input ->
                    target.outputStream().use { out ->
                        val buffer = ByteArray(65536)
                        var remaining = file.size + 1
                        while (remaining > 0 && !cancelled()) {
                            val count = input.read(buffer, 0, minOf(remaining, buffer.size.toLong()).toInt())
                            if (count < 0) break
                            out.write(buffer, 0, count)
                            remaining -= count
                        }
                    }
                }
            },
            cancelled = cancelled, onUploaded = onUploaded, send = send,
        )
    }

    fun pixelReady(prefs: SharedPreferences) = connectionProblem(prefs) == null &&
        prefs.contains("pixel_folder") && prefs.contains("pixel_excluded")

    fun pixelHold(prefs: SharedPreferences) =
        Hold(prefs.getBoolean("pixel_rejected", false), prefs.getLong("pixel_paused_until", 0))

    fun uploadPixel(context: Context, background: Boolean = false, cancelled: () -> Boolean = { false }): Boolean {
        if (!busy.compareAndSet(false, true)) return true
        activeJob = if (background) PIXEL_JOB_ID else 0
        sendingPixel = true
        val prefs = prefs(context)
        var accepted = false
        var retry = false
        val update = prefs.edit()
        try {
            val text = try {
                connectionProblem(prefs)?.let { error(it) }
                val settings = prefs.all
                if (background && (settings["pixel_auto"] != true || cancelled() ||
                    !pixelHold(prefs).allowsBackground(System.currentTimeMillis()))) return false
                val tree = Uri.parse(settings["pixel_folder"] as String)
                val excluded = checkNotNull(settings["pixel_excluded"] as? Set<*>) { "Choose which recordings to include." }
                val server = settings["url"] as String
                val secret = settings["token"] as String
                val key = "pixel_uploaded $server"
                var sent = uploaded(prefs, key)
                val result = inspectPixel(context, tree, listFolder(context, tree), excluded.map { it as String }.toSet(), sent,
                    cancelled, { file ->
                        sent += file
                        prefs.edit().putStringSet(key, sent.entries).commit()
                        accepted = true
                    }) { file, snapshot ->
                    upload(server + streamedPath(PIXEL_SOURCE, file.name), secret, "PUT", "application/octet-stream", file.size) { out ->
                        snapshot.inputStream().use { it.copyTo(out) }
                    }
                }
                retry = result.stop == Stop.Failed
                val hold = pixelHold(prefs).after(result.stop, System.currentTimeMillis())
                update.putBoolean("pixel_rejected", hold.rejected).putLong("pixel_paused_until", hold.pausedUntil)
                describe(result)
            } catch (e: SecurityException) {
                "Folder access lost. Pick Recordings again."
            } catch (e: Exception) {
                "Pixel upload failed: ${e.message}"
            }
            val label = if (background) "Background" else "Manual"
            val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date())
            // A folder choice made during a background pass clears the old report and disables sync.
            synchronized(prefs) {
                if (cancelled() || (background && !prefs.getBoolean("pixel_auto", false))) return false
                update.putString("pixel_report", "$label at $time\n$text").apply()
            }
            return retry
        } finally {
            activeJob = 0
            sendingPixel = false
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(accepted) }
        }
    }

    private val busy = AtomicBoolean(false)

    /** Called on the main thread after every pass, with whether it uploaded anything. */
    var onFinished: ((uploaded: Boolean) -> Unit)? = null

    val running get() = busy.get()

    /** The upload in flight, and the job it belongs to, or 0 for the screen's; see [stopBackground]. */
    @Volatile private var active: HttpURLConnection? = null
    @Volatile private var activeJob = 0

    /** Ends job [jobId]'s transfer at once; closing the connection also ends a blocked write. */
    fun stopBackground(jobId: Int) {
        if (activeJob == jobId) active?.disconnect()
    }

    fun prefs(context: Context): SharedPreferences = context.getSharedPreferences("companion", Context.MODE_PRIVATE)

    /** What is missing before a pass can run, or null. */
    fun problem(prefs: SharedPreferences): String? = connectionProblem(prefs)
        ?: if (prefs.getString("folder", null) == null) "Pick Cube's folder first." else null

    /** What is missing before the WhatsApp backup can be sent, or null. */
    fun whatsAppProblem(prefs: SharedPreferences): String? = connectionProblem(prefs)
        ?: if (prefs.getString("whatsapp_folder", null) == null) "Pick WhatsApp's backup folder first." else null

    private fun connectionProblem(prefs: SharedPreferences): String? {
        val server = prefs.getString("url", "")!!
        return when {
            origin(server) != server -> "Enter the Timeline address, like https://<node>.ts.net."
            prefs.getString("token", "")!!.isEmpty() -> "Enter the upload token."
            else -> null
        }
    }

    /** Whether the upload running is the WhatsApp backup's. */
    @Volatile var sendingBackup = false
        private set

    /** The last backup the service accepted at [server], as [backupKey], and when. */
    fun backupSentKey(server: String) = "whatsapp_sent $server"
    fun backupSentAtKey(server: String) = "whatsapp_sent_at $server"

    /** Uploads are remembered per address, so a different Timeline still gets every file. */
    fun uploadedKey(server: String) = "uploaded $server"

    fun uploaded(prefs: SharedPreferences, key: String = uploadedKey(prefs.getString("url", "")!!)) =
        UploadedList(prefs.getStringSet(key, emptySet())!!.toSet())

    fun hold(prefs: SharedPreferences) = Hold(prefs.getBoolean("rejected", false), prefs.getLong("paused_until", 0))

    fun scheduled(context: Context) = context.getSystemService(JobScheduler::class.java).getPendingJob(JOB_ID) != null

    fun whatsAppScheduled(context: Context) =
        context.getSystemService(JobScheduler::class.java).getPendingJob(WHATSAPP_JOB_ID) != null

    /**
     * Schedules the hourly check for a new WhatsApp backup, unless it already is. It waits for an
     * unmetered network, since a backup can be large, and skips a low battery.
     */
    fun scheduleWhatsApp(context: Context) {
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (scheduler.getPendingJob(WHATSAPP_JOB_ID) != null) return
        val job = JobInfo.Builder(WHATSAPP_JOB_ID, ComponentName(context, UploadJob::class.java))
            .setPeriodic(WHATSAPP_PERIOD_MILLIS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_UNMETERED)
            .setRequiresBatteryNotLow(true)
            .setPersisted(true)
            .build()
        scheduler.schedule(job)
    }

    /** Schedules whichever background work is set up; a force stop cancels it, and opening the app brings it back. */
    fun scheduleAll(context: Context) {
        val prefs = prefs(context)
        if (problem(prefs) == null && prefs.contains("report")) schedule(context)
        if (whatsAppProblem(prefs) == null) scheduleWhatsApp(context)
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (prefs.getBoolean("pixel_auto", false) && pixelReady(prefs)) schedule(context, PIXEL_JOB_ID)
        else scheduler.cancel(PIXEL_JOB_ID)
    }

    /** Schedules the periodic pass, unless it already is; it survives reboots. A refusal shows as not scheduled. */
    fun schedule(context: Context, id: Int = JOB_ID) {
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (scheduler.getPendingJob(id) != null) return
        val job = JobInfo.Builder(id, ComponentName(context, UploadJob::class.java))
            .setPeriodic(PERIOD_MILLIS)
            .setRequiredNetworkType(if (id == PIXEL_JOB_ID) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY)
            .setRequiresBatteryNotLow(id == PIXEL_JOB_ID)
            .setPersisted(true)
            .setBackoffCriteria(BACKOFF_MILLIS, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build()
        scheduler.schedule(job)
    }

    /**
     * Runs one pass on the calling thread. Returns true when it is worth trying again soon:
     * another pass was running, or the host could not be reached.
     */
    fun run(context: Context, label: String, background: Boolean = false, cancelled: () -> Boolean = { false }): Boolean {
        if (!busy.compareAndSet(false, true)) return true
        activeJob = if (background) JOB_ID else 0
        val prefs = prefs(context)
        var stop: Stop? = null
        var uploaded = false
        try {
            // Checked after taking the pass, so a manual pass that just set a hold counts.
            if (background && !hold(prefs).allowsBackground(System.currentTimeMillis())) return false
            val text = try {
                val result = pass(context, prefs, cancelled)
                stop = result.stop
                uploaded = result.results.any { it.outcome == Outcome.UPLOADED }
                val held = hold(prefs).after(result.stop, System.currentTimeMillis())
                prefs.edit().putBoolean("rejected", held.rejected).putLong("paused_until", held.pausedUntil).commit()
                describe(result)
            } catch (e: Exception) {
                stop = Stop.Failed
                "Upload failed: $e"
            }
            val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date())
            prefs.edit().putString("report", "$label pass at $time\n$text").commit()
        } finally {
            activeJob = 0
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(uploaded) }
        }
        return stop == Stop.Failed
    }

    private fun pass(context: Context, prefs: SharedPreferences, cancelled: () -> Boolean): PassReport {
        problem(prefs)?.let { error(it) }
        // One snapshot, so a settings change mid-pass cannot pair one address with another's token or history.
        val settings = prefs.all
        val server = settings["url"] as String
        val secret = settings["token"] as String
        val tree = Uri.parse(settings["folder"] as String)
        val key = uploadedKey(server)

        // The call log goes first, so a recording named after a contact finds its call.
        val idKey = "calls_id $server"
        val dateKey = "calls_date $server"
        val callResults = mutableListOf<FileResult>()
        if (context.checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED) {
            val cursor = CallCursor(prefs.getLong(idKey, 0), prefs.getLong(dateKey, 0))
            // A call log that can't be read is reported; recordings still go.
            val calls = try {
                readCalls(context, cursor)
            } catch (e: Exception) {
                callResults += FileResult("Call log", Outcome.ERROR, "couldn't read it: $e")
                null
            }
            if (calls != null) {
                val (results, stop) = sendCallLog(
                    calls = calls,
                    cursor = cursor,
                    now = System.currentTimeMillis(),
                    send = { name, file -> post(server, secret, CALLS_SOURCE, name, file.size.toLong()) { it.write(file) } },
                    cancelled = cancelled,
                    onSent = { prefs.edit().putLong(idKey, it.id).putLong(dateKey, it.date).commit() },
                )
                if (stop != null) return PassReport(results, 0, stop)
                callResults += results
            }
        } else if (prefs.getBoolean("asked_call_log", false)) {
            callResults += FileResult("Call log", Outcome.ERROR, "not allowed; only recordings were sent")
        }

        val recordings = runPass(
            list = { listFolder(context, tree) },
            pause = { Thread.sleep(SECOND_LOOK_MILLIS) },
            now = System::currentTimeMillis,
            uploaded = uploaded(prefs, key),
            send = { file -> sendRecording(context, server, secret, tree, file) },
            onUploaded = { file -> prefs.edit().putStringSet(key, (uploaded(prefs, key) + file).entries).commit() },
            cancelled = cancelled,
        )
        return recordings.copy(results = callResults + recordings.results)
    }

    /**
     * Sends WhatsApp's backup on the calling thread, unless another upload is running or the
     * service already has this one. The outcome is saved as `whatsapp_report`. A [background]
     * check waits out the token's rate limit, and stops before sending once [cancelled]. Returns
     * false when another upload was running, so nothing was checked.
     */
    fun uploadWhatsApp(context: Context, background: Boolean = false, cancelled: () -> Boolean = { false }): Boolean {
        if (!busy.compareAndSet(false, true)) return false
        sendingBackup = true
        activeJob = if (background) WHATSAPP_JOB_ID else 0
        val prefs = prefs(context)
        var uploaded = false
        try {
            // A refusal seen by a recordings pass may be about recordings alone, so only the limit counts.
            if (background && hold(prefs).pausedUntil > System.currentTimeMillis()) return true
            val text = try {
                whatsAppProblem(prefs)?.let { error(it) }
                sendBackup(context, prefs, cancelled).also { uploaded = it.second }.first
            } catch (e: Exception) {
                when (e) {
                    is BackupChanged -> "Upload failed: ${e.message}"
                    is SocketException, is SocketTimeoutException, is UnknownHostException ->
                        "Couldn't reach Timeline; is Tailscale connected? ($e)"
                    else -> "Upload failed: $e"
                }
            }
            val label = if (background) "Automatic check" else "Upload"
            prefs.edit().putString("whatsapp_report", "${stamp()} ($label): $text").commit()
        } finally {
            activeJob = 0
            sendingBackup = false
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(uploaded) }
        }
        return true
    }

    private fun stamp() = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date())

    /** The report line, and whether the service accepted a new backup. */
    private fun sendBackup(context: Context, prefs: SharedPreferences, cancelled: () -> Boolean): Pair<String, Boolean> {
        val settings = prefs.all
        val server = settings["url"] as String
        val secret = settings["token"] as String
        val tree = Uri.parse(settings["whatsapp_folder"] as String)
        if (context.contentResolver.persistedUriPermissions.none { it.uri == tree && it.isReadPermission }) {
            return "Timeline Companion can no longer read WhatsApp's folder; tap Pick WhatsApp folder." to false
        }
        val backup = listFolder(context, tree).find { it.name == WHATSAPP_BACKUP } ?: return "No $WHATSAPP_BACKUP in the picked folder; pick WhatsApp's Databases folder." to false
        // The upload's name and the already-received check both come from the size and time.
        if (backup.size < 0 || backup.lastModified <= 0) return "The picked folder doesn't report the backup's size and time." to false
        val times = backupTimes(prefs.getString("whatsapp_times", "")!!, backup.lastModified)
        prefs.edit().putString("whatsapp_times", times.joinToString(",")).putLong("whatsapp_checked_at", System.currentTimeMillis()).commit()
        if (prefs.getString(backupSentKey(server), null) == backupKey(backup)) return "No new backup since the last one Timeline received." to false
        if (backup.size > MAX_WHATSAPP_BYTES) return "Backup is too large to send (${sizeLabel(backup.size)})." to false
        if (cancelled()) return "Android stopped the check before it sent the new backup; the next check sends it." to false
        val document = DocumentsContract.buildDocumentUriUsingTree(tree, backup.id)
        // Replaced when the upload ends; if Android stops the app first, this is what the screen shows.
        prefs.edit().putString("whatsapp_report", "${stamp()}: Upload started but didn't finish; the next check tries again.").commit()
        val response = upload(server + streamedPath(WHATSAPP_SOURCE, backupName(backup.lastModified)), secret, "PUT",
            "application/octet-stream", backup.size) { out ->
            context.contentResolver.openInputStream(document)!!.use { copyBackup(it, out, backup.size) }
        }
        val (outcome, stop) = judge(response)
        if (stop is Stop.RateLimited) {
            // The limit is the token's, so background passes wait for it too.
            prefs.edit().putLong("paused_until", hold(prefs).after(stop, System.currentTimeMillis()).pausedUntil).commit()
        }
        if (outcome != Outcome.UPLOADED) {
            val why = when {
                SCOPE_REFUSAL.containsMatchIn(response.body) -> "the token can't upload to $WHATSAPP_SOURCE"
                stop == Stop.Rejected -> "Timeline refused the upload token (HTTP ${response.code}); paste a new one"
                else -> detail(response)
            }
            return "Backup not uploaded: $why." to false
        }
        prefs.edit().putString(backupSentKey(server), backupKey(backup)).putLong(backupSentAtKey(server), System.currentTimeMillis()).commit()
        val written = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(backup.lastModified))
        return "Backup uploaded (${sizeLabel(backup.size)}, written $written)." to true
    }

    private fun readCalls(context: Context, cursor: CallCursor): List<Call> {
        val columns = arrayOf(Calls._ID, Calls.NUMBER, Calls.DATE, Calls.DURATION, Calls.TYPE, Calls.CACHED_NAME)
        val calls = mutableListOf<Call>()
        val selection = "${Calls._ID} > ? OR ${Calls.DATE} > ?"
        val args = arrayOf(cursor.id.toString(), (cursor.date - CALLS_OVERLAP_MILLIS).toString())
        context.contentResolver.query(Calls.CONTENT_URI, columns, selection, args, "${Calls.DATE} ASC")?.use { c ->
            while (c.moveToNext()) {
                calls += Call(c.getLong(0), c.getString(1) ?: "", c.getLong(2), c.getLong(3), c.getInt(4), c.getString(5))
            }
        } ?: error("Cannot read the call log")
        return calls
    }

    fun whoami(server: String, secret: String): Response {
        val connection = URL("$server/api/upload/whoami").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 10_000
            connection.setRequestProperty("Authorization", "Bearer $secret")
            return read(connection)
        } finally {
            connection.disconnect()
        }
    }

    private fun read(connection: HttpURLConnection, streamed: Boolean = false): Response {
        val code = connection.responseCode
        val stream = if (code < 400) connection.inputStream else connection.errorStream
        val text = stream?.bufferedReader()?.use { it.readText() } ?: ""
        return Response(code, text, connection.getHeaderField("Retry-After"), streamed)
    }

    private fun describe(result: PassReport): String {
        if (result.results.isEmpty()) return "Nothing new to upload."
        val lines = result.results.map { r ->
            "${r.name}: ${r.outcome.label}" + if (r.detail.isEmpty()) "" else " (${r.detail})"
        }
        val stopped = if (result.notTried > 0) listOf("Stopped; ${result.notTried} not tried.") else emptyList()
        return (lines + stopped).joinToString("\n")
    }

    private fun listFolder(context: Context, tree: Uri): List<Recording> {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_MIME_TYPE)
        val files = mutableListOf<Recording>()
        context.contentResolver.query(children, columns, null, null, null)?.use { c ->
            while (c.moveToNext()) {
                if (c.getString(4) == Document.MIME_TYPE_DIR) continue
                // A provider may not know a size or time; -1 and 0 are never settled.
                val size = if (c.isNull(2)) -1 else c.getLong(2)
                val modified = if (c.isNull(3)) 0 else c.getLong(3)
                files += Recording(c.getString(0), c.getString(1), size, modified)
            }
        } ?: error("Cannot read the picked folder; pick it again.")
        return files
    }

    private fun sendRecording(context: Context, server: String, secret: String, tree: Uri, file: Recording): Response {
        val document = DocumentsContract.buildDocumentUriUsingTree(tree, file.id)
        // Fixed-length streaming throws if the file no longer has the size it was settled at.
        val copy = { out: OutputStream -> context.contentResolver.openInputStream(document)!!.use { it.copyTo(out); Unit } }
        if (!streamed(file)) return post(server, secret, SOURCE, file.name, file.size, copy)
        return upload(server + streamedPath(SOURCE, file.name), secret, "PUT", "application/octet-stream", file.size, copy)
    }

    private fun post(server: String, secret: String, source: String, name: String, size: Long, write: (OutputStream) -> Unit): Response {
        val body = Multipart(source, name)
        return upload("$server/api/inbox/upload", secret, "POST", body.contentType, body.length(size)) { out ->
            out.write(body.head)
            write(out)
            out.write(body.tail)
        }
    }

    private fun upload(url: String, secret: String, method: String, type: String, length: Long, write: (OutputStream) -> Unit): Response {
        val connection = URL(url).openConnection() as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.doOutput = true
            connection.setRequestProperty("Authorization", "Bearer $secret")
            connection.setRequestProperty("Content-Type", type)
            connection.setFixedLengthStreamingMode(length)
            active = connection
            try {
                connection.outputStream.use(write)
            } catch (e: IOException) {
                // A service can answer and close before taking the whole body, as an older one does a PUT.
                return runCatching { read(connection, method == "PUT") }.getOrElse { throw e }
            }
            return read(connection, method == "PUT")
        } finally {
            active = null
            connection.disconnect()
        }
    }
}
