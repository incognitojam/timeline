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
import java.net.URL
import java.text.DateFormat
import java.util.Date
import java.util.concurrent.atomic.AtomicBoolean

private const val SECOND_LOOK_MILLIS = 3000L
private const val JOB_ID = 1
private const val PERIOD_MILLIS = 15 * 60 * 1000L
private const val BACKOFF_MILLIS = 5 * 60 * 1000L

/** Runs passes from the saved settings, for the screen and the background job alike, one at a time. */
object Uploader {
    private val busy = AtomicBoolean(false)

    /** Called on the main thread after every pass, with whether it uploaded anything. */
    var onFinished: ((uploaded: Boolean) -> Unit)? = null

    val running get() = busy.get()

    /** The upload in flight, and whether it belongs to a background pass; see [stopBackground]. */
    @Volatile private var active: HttpURLConnection? = null
    @Volatile private var inBackground = false

    /** Ends a background pass's transfer at once; closing the connection also ends a blocked write. */
    fun stopBackground() {
        if (inBackground) active?.disconnect()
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

    /** Schedules the periodic pass, unless it already is; it survives reboots. A refusal shows as not scheduled. */
    fun schedule(context: Context) {
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (scheduler.getPendingJob(JOB_ID) != null) return
        val job = JobInfo.Builder(JOB_ID, ComponentName(context, UploadJob::class.java))
            .setPeriodic(PERIOD_MILLIS)
            .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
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
        inBackground = background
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
            inBackground = false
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
     * service already has this one. The outcome is saved as `whatsapp_report`.
     */
    fun uploadWhatsApp(context: Context) {
        if (!busy.compareAndSet(false, true)) return
        sendingBackup = true
        val prefs = prefs(context)
        var uploaded = false
        val stamp = { DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date()) }
        // Replaced when the upload ends; if Android stops the app first, this is what the screen shows.
        prefs.edit().putString("whatsapp_report", "${stamp()}: Upload started but didn't finish; tap Upload WhatsApp backup again.").commit()
        try {
            val text = try {
                whatsAppProblem(prefs)?.let { error(it) }
                sendBackup(context, prefs).also { uploaded = it.second }.first
            } catch (e: Exception) {
                "Upload failed: " + (if (e is BackupChanged) e.message else e.toString())
            }
            prefs.edit().putString("whatsapp_report", "${stamp()}: $text").commit()
        } finally {
            sendingBackup = false
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(uploaded) }
        }
    }

    /** The report line, and whether the service accepted a new backup. */
    private fun sendBackup(context: Context, prefs: SharedPreferences): Pair<String, Boolean> {
        val settings = prefs.all
        val server = settings["url"] as String
        val secret = settings["token"] as String
        val tree = Uri.parse(settings["whatsapp_folder"] as String)
        fun find() = listFolder(context, tree).find { it.name == WHATSAPP_BACKUP }
        val first = find() ?: return "No $WHATSAPP_BACKUP in the picked folder; pick WhatsApp's Databases folder." to false
        if (prefs.getString(backupSentKey(server), null) == backupKey(first)) return "No new backup since the last one Timeline received." to false
        Thread.sleep(SECOND_LOOK_MILLIS)
        val second = find()
        val now = System.currentTimeMillis()
        if (second == null || !settled(first, second, now)) return "WhatsApp changed its backup in the last two minutes; tap again in a few minutes." to false
        if (second.size > MAX_WHATSAPP_BYTES) return "Backup is too large to send (${sizeLabel(second.size)})." to false
        val document = DocumentsContract.buildDocumentUriUsingTree(tree, second.id)
        val response = upload(server + streamedPath(WHATSAPP_SOURCE, backupName(second.lastModified)), secret, "PUT",
            "application/octet-stream", second.size) { out ->
            context.contentResolver.openInputStream(document)!!.use { copyBackup(it, out, second.size) }
        }
        if (judge(response).first != Outcome.UPLOADED) {
            val why = if (SCOPE_REFUSAL.containsMatchIn(response.body)) "the token can't upload to $WHATSAPP_SOURCE" else detail(response)
            return "Backup not uploaded: $why." to false
        }
        prefs.edit().putString(backupSentKey(server), backupKey(second)).putLong(backupSentAtKey(server), now).commit()
        val written = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(second.lastModified))
        return "Backup uploaded (${sizeLabel(second.size)}, written $written)." to true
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
