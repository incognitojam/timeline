package dev.incognitojam.timeline.companion

import java.io.InputStream
import java.io.OutputStream
import java.security.MessageDigest
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/** The inbox source the Mac's configuration names for WhatsApp backups (see docs/user/source-setup.md). */
const val WHATSAPP_SOURCE = "whatsapp"

/** The file WhatsApp rewrites with each backup, in `Android/media/com.whatsapp/WhatsApp/Databases`. */
const val WHATSAPP_BACKUP = "msgstore.db.crypt15"

/** The service's streamed upload limit for a `whatsapp-backup` source. */
const val MAX_WHATSAPP_BYTES = 1024L * 1024 * 1024

const val METERED_BACKUP_MIB = 5

enum class BackupCheck(val label: String, val jobId: Int = 0) {
    AUTOMATIC("Automatic check", WHATSAPP_JOB_ID),
    NOTIFICATION("Backup notification", WHATSAPP_NOTICE_JOB_ID),
    COMBINED("Upload now"),
    EXPLICIT("Upload WhatsApp backup"),
}

/** A progress notice may disappear or be replaced in place with a finished notice. */
internal class BackupNotices {
    private val active = mutableSetOf<String>()

    fun finished(key: String, channel: String?, ongoing: Boolean, removed: Boolean): Boolean {
        if (channel?.contains("backup", ignoreCase = true) != true) return false
        if (ongoing && !removed) {
            active.add(key)
            return false
        }
        // A listener connected mid-backup may see only the removal.
        return active.remove(key) || (removed && ongoing)
    }
}

data class BackupResult(val message: String, val uploaded: Boolean = false, val retry: Boolean = false)

fun requiresUnmetered(check: BackupCheck, size: Long) =
    check != BackupCheck.EXPLICIT && size > METERED_BACKUP_MIB * 1024L * 1024

fun backupSkipReason(file: Recording, sentKey: String?): String? = when {
    sentKey == backupKey(file) -> "No new backup since the last one Timeline received."
    file.size > MAX_WHATSAPP_BYTES -> "Backup is too large to send (${sizeLabel(file.size)})."
    else -> null
}

/** A crypt15 backup ends with the MD5 of everything before it. */
private const val CHECKSUM_BYTES = 16

/**
 * The name a backup is uploaded under, from when WhatsApp wrote it. The same backup always gets
 * the same name, so a retry is accepted as a duplicate, and a newer one never replaces it.
 */
fun backupName(lastModified: Long): String {
    val format = SimpleDateFormat("yyyyMMdd'T'HHmmss.SSS'Z'", Locale.ROOT).apply { timeZone = TimeZone.getTimeZone("UTC") }
    return "msgstore-${format.format(Date(lastModified))}.db.crypt15"
}

/** A file size for the screen, in MiB, or KiB below one MiB. */
fun sizeLabel(bytes: Long): String =
    if (bytes < 1024 * 1024) "${(bytes + 1023) / 1024} KiB" else "${(bytes + 512 * 1024) / (1024 * 1024)} MiB"

/**
 * The times WhatsApp wrote its backup, newest first, from those seen before ([seen], as saved)
 * and the one seen now. A few are kept, so the screen shows how often WhatsApp backs up.
 */
fun backupTimes(seen: String, modified: Long): List<Long> =
    (seen.split(',').mapNotNull { it.toLongOrNull() } + modified).distinct().sortedDescending().take(5)

/** What was last accepted, as `size/lastModified`, so an unchanged backup isn't sent again. */
fun backupKey(file: Recording) = "${file.size}/${file.lastModified}"

/**
 * The backup was not what it should be by the time it was read. Not an `IOException`, so the
 * upload ends at once rather than waiting for a reply the service won't send.
 */
class BackupChanged(message: String) : RuntimeException(message)

/**
 * Copies a [size]-byte backup from [input] to [out], checking its trailing MD5 before writing
 * the last bytes. A backup cut off or rewritten while it is read fails the check or the length,
 * and throws before the service has the whole body, so it stores nothing. The returned SHA-256
 * covers the encrypted file including its trailer, just like the inbox tracker.
 */
fun copyBackup(input: InputStream, output: OutputStream, size: Long): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val out = java.security.DigestOutputStream(output, digest)
    if (size <= CHECKSUM_BYTES) throw BackupChanged("Backup is too short to be a WhatsApp backup")
    val md5 = MessageDigest.getInstance("MD5")
    val buffer = ByteArray(64 * 1024)
    var left = size - CHECKSUM_BYTES
    while (left > 0) {
        val read = input.read(buffer, 0, minOf(buffer.size.toLong(), left).toInt())
        if (read < 0) throw BackupChanged("Backup changed while it was read (shorter than $size bytes)")
        md5.update(buffer, 0, read)
        out.write(buffer, 0, read)
        left -= read
    }
    val trailer = input.readNBytes(CHECKSUM_BYTES)
    if (trailer.size < CHECKSUM_BYTES) throw BackupChanged("Backup changed while it was read (shorter than $size bytes)")
    if (input.read() != -1) throw BackupChanged("Backup changed while it was read (longer than $size bytes)")
    if (!MessageDigest.isEqual(md5.digest(), trailer)) {
        throw BackupChanged("Backup failed its checksum; WhatsApp may have been writing it")
    }
    out.write(trailer)
    return digest.digest().toHexString()
}
