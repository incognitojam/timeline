package dev.incognitojam.timeline.companion

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.text.InputType
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.net.HttpURLConnection
import java.net.URL

private const val PICK_FOLDER = 1
private const val SECOND_LOOK_MILLIS = 3000L

class MainActivity : Activity() {
    private val prefs by lazy { getSharedPreferences("companion", MODE_PRIVATE) }
    private lateinit var url: EditText
    private lateinit var token: EditText
    private lateinit var folder: TextView
    private lateinit var pick: Button
    private lateinit var upload: Button
    private lateinit var report: TextView
    private lateinit var history: TextView

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val pad = (16 * resources.displayMetrics.density).toInt()
        val column = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL }
        fun <T : android.view.View> add(view: T) = view.also { column.addView(it, MATCH_PARENT, -2) }

        add(TextView(this).apply { text = "Timeline address" })
        url = add(EditText(this).apply {
            hint = "https://<node>.ts.net"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_URI
            setText(prefs.getString("url", ""))
        })
        add(TextView(this).apply { text = "Upload token" })
        token = add(EditText(this).apply {
            hint = "tlu_…"
            inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
            setText(prefs.getString("token", ""))
        })
        folder = add(TextView(this))
        pick = add(Button(this).apply {
            text = "Pick Cube folder"
            setOnClickListener {
                startActivityForResult(Intent(Intent.ACTION_OPEN_DOCUMENT_TREE), PICK_FOLDER)
            }
        })
        upload = add(Button(this).apply { text = "Upload now"; setOnClickListener { uploadNow() } })
        report = add(TextView(this).apply { setTextIsSelectable(true) })
        history = add(TextView(this).apply { setPadding(0, pad, 0, 0) })

        val scroll = ScrollView(this).apply { addView(column) }
        scroll.setOnApplyWindowInsetsListener { view, insets ->
            val bars = insets.getInsets(WindowInsets.Type.systemBars() or WindowInsets.Type.ime())
            view.setPadding(pad + bars.left, pad + bars.top, pad + bars.right, pad + bars.bottom)
            insets
        }
        setContentView(scroll)
    }

    override fun onStart() {
        super.onStart()
        shown = this
        showState()
    }

    override fun onStop() {
        super.onStop()
        if (shown === this) shown = null
    }

    override fun onPause() {
        super.onPause()
        saveSettings()
    }

    @Deprecated("Activity's only callback without AndroidX")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        val tree = data?.data
        if (requestCode != PICK_FOLDER || resultCode != RESULT_OK || tree == null) return
        if (running) return
        try {
            contentResolver.takePersistableUriPermission(tree, Intent.FLAG_GRANT_READ_URI_PERMISSION)
        } catch (e: SecurityException) {
            report.text = "Could not keep access to that folder: $e"
            return
        }
        val old = prefs.getString("folder", null)
        prefs.edit().putString("folder", tree.toString()).apply()
        if (old != null && old != tree.toString()) {
            val held = contentResolver.persistedUriPermissions.any { it.uri.toString() == old }
            if (held) contentResolver.releasePersistableUriPermission(Uri.parse(old), Intent.FLAG_GRANT_READ_URI_PERMISSION)
        }
        showState()
    }

    private fun saveSettings() {
        prefs.edit()
            .putString("url", url.text.toString().trim().trimEnd('/'))
            .putString("token", token.text.toString().trim())
            .apply()
    }

    private fun showState() {
        upload.isEnabled = !running
        pick.isEnabled = !running
        report.text = if (running) "Uploading…" else prefs.getString("report", "")
        val tree = prefs.getString("folder", null)
        folder.text = "Folder: " + (tree?.let { Uri.parse(it).lastPathSegment } ?: "none picked")
        val names = uploaded().names()
        history.text = if (names.isEmpty()) "Nothing uploaded yet." else
            "Uploaded (${names.size}):\n" + names.joinToString("\n")
    }

    /** Uploads are remembered per address, so a different Timeline still gets every file. */
    private fun uploadedKey() = "uploaded " + prefs.getString("url", "")

    private fun uploaded(key: String = uploadedKey()) = UploadedList(prefs.getStringSet(key, emptySet())!!.toSet())

    private fun uploadNow() {
        saveSettings()
        val server = prefs.getString("url", "")!!
        val secret = prefs.getString("token", "")!!
        val tree = prefs.getString("folder", null)
        val problem = when {
            !server.startsWith("https://") && !server.startsWith("http://") -> "Enter the Timeline address, starting https://."
            secret.isEmpty() -> "Enter the upload token."
            tree == null -> "Pick Cube's folder first."
            else -> null
        }
        if (problem != null) {
            report.text = problem
            return
        }
        running = true
        showState()
        val treeUri = Uri.parse(tree)
        val key = uploadedKey()
        Thread {
            val text = try {
                val result = runPass(
                    list = { listFolder(treeUri) },
                    pause = { Thread.sleep(SECOND_LOOK_MILLIS) },
                    now = System::currentTimeMillis,
                    uploaded = uploaded(key),
                    send = { send(server, secret, treeUri, it) },
                    onUploaded = { file -> prefs.edit().putStringSet(key, (uploaded(key) + file).entries).commit() },
                )
                describe(result)
            } catch (e: Exception) {
                "Upload failed: $e"
            }
            prefs.edit().putString("report", text).commit()
            Handler(Looper.getMainLooper()).post {
                running = false
                shown?.showState()
            }
        }.start()
    }

    private fun describe(result: PassReport): String {
        if (result.results.isEmpty()) return "Nothing new to upload."
        val lines = result.results.map { r ->
            "${r.name}: ${r.outcome.label}" + if (r.detail.isEmpty()) "" else " (${r.detail})"
        }
        val stopped = if (result.notTried > 0) listOf("Stopped; ${result.notTried} not tried.") else emptyList()
        return (lines + stopped).joinToString("\n")
    }

    private fun listFolder(tree: Uri): List<Recording> {
        val children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, DocumentsContract.getTreeDocumentId(tree))
        val columns = arrayOf(Document.COLUMN_DOCUMENT_ID, Document.COLUMN_DISPLAY_NAME, Document.COLUMN_SIZE, Document.COLUMN_LAST_MODIFIED, Document.COLUMN_MIME_TYPE)
        val files = mutableListOf<Recording>()
        contentResolver.query(children, columns, null, null, null)?.use { c ->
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

    private fun send(server: String, secret: String, tree: Uri, file: Recording): Response {
        val body = Multipart(SOURCE, file.name)
        val connection = URL("$server/api/inbox/upload").openConnection() as HttpURLConnection
        try {
            connection.requestMethod = "POST"
            connection.connectTimeout = 15_000
            connection.readTimeout = 60_000
            connection.doOutput = true
            connection.setRequestProperty("Authorization", "Bearer $secret")
            connection.setRequestProperty("Content-Type", body.contentType)
            connection.setFixedLengthStreamingMode(body.length(file.size))
            val document = DocumentsContract.buildDocumentUriUsingTree(tree, file.id)
            connection.outputStream.use { out ->
                out.write(body.head)
                // Fixed-length streaming throws if the file no longer has the size it was settled at.
                contentResolver.openInputStream(document)!!.use { it.copyTo(out) }
                out.write(body.tail)
            }
            val code = connection.responseCode
            val stream = if (code < 400) connection.inputStream else connection.errorStream
            return Response(code, stream?.bufferedReader()?.use { it.readText() } ?: "")
        } finally {
            connection.disconnect()
        }
    }

    companion object {
        /** One pass at a time, whichever screen started it; touched on the main thread only. */
        private var running = false
        private var shown: MainActivity? = null
    }
}
