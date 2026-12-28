package dev.incognitojam.timeline.companion

import android.app.job.JobScheduler
import android.app.Activity
import android.Manifest
import android.app.AlertDialog
import android.content.ClipboardManager
import android.content.pm.PackageManager
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.text.InputType
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.text.DateFormat
import java.util.Date

private const val PICK_FOLDER = 1
private const val ASK_CALL_LOG = 2
private const val PICK_PIXEL = 4
private const val PICK_WHATSAPP = 3

/** WhatsApp's backup folder on shared storage, where the picker opens. */
private val WHATSAPP_DATABASES: Uri = DocumentsContract.buildDocumentUri(
    "com.android.externalstorage.documents", "primary:Android/media/com.whatsapp/WhatsApp/Databases")

class MainActivity : Activity() {
    private val prefs by lazy { Uploader.prefs(this) }
    private lateinit var connection: TextView
    private lateinit var url: EditText
    private lateinit var token: TextView
    private lateinit var pixel: TextView
    private lateinit var pickPixel: Button
    private lateinit var autoPixel: CheckBox
    private lateinit var sendPixel: Button
    private var scanning = false
    private lateinit var folder: TextView
    private lateinit var pick: Button
    private lateinit var upload: Button
    private lateinit var report: TextView
    private lateinit var background: TextView
    private lateinit var history: TextView
    private lateinit var whatsAppFolder: TextView
    private lateinit var pickWhatsApp: Button
    private lateinit var uploadWhatsApp: Button
    private lateinit var whatsAppStatus: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun <T : android.view.View> add(view: T) = view.also { column.addView(it, MATCH_PARENT, -2) }

