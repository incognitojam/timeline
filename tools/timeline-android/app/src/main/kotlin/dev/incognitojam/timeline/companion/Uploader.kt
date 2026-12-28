package dev.incognitojam.timeline.companion

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.SharedPreferences
import android.content.pm.PackageManager
import android.Manifest
import android.provider.CallLog.Calls
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.Uri
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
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
const val JOB_ID = 1
private const val PERIOD_MILLIS = 15 * 60 * 1000L
private const val BACKOFF_MILLIS = 5 * 60 * 1000L
const val PIXEL_JOB_ID = 3
const val WHATSAPP_JOB_ID = 2
const val WHATSAPP_NOTICE_JOB_ID = 4

/** Marks a [CALL_PASS_JOB_ID] job as its call's last; see [afterPass]. */
const val EXTRA_TRY = "extra_try"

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

    private fun connectionProblem(prefs: SharedPreferences) = connectionProblem(prefs.all)

    private fun connectionProblem(settings: Map<String, *>): String? {
        val server = settings["url"] as? String ?: ""
        return when {
            origin(server) != server -> "Enter the Timeline address, like https://<node>.ts.net."
            (settings["token"] as? String).isNullOrEmpty() -> "Enter the upload token."
            else -> null
        }
    }

    /** Whether the upload running is the WhatsApp backup's. */
    @Volatile var sendingBackup = false
        private set

    /** The last backup the service accepted at [server], as [backupKey], and when. */
    fun backupSentKey(server: String) = "whatsapp_sent $server"
    fun backupSentAtKey(server: String) = "whatsapp_sent_at $server"
    private fun backupRetryKey(server: String) = "whatsapp_retry_after $server"

    fun backupPendingKey(server: String) = "whatsapp_pending $server"
    fun backupImportedKey(server: String) = "whatsapp_imported_at $server"

    /** Uploads are remembered per address, so a different Timeline still gets every file. */
    fun uploadedKey(server: String) = "uploaded $server"

    fun uploaded(prefs: SharedPreferences, key: String = uploadedKey(prefs.getString("url", "")!!)) =
        UploadedList(prefs.getStringSet(key, emptySet())!!.toSet())

    fun hold(prefs: SharedPreferences) = Hold(prefs.getBoolean("rejected", false), prefs.getLong("paused_until", 0))

    fun scheduled(context: Context, id: Int = JOB_ID) =
        context.getSystemService(JobScheduler::class.java).getPendingJob(id) != null

    /** Schedules whichever background work is set up; a force stop cancels it, and opening the app brings it back. */
    fun scheduleAll(context: Context) {
        val prefs = prefs(context)
        if (problem(prefs) == null && prefs.contains("report")) scheduleUploads(context)
        if (whatsAppProblem(prefs) == null) schedule(context, WHATSAPP_JOB_ID)
        val scheduler = context.getSystemService(JobScheduler::class.java)
        if (prefs.getBoolean("pixel_auto", false) && pixelReady(prefs)) schedule(context, PIXEL_JOB_ID)
        else scheduler.cancel(PIXEL_JOB_ID)
    }

    private fun callLogAllowed(context: Context) =
        context.checkSelfPermission(Manifest.permission.READ_CALL_LOG) == PackageManager.PERMISSION_GRANTED

    fun watchesCallLog(context: Context) = problem(prefs(context)) == null && callLogAllowed(context)

    /** Schedules the periodic pass and, if the app may read the call log, the watch that brings a pass forward. */
    fun scheduleUploads(context: Context) {
        schedule(context)
        if (watchesCallLog(context)) schedule(context, CALL_LOG_JOB_ID)
        else context.getSystemService(JobScheduler::class.java).cancel(CALL_LOG_JOB_ID)
    }

    /**
     * Keep an existing job, including one already uploading, unless told to [replace] it. Only
     * periodic checks survive reboots. Returns false if Android declined.
     */
    fun schedule(context: Context, id: Int = JOB_ID, replace: Boolean = false, extraTry: Boolean = false): Boolean {
        val scheduler = context.getSystemService(JobScheduler::class.java)
        // Replace the persisted hourly WhatsApp job on upgrade, without resetting retry delays on every open.
        val pending = scheduler.getPendingJob(id)
        if (!replace && pending != null && (id != WHATSAPP_JOB_ID || pending.intervalMillis == PERIOD_MILLIS)) return true
        val job = JobInfo.Builder(id, ComponentName(context, UploadJob::class.java))
            .apply {
                when (id) {
                    WHATSAPP_NOTICE_JOB_ID -> setMinimumLatency(20_000L)
                    CALL_PASS_JOB_ID -> if (extraTry) setMinimumLatency(CALL_PASS_DELAY_MILLIS)
                        .setExtras(PersistableBundle().apply { putBoolean(EXTRA_TRY, true) })
                    CALL_LOG_JOB_ID -> addTriggerContentUri(
                        JobInfo.TriggerContentUri(Calls.CONTENT_URI, JobInfo.TriggerContentUri.FLAG_NOTIFY_FOR_DESCENDANTS))
                        .setTriggerContentUpdateDelay(CALL_LOG_QUIET_MILLIS)
                        .setTriggerContentMaxDelay(CALL_LOG_MAX_WAIT_MILLIS)
                    else -> setPeriodic(PERIOD_MILLIS).setPersisted(true)
                }
            }
            .setRequiredNetworkType(when (id) {
                PIXEL_JOB_ID -> JobInfo.NETWORK_TYPE_UNMETERED
                CALL_LOG_JOB_ID -> JobInfo.NETWORK_TYPE_NONE
                else -> JobInfo.NETWORK_TYPE_ANY
            })
            .setRequiresBatteryNotLow(id != JOB_ID && id != CALL_LOG_JOB_ID && id != CALL_PASS_JOB_ID)
            .setBackoffCriteria(BACKOFF_MILLIS, JobInfo.BACKOFF_POLICY_EXPONENTIAL)
            .build()
        val accepted = scheduler.schedule(job) != JobScheduler.RESULT_FAILURE
        if (!accepted) android.util.Log.w("Timeline", "Android declined to schedule upload job $id")
        return accepted
    }

    /**
     * Runs one pass on the calling thread, for background job [jobId] or, with 0, for the screen.
     * A pass held back by a refusal or rate limit is done; the hold decides when passes resume.
     */
    fun run(context: Context, label: String, jobId: Int = 0, cancelled: () -> Boolean = { false }): PassEnd {
        if (!busy.compareAndSet(false, true)) return PassEnd.RETRY
        activeJob = jobId
        val background = jobId != 0
        val prefs = prefs(context)
        var stop: Stop? = null
        var end = PassEnd.DONE
        var uploaded = false
        try {
            // Checked after taking the pass, so a manual pass that just set a hold counts.
            if (background && !hold(prefs).allowsBackground(System.currentTimeMillis())) return PassEnd.DONE
            val settings = prefs.all
            val text = try {
                val result = pass(context, prefs, settings, cancelled)
                stop = result.stop
                end = passEnd(result)
                uploaded = result.results.any { it.outcome == Outcome.UPLOADED }
                val held = hold(prefs).after(result.stop, System.currentTimeMillis())
                prefs.edit().putBoolean("rejected", held.rejected).putLong("paused_until", held.pausedUntil).commit()
                describe(result)
            } catch (e: Exception) {
                end = PassEnd.RETRY
                "Upload failed: $e"
            }
            val time = DateFormat.getTimeInstance(DateFormat.SHORT).format(Date())
            prefs.edit().putString("report", "$label pass at $time\n$text").commit()
            if (!background && settings.containsKey("whatsapp_folder") && stop !is Stop.RateLimited) {
                val backup = checkBackup(context, prefs, settings, BackupCheck.COMBINED, cancelled)
                uploaded = uploaded || backup.uploaded
            }
        } finally {
            activeJob = 0
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(uploaded) }
        }
        return end
    }

    private fun pass(context: Context, prefs: SharedPreferences, settings: Map<String, *>, cancelled: () -> Boolean): PassReport {
        connectionProblem(settings)?.let { error(it) }
        val server = settings["url"] as String
        val secret = settings["token"] as String
        val tree = Uri.parse(settings["folder"] as String)
        val key = uploadedKey(server)

        // The call log goes first, so a recording named after a contact finds its call.
        val idKey = "calls_id $server"
        val dateKey = "calls_date $server"
        val callResults = mutableListOf<FileResult>()
        if (callLogAllowed(context)) {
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

    /** Like the other jobs, return true only when Android should retry with backoff. */
    fun uploadWhatsApp(context: Context, check: BackupCheck, cancelled: () -> Boolean = { false }): Boolean {
        if (!busy.compareAndSet(false, true)) return true
        val prefs = prefs(context)
        activeJob = check.jobId
        var uploaded = false
        try {
            if (check == BackupCheck.NOTIFICATION && !backupNoticesAllowed(context)) return false
            val settings = prefs.all
            // Android backs off each job separately. A second automatic check must not immediately retry the first.
            if (check.jobId != 0) {
                val server = settings["url"] as? String ?: ""
                val until = maxOf(hold(prefs).pausedUntil, prefs.getLong(backupRetryKey(server), 0))
                if (until > System.currentTimeMillis()) return false
            }
            val result = checkBackup(context, prefs, settings, check, cancelled)
            uploaded = result.uploaded
            return result.retry
        } finally {
            activeJob = 0
            busy.set(false)
            Handler(Looper.getMainLooper()).post { onFinished?.invoke(uploaded) }
        }
    }

    private fun checkBackup(
        context: Context, prefs: SharedPreferences, settings: Map<String, *>, check: BackupCheck, cancelled: () -> Boolean,
    ): BackupResult {
        val server = settings["url"] as? String ?: ""
        sendingBackup = true
        try {
            val result = try {
                connectionProblem(settings)?.let { error(it) }
                sendBackup(context, prefs, settings, check, cancelled)
            } catch (e: Exception) {
                when (e) {
                    is BackupChanged -> BackupResult("Upload failed: ${e.message}")
                    is SocketException, is SocketTimeoutException, is UnknownHostException ->
                        BackupResult("Couldn't reach Timeline. Check Tailscale and the host.", retry = true)
                    else -> BackupResult("Upload failed: $e", retry = e is IOException)
                }
            }
            val update = prefs.edit()
            if (result.retry && check.jobId != 0) {
                update.putLong(backupRetryKey(server), System.currentTimeMillis() + BACKOFF_MILLIS)
            }
            update.putString("whatsapp_report $server", "${stamp()} (${check.label}): ${result.message}").commit()
            return result
        } finally {
            sendingBackup = false
        }
    }

    private fun stamp() = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date())

    private fun sendBackup(
        context: Context, prefs: SharedPreferences, settings: Map<String, *>, check: BackupCheck, cancelled: () -> Boolean,
    ): BackupResult {
        val server = settings["url"] as String
        val secret = settings["token"] as String
        val tree = Uri.parse(settings["whatsapp_folder"] as String)
        if (context.contentResolver.persistedUriPermissions.none { it.uri == tree && it.isReadPermission }) {
            return BackupResult("Timeline Companion can no longer read WhatsApp's folder; tap Pick WhatsApp folder.")
        }
        val backup = listFolder(context, tree).find { it.name == WHATSAPP_BACKUP } ?: return BackupResult("No $WHATSAPP_BACKUP in the picked folder; pick WhatsApp's Databases folder.")
        // The upload's name and the already-received check both come from the size and time.
        if (backup.size < 0 || backup.lastModified <= 0) return BackupResult("The picked folder doesn't report the backup's size and time.")
        val times = backupTimes(prefs.getString("whatsapp_times", "")!!, backup.lastModified)
        prefs.edit().putString("whatsapp_times", times.joinToString(",")).putLong("whatsapp_checked_at", System.currentTimeMillis()).commit()
        val sent = prefs.getString(backupSentKey(server), null)
        // Older uploads only recorded size and write time. Hash the matching local file once, without sending it again.
        if (sent == backupKey(backup) && !prefs.contains(backupPendingKey(server)) &&
            !prefs.contains(backupImportedKey(server)) && !cancelled()) {
            val uri = DocumentsContract.buildDocumentUriUsingTree(tree, backup.id)
            val hash = context.contentResolver.openInputStream(uri)!!.use { copyBackup(it, OutputStream.nullOutputStream(), backup.size) }
            prefs.edit().putString(backupPendingKey(server), hash).commit()
        }
        backupSkipReason(backup, sent)?.let { return BackupResult(it) }
        // Pin large uploads to the network we checked, even if the default changes before connect.
        val network = if (requiresUnmetered(check, backup.size)) {
            val connectivity = context.getSystemService(ConnectivityManager::class.java)
            val active = connectivity.activeNetwork
            if (active == null || connectivity.getNetworkCapabilities(active)
                    ?.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED) != true) {
                return BackupResult("Over $METERED_BACKUP_MIB MiB. Waiting for an unmetered network. Tap Upload WhatsApp backup to send it now.")
            }
            active
        } else null
        if (cancelled()) return BackupResult("Android stopped the check before it sent the new backup; the next check sends it.")
        val document = DocumentsContract.buildDocumentUriUsingTree(tree, backup.id)
        // Replaced when the upload ends; if Android stops the app first, this is what the screen shows.
        prefs.edit().putString("whatsapp_report $server", "${stamp()}: Upload started but didn't finish; the next check tries again.").commit()
        var digest: String? = null
        val response = upload(server + streamedPath(WHATSAPP_SOURCE, backupName(backup.lastModified)), secret, "PUT",
            "application/octet-stream", backup.size, network) { out ->
            digest = context.contentResolver.openInputStream(document)!!.use { copyBackup(it, out, backup.size) }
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
            return BackupResult("Backup not uploaded: $why.", retry = response.code == 408 || (response.code in 500..599 && response.code != 507))
        }
        val receipt = digest ?: return BackupResult("Upload did not finish. The next check will try again.", retry = true)
        synchronized(prefs) {
            prefs.edit().putString(backupSentKey(server), backupKey(backup))
                .remove(backupRetryKey(server))
                .putLong(backupSentAtKey(server), System.currentTimeMillis())
                .putString(backupPendingKey(server), receipt).commit()
        }
        val written = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT).format(Date(backup.lastModified))
        return BackupResult("Backup uploaded (${sizeLabel(backup.size)}, written $written).", uploaded = true)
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

    fun whoami(server: String, secret: String, pending: String?): Response {
        val connection = URL("$server/api/upload/whoami").openConnection() as HttpURLConnection
        try {
            connection.connectTimeout = 10_000
            connection.readTimeout = 10_000
            connection.authorize(secret)
            connection.instanceFollowRedirects = false
            if (pending != null) connection.setRequestProperty("X-Timeline-WhatsApp-SHA256", pending)
            return read(connection)
        } finally {
            connection.disconnect()
        }
    }

    private fun HttpURLConnection.authorize(secret: String) {
        setRequestProperty("Authorization", "Bearer $secret")
        if (!BuildConfig.DEBUG) setRequestProperty("X-Timeline-Companion-Build", BuildConfig.VERSION_CODE.toString())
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
        return upload(server + streamedPath(SOURCE, file.name), secret, "PUT", "application/octet-stream", file.size, write = copy)
    }

    private fun post(server: String, secret: String, source: String, name: String, size: Long, write: (OutputStream) -> Unit): Response {
        val body = Multipart(source, name)
        return upload("$server/api/inbox/upload", secret, "POST", body.contentType, body.length(size)) { out ->
            out.write(body.head)
            write(out)
            out.write(body.tail)
        }
    }

    private fun upload(url: String, secret: String, method: String, type: String, length: Long,
                       network: Network? = null, write: (OutputStream) -> Unit): Response {
        val target = URL(url)
        val connection = (network?.openConnection(target) ?: target.openConnection()) as HttpURLConnection
        try {
            connection.requestMethod = method
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.doOutput = true
            connection.authorize(secret)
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
