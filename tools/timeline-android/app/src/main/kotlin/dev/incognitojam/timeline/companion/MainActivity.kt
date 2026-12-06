package dev.incognitojam.timeline.companion

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.text.InputType
import android.view.ViewGroup.LayoutParams.MATCH_PARENT
import android.view.WindowInsets
import android.widget.Button
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import java.text.DateFormat
import java.util.Date

private const val PICK_FOLDER = 1

class MainActivity : Activity() {
    private val prefs by lazy { Uploader.prefs(this) }
    private lateinit var url: EditText
    private lateinit var token: EditText
    private lateinit var folder: TextView
    private lateinit var pick: Button
    private lateinit var upload: Button
    private lateinit var report: TextView
    private lateinit var background: TextView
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
        background = add(TextView(this).apply { setPadding(0, 0, 0, pad / 2) })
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
        Uploader.onFinished = ::showState
        // An update or a force stop cancels the job; opening the app brings it back.
        if (Uploader.problem(prefs) == null && prefs.contains("report")) Uploader.schedule(this)
        showState()
    }

    override fun onStop() {
        super.onStop()
        Uploader.onFinished = null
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
        if (Uploader.running) return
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
        val running = Uploader.running
        upload.isEnabled = !running
        pick.isEnabled = !running
        report.text = if (running) "Uploading…" else prefs.getString("report", "")
        background.text = backgroundStatus()
        val tree = prefs.getString("folder", null)
        folder.text = "Folder: " + (tree?.let { Uri.parse(it).lastPathSegment } ?: "none picked")
        val names = Uploader.uploaded(prefs).names()
        history.text = if (names.isEmpty()) "Nothing uploaded yet." else
            "Uploaded (${names.size}):\n" + names.joinToString("\n")
    }

    private fun backgroundStatus(): String {
        val hold = Uploader.hold(prefs)
        return when {
            !Uploader.scheduled(this) -> "Background uploads are not scheduled; tap Upload now to start them."
            hold.rejected -> "Background uploads stopped: the service refused the upload (see the last pass). Fix it and tap Upload now."
            hold.pausedUntil > System.currentTimeMillis() ->
                "Background uploads paused until " + DateFormat.getTimeInstance(DateFormat.SHORT).format(Date(hold.pausedUntil)) + " (rate limited)."
            else -> "Background uploads about every 15 minutes."
        }
    }

    private fun uploadNow() {
        saveSettings()
        Uploader.problem(prefs)?.let {
            report.text = it
            return
        }
        Uploader.schedule(this)
        val app = applicationContext
        Thread { Uploader.run(app, "Manual") }.start()
        // Uploader.run marks itself running at once; show that rather than racing it.
        report.text = "Uploading…"
        upload.isEnabled = false
        pick.isEnabled = false
    }
}
