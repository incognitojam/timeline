package dev.incognitojam.timeline.companion

import android.app.NotificationManager
import android.content.ComponentName
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification

fun backupNoticesAllowed(context: Context) = context.getSystemService(NotificationManager::class.java)
    .isNotificationListenerAccessGranted(ComponentName(context, WhatsAppBackupListener::class.java))

/** A hint to check the configured folder. Never read or forward notification text or extras. */
class WhatsAppBackupListener : NotificationListenerService() {
    private var notices = BackupNotices()

    override fun onNotificationPosted(sbn: StatusBarNotification) = observe(sbn, removed = false)

    override fun onNotificationRemoved(sbn: StatusBarNotification) = observe(sbn, removed = true)

    override fun onListenerDisconnected() {
        notices = BackupNotices()
    }

    private fun observe(sbn: StatusBarNotification, removed: Boolean) {
        if (sbn.packageName != "com.whatsapp") return
        if (!notices.finished(sbn.key, sbn.notification.channelId, sbn.isOngoing, removed)) return
        if (Uploader.whatsAppProblem(Uploader.prefs(this)) == null) Uploader.schedule(this, WHATSAPP_NOTICE_JOB_ID)
    }
}