        connection = add(TextView(this).apply { setPadding(0, 0, 0, pad) })
        add(TextView(this).apply { text = "Timeline address" })
        url = add(EditText(this).apply {
            hint = "https://<node>.ts.net"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.getString("url", ""))
        })
        token = add(TextView(this))
        val tokenButtons = add(LinearLayout(this))
        for ((label, action) in listOf("Paste token" to ::pasteToken, "Edit token" to ::editToken)) {
            tokenButtons.addView(Button(this).apply { text = label; setOnClickListener { action() } },
                LinearLayout.LayoutParams(0, -2, 1f))
        }
        folder = add(TextView(this))
        pick = add(Button(this).apply {
            text = "Pick Cube folder"
            setOnClickListener {
                startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER)
            }
        })
        upload = add(Button(this).apply { text = "Upload now"; setOnClickListener { uploadNow() } })
        background = add(TextView(this).apply { setPadding(0, 0, 0, pad / 2) })
        report = add(TextView(this).apply { setTextIsSelectable(true) })
        whatsAppFolder = add(TextView(this).apply { setPadding(0, pad, 0, 0) })
        pickWhatsApp = add(Button(this).apply {
            text = "Pick WhatsApp folder"
            setOnClickListener {
                val pick = Intent(Intent.ACTION_OPEN_DOCUMENT_TREE).putExtra(DocumentsContract.EXTRA_INITIAL_URI, WHATSAPP_DATABASES)
                startActivityForResult(pick, PICK_WHATSAPP)
            }
        })
        uploadWhatsApp = add(Button(this).apply { text = "Upload WhatsApp backup"; setOnClickListener { uploadBackup() } })
        whatsAppStatus = add(TextView(this).apply { setTextIsSelectable(true) })
        pixel = add(TextView(this).apply { setPadding(0, pad, 0, 0) })
        pickPixel = add(Button(this).apply {
            text = "Pick Pixel Recorder folder"
            setOnClickListener {
                val root = DocumentsContract.buildDocumentUri("com.android.externalstorage.documents", "primary:Recordings")
                startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE)
                    .putExtra(DocumentsContract.EXTRA_INITIAL_URI, root), PICK_PIXEL)
            }
        })
        sendPixel = add(Button(this).apply {
            text = "Upload Pixel recordings"
            setOnClickListener {
                saveSettings()
                val app = applicationContext
                Thread { Uploader.uploadPixel(app) }.start()
                pixel.text = "Uploading Pixel recordings…"
                disableTransfers()
            }
        })
        autoPixel = add(CheckBox(this).apply {
            text = "Sync Pixel recordings automatically"
            setOnClickListener {
                saveSettings()
                prefs.edit().putBoolean("pixel_auto", isChecked).apply()
                Uploader.scheduleAll(this@MainActivity)
                showState()
            }
        })
        history = add(TextView(this).apply { setPadding(0, pad, 0, 0) })

        val scroll = ScrollView(this).apply { addView(column) }
        scroll.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
            view.setPadding(pad + bars.left, pad + bars.top, pad + bars.right, pad + bars.bottom)
            insets
        }
        setContentView(scroll)
        // A confirmation still open when the screen was recreated is offered again.
        val link = if (savedInstanceState == null) intent.dataString else savedInstanceState.getString("pendingLink")
        link?.let(::offerSetupLink)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        intent.dataString?.let(::offerSetupLink)
    }

    override fun onSaveInstanceState(outState: Bundle) {
        super.onSaveInstanceState(outState)
        outState.putString("pendingLink", pendingLink)
    }

    override fun onDestroy() {
        super.onDestroy()
        confirm?.dismiss()
    }

    private var pendingLink: String? = null
    private var confirm: AlertDialog? = null

    /** Fills in the address and token from a setup link, once the owner confirms; any app can send one. */
    private fun offerSetupLink(link: String) {
        val (server, secret) = parseSetupLink(link) ?: return
        confirm?.dismiss()
        pendingLink = link
        confirm = AlertDialog.Builder(this)
            .setTitle("Use this Timeline?")
            .setMessage("Recordings, the call log and the WhatsApp backup will be uploaded to ${Uri.parse(server).authority}, with the token from this link.")
            .setPositiveButton("Use") { _, _ ->
                url.setText(server)
                saveToken(secret)
            }
            .setNegativeButton("Cancel", null)
            .setOnDismissListener { pendingLink = null }
            .show()
    }

    /**
     * Asks the service who the token belongs to. Each check counts toward the token's hourly
     * limit, so a check in flight or a success is reused for the same settings for a few
     * minutes; a failure is checked again, in case the owner fixed it. Only the newest is shown.
     */
    private fun checkConnection(attempt: Int = 0) {
        val server = prefs.getString("url", "")!!
        val secret = prefs.getString("token", "")!!
        if (origin(server) != server || secret.isEmpty()) {
            connection.text = "Enter the Timeline address and upload token."
            return
        }
        val pending = prefs.getString(Uploader.backupPendingKey(server), null)
        val settings = Triple(server, secret.hashCode(), pending)
        val last = lastCheck
        if (last != null && last.settings == settings && (!last.done || (last.connected && pending == null)) &&
            System.currentTimeMillis() - last.at < RECHECK_MILLIS) {
            connection.text = last.status
            return
        }
        val check = Check(settings, System.currentTimeMillis(), "Checking the connection…").also { lastCheck = it }
        connection.text = check.status
        val host = Uri.parse(server).authority ?: server
        Thread {
            var connected = false
            val status = try {
                val reply = Uploader.whoami(server, secret, pending)
                val imported = confirmedImport(reply)
                if (pending != null && imported != null) {
                    synchronized(prefs) {
                        if (prefs.getString(Uploader.backupPendingKey(server), null) == pending) {
                            prefs.edit().remove(Uploader.backupPendingKey(server))
                                .putLong(Uploader.backupImportedKey(server), imported).apply()
                        }
                    }
                }
                connected = reply.code == 200
                connectionStatus(host, reply, null)
            } catch (e: Exception) {
                connectionStatus(host, null, e)
            }
            Handler(Looper.getMainLooper()).post {
                if (lastCheck !== check) return@post
                check.status = status
                check.connected = connected
                check.done = true
                // The screen that started the check may have been recreated since.
                shown?.connection?.text = status
                if (pending != null) {
                    shown?.showState()
                    if (connected && attempt < 2 && prefs.getString(Uploader.backupPendingKey(server), null) == pending) {
                        Handler(Looper.getMainLooper()).postDelayed({
                            if (lastCheck === check) shown?.checkConnection(attempt + 1)
                        }, if (attempt == 0) 3000L else 15000L)
                    }
                }
            }
        }.start()
    }

    /** Saves the clipboard's token; one already saved is replaced only once the owner agrees. */
    private fun pasteToken() {
        val clipboard = getSystemService(ClipboardManager::class.java)
        fun clipText() = clipboard.primaryClip?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.coerceToText(this)?.toString()
        val text = clipText()
        val pasted = uploadToken(text)
        val saved = prefs.getString("token", "")!!
        // The token is a secret, so it doesn't stay on the clipboard once saved; anything copied since does.
        val save = { secret: String ->
            saveToken(secret)
            if (clipText() == text) clipboard.clearPrimaryClip()
        }
        when {
            pasted == null -> report.text = "The clipboard doesn't hold an upload token (tlu_…)."
            saved.isEmpty() || saved == pasted -> save(pasted)
            else -> AlertDialog.Builder(this)
                .setMessage("Replace the saved token with the one on the clipboard?")
                .setPositiveButton("Replace") { _, _ -> save(pasted) }
                .setNegativeButton("Cancel", null)
                .show()
        }
    }

    /** Asks for a new token; the saved one is never shown, and stays unless a new one is saved. */
    private fun editToken() {
        val field = EditText(this).apply {
            hint = "tlu_…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        AlertDialog.Builder(this)
            .setTitle("Upload token")
            .setView(field)
            .setPositiveButton("Save") { _, _ ->
                uploadToken(field.text)?.let(::saveToken) ?: run { report.text = "That isn't an upload token (tlu_…); the saved one is unchanged." }
            }
            .setNegativeButton("Cancel", null)
            .show()
    }

    /** Saves [secret] with the address on screen in one edit, so a pass or check never pairs it with the old one. */
    private fun saveToken(secret: String) {
        saveSettings(secret)
        showState()
        checkConnection()
    }

    private fun showToken() {
        val saved = prefs.getString("token", "")!!
        token.text = "Upload token: " + if (saved.isEmpty()) "none" else maskedToken(saved)
    }

    override fun onStart() {
        super.onStart()
        shown = this
        Uploader.onFinished = { uploaded ->
            showState()
            val server = prefs.getString("url", "")!!
            if (prefs.contains(Uploader.backupPendingKey(server)) ||
                (uploaded && lastCheck?.let { it.done && !it.connected } == true)) {
                checkConnection()
            }
        }
        Uploader.scheduleAll(this)
        showState()
        checkConnection()
    }

    override fun onStop() {
        super.onStop()
        if (shown === this) shown = null
        Uploader.onFinished = null
    }

    override fun onPause() {
        super.onPause()
        saveSettings()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == ASK_CALL_LOG) uploadNow()
    }

    @Deprecated("Activity's only callback without AndroidX")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val tree = data?.data
        val key = when (requestCode) {
            PICK_PIXEL -> "pixel_folder"
            PICK_FOLDER -> "folder"
            PICK_WHATSAPP -> "whatsapp_folder"
            else -> return
        }
        if (resultCode != RESULT_OK || tree == null) return
        if (Uploader.running) return
        if (key == "pixel_folder") {
            scanning = true
            showState()
            Thread {
                val result = runCatching { Uploader.previewPixel(applicationContext, tree) }
                runOnUiThread {
                    if (isDestroyed || isFinishing) return@runOnUiThread
                    scanning = false
                    showState()
                    val preview = result.getOrElse {
                        pixel.text = "Could not read Recordings: ${it.message}"
                        return@runOnUiThread
                    }
                    AlertDialog.Builder(this)
                        .setTitle("Pixel Recorder · ${tree.lastPathSegment}")
                        .setMessage(preview.summary + "\n\nInclude existing files or skip every name currently here, even unfinished files? Upload starts only when you tap Upload Pixel recordings.")
                        .setPositiveButton("Include existing") { _, _ -> saveFolder(key, tree, emptySet()) }
                        .setNegativeButton("New only") { _, _ -> saveFolder(key, tree, preview.existing, newOnly = true) }
                        .setNeutralButton("Cancel", null).show()
                }
            }.start()
            return
        }
        saveFolder(key, tree)
    }

    private fun saveFolder(key: String, tree: Uri, excluded: Set<String>? = null, newOnly: Boolean = false) {
        try {
            contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: SecurityException) {
            (when (key) { "folder" -> report; "pixel_folder" -> pixel; else -> whatsAppStatus }).text = "Could not keep access to that folder: $e"
            return
        }
        val old = prefs.getString(key, null)
        val edit = prefs.edit().putString(key, tree.toString())
        if (excluded != null) {
            edit.putStringSet("pixel_excluded", excluded).putBoolean("pixel_new_only", newOnly)
                .remove("pixel_report").remove("pixel_auto").remove("pixel_rejected")
        }
        synchronized(prefs) { edit.apply() }
        if (old != null && listOf("folder", "whatsapp_folder", "pixel_folder").none { prefs.getString(it, null) == old }) {
            val held = contentResolver.persistedUriPermissions.any { it.uri.toString() == old }
            if (held) contentResolver.releasePersistableUriPermission(Uri.parse(old), Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        if (key == "pixel_folder") Uploader.scheduleAll(this)
        if (key == "whatsapp_folder" && Uploader.whatsAppProblem(prefs) == null) Uploader.schedule(this, WHATSAPP_JOB_ID)
        showState()
    }

    private fun saveSettings(secret: String? = null) {
        val typed = url.text.toString().trim()
        val server = origin(typed) ?: typed
        val changed = server != prefs.getString("url", "")
        val edit = prefs.edit().putString("url", server)
        if (secret != null) edit.putString("token", secret)
        edit.apply()
        if (changed) {
            lastCheck = null
            connection.text = "Timeline address changed."
            whatsAppStatus.text = whatsAppState()
        }
        // A folder picked before the address and token were saved could not schedule anything.
        Uploader.scheduleAll(this)
    }

    private fun showState() {
        val running = Uploader.running
        upload.isEnabled = !running
        pick.isEnabled = !running
        pickWhatsApp.isEnabled = !running
        uploadWhatsApp.isEnabled = !running
        val selected = prefs.getString("pixel_folder", null)
        pickPixel.isEnabled = !running && !scanning
        sendPixel.isEnabled = pickPixel.isEnabled && selected != null && prefs.contains("pixel_excluded")
        autoPixel.isChecked = prefs.getBoolean("pixel_auto", false)
        autoPixel.isEnabled = sendPixel.isEnabled
        pixel.text = when {
            scanning -> "Checking Pixel recordings locally…"
            Uploader.sendingPixel -> "Uploading Pixel recordings…"
            selected == null -> "Pixel Recorder · No folder chosen"
            else -> "Pixel Recorder · ${Uri.parse(selected).lastPathSegment}\n" +
                (if (prefs.getBoolean("pixel_new_only", false)) "New only · " else "Include existing · ") +
                prefs.getString("pixel_report", "Ready to upload.") + pixelSchedule()
        }
        report.text = if (running && !Uploader.sendingBackup && !Uploader.sendingPixel) "Uploading…" else prefs.getString("report", "")
        whatsAppFolder.text = "WhatsApp folder: " +
            (prefs.getString("whatsapp_folder", null)?.let { Uri.parse(it).lastPathSegment } ?: "none picked")
        whatsAppStatus.text = if (Uploader.sendingBackup) "Uploading WhatsApp backup…" else whatsAppState()
        background.text = backgroundStatus()
        showToken()
        val tree = prefs.getString("folder", null)
        folder.text = "Folder: " + (tree?.let { Uri.parse(it).lastPathSegment } ?: "none picked")
        val names = Uploader.uploaded(prefs).names()
        history.text = if (names.isEmpty()) "No Cube recordings uploaded yet." else
            "Cube recordings uploaded (${names.size}):\n" + names.joinToString("\n")
    }

    private fun pixelSchedule(): String {
        if (!autoPixel.isChecked) return ""
        val hold = Uploader.pixelHold(prefs)
        return "\n" + when {
            !Uploader.pixelReady(prefs) -> "Set the Timeline address and token to start syncing."
            hold.rejected -> "Pixel sync paused. Fix the token and tap Upload Pixel recordings."
            hold.pausedUntil > System.currentTimeMillis() ->
                "Rate limited until " + DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(hold.pausedUntil))
            getSystemService(JobScheduler::class.java).getPendingJob(PIXEL_JOB_ID) == null ->
                "Android did not schedule Pixel sync. Reopen the app to retry."
            else -> "Pixel sync about every 15 minutes on unmetered networks."
        }
    }

    /**
     * When WhatsApp last wrote its backup and the times before, when the service at the saved
     * address last accepted one, whether automatic checks run, and the last attempt's outcome.
     */
    private fun whatsAppState(): String {
        val format = DateFormat.getDateTimeInstance(DateFormat.SHORT, DateFormat.SHORT)
        fun time(millis: Long) = format.format(Date(millis))
        val times = prefs.getString("whatsapp_times", "")!!.split(',').mapNotNull { it.toLongOrNull() }
        val written = if (times.isEmpty()) "Not checked for a WhatsApp backup yet." else
            "WhatsApp last wrote its backup ${time(times[0])} (checked ${time(prefs.getLong("whatsapp_checked_at", 0))})."
        val earlier = if (times.size < 2) null else "Earlier backups: " + times.drop(1).joinToString(", ") { time(it) } + "."
        val server = prefs.getString("url", "")!!
        val sentAt = prefs.getLong(Uploader.backupSentAtKey(server), 0)
        val importedAt = prefs.getLong(Uploader.backupImportedKey(server), 0)
        val imported = when {
            importedAt > 0 -> "Last confirmed import: ${time(importedAt)}."
            sentAt > 0 && !prefs.contains(Uploader.backupPendingKey(server)) -> "Earlier upload. Check Sync for import status."
            else -> null
        }
        val pending = if (prefs.contains(Uploader.backupPendingKey(server)))
            "Latest import unconfirmed. Check Sync in Timeline for errors." else null
        val received = if (sentAt == 0L) "Timeline hasn't received a backup from this phone yet." else "Timeline last received one ${time(sentAt)}."
        val pausedUntil = Uploader.hold(prefs).pausedUntil
        val automatic = when {
            Uploader.whatsAppProblem(prefs) != null || !Uploader.scheduled(this, WHATSAPP_JOB_ID) ->
                "Automatic checks are off until the WhatsApp folder, address and token are set."
            pausedUntil > System.currentTimeMillis() -> "Automatic checks paused until ${time(pausedUntil)} (rate limited)."
            else -> "Checks about every 15 minutes when battery allows. Over $METERED_BACKUP_MIB MiB waits for an unmetered network unless you tap Upload WhatsApp backup."
        }
        return listOfNotNull(written, earlier, received, imported, pending, automatic, prefs.getString("whatsapp_report $server", null)).joinToString("\n")
    }

    private fun backgroundStatus(): String {
        val hold = Uploader.hold(prefs)
        return when {
            !Uploader.scheduled(this) -> "Cube uploads are not scheduled; tap Upload now to start them."
            hold.rejected -> "Background uploads stopped: the service refused the upload (see the last pass). Fix it and tap Upload now."
            hold.pausedUntil > System.currentTimeMillis() ->
                "Background uploads paused until " + DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(hold.pausedUntil)) + " (rate limited)."
            Uploader.scheduled(this, CALL_LOG_JOB_ID) -> "Background uploads a few minutes after a phone call and about every 15 minutes."
            else -> "Background uploads about every 15 minutes."
        }
    }

    private fun uploadNow() {
        saveSettings()
        Uploader.problem(prefs)?.let {
            if (Uploader.whatsAppProblem(prefs) == null) {
                uploadBackup(BackupCheck.COMBINED)
                return
            }
            report.text = it
            return
        }
        // Asked once, on the first Upload now; the pass runs when the owner has answered.
        if (checkSelfPermission(Manifest.permission.READ_CALL_LOG) != PackageManager.PERMISSION_GRANTED &&
            !prefs.getBoolean("asked_call_log", false)) {
            prefs.edit().putBoolean("asked_call_log", true).apply()
            requestPermissions(arrayOf(Manifest.permission.READ_CALL_LOG), ASK_CALL_LOG)
            return
        }
        Uploader.scheduleUploads(this)
        val app = applicationContext
        Thread { Uploader.run(app, "Manual") }.start()
        // Uploader.run marks itself running at once; show that rather than racing it.
        report.text = "Uploading…"
        disableTransfers()
    }

    private fun uploadBackup(check: BackupCheck = BackupCheck.EXPLICIT) {
        saveSettings()
        Uploader.whatsAppProblem(prefs)?.let {
            whatsAppStatus.text = it
            return
        }
        Uploader.schedule(this, WHATSAPP_JOB_ID)
        val app = applicationContext
        Thread { Uploader.uploadWhatsApp(app, check) }.start()
        whatsAppStatus.text = "Uploading WhatsApp backup…"
        disableTransfers()
    }

    private fun disableTransfers() {
        for (button in listOf(upload, pick, pickWhatsApp, uploadWhatsApp, pickPixel, sendPixel, autoPixel)) button.isEnabled = false
    }

    private class Check(val settings: Triple<String, Int, String?>, val at: Long, var status: String) {
        var done = false
        var connected = false
    }

    companion object {
        private const val RECHECK_MILLIS = 5 * 60 * 1000L

        /** The newest check, kept across recreated screens; touched on the main thread only. */
        private var lastCheck: Check? = null

        /** The started screen, which shows a check's result; main thread only. */
        private var shown: MainActivity? = null
    }
}
