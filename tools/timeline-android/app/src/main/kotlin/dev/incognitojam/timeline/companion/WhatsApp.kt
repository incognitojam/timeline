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
 * and throws before the service has the whole body, so it stores nothing.
 */
fun copyBackup(input: InputStream, out: OutputStream, size: Long) {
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
}
