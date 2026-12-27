package dev.incognitojam.timeline.companion

import java.io.ByteArrayInputStream
import java.io.ByteArrayOutputStream
import java.security.MessageDigest
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class WhatsAppTest {
    /** Random-looking bytes ending with their MD5, which is all [copyBackup] checks. */
    private fun backup(size: Int): ByteArray {
        val body = ByteArray(size - 16) { (it * 31 + 7).toByte() }
        return body + MessageDigest.getInstance("MD5").digest(body)
    }

    @Test
    fun nameComesFromWhenTheBackupWasWritten() {
        assertEquals("msgstore-20261201T020304.000Z.db.crypt15", backupName(1_796_090_584_000L))
        assertEquals("msgstore-20261201T020304.999Z.db.crypt15", backupName(1_796_090_584_999L))
    }

    @Test
    fun sizesReadInKiBOrMiB() {
        assertEquals("1 KiB", sizeLabel(747))
        assertEquals("1024 KiB", sizeLabel(1024 * 1024 - 1))
        assertEquals("150 MiB", sizeLabel(157_496_890))
    }

    @Test
    fun copiesAWholeBackupWithItsChecksum() {
        // Larger than the copy buffer, so the checksum spans reads.
        val file = backup(200_000)
        val out = ByteArrayOutputStream()
        val digest = copyBackup(ByteArrayInputStream(file), out, file.size.toLong())
        assertEquals(MessageDigest.getInstance("SHA-256").digest(file).toHexString(), digest)
        assertArrayEquals(file, out.toByteArray())
    }

    @Test
    fun refusesABackupThatChangedBeforeTheLastBytes() {
        val file = backup(100_000)
        val damaged = file.copyOf().also { it[50_000] = (it[50_000] + 1).toByte() }
        for ((input, size) in listOf(
            damaged to file.size,
            file.copyOf(file.size - 1) to file.size,
            file + byteArrayOf(0) to file.size,
            file.copyOf(10) to 10,
        )) {
            val out = ByteArrayOutputStream()
            assertThrows(BackupChanged::class.java) { copyBackup(ByteArrayInputStream(input), out, size.toLong()) }
            // The trailing checksum is never sent, so the service never has the whole body.
            assertTrue(out.size() < size)
        }
    }

    @Test
    fun checkWhenTheBackupNoticeEndsEvenIfItChangesInPlace() {
        val notices = BackupNotices()
        val channel = "example_BACKUP_v2"
        assertEquals(false, notices.finished("a", null, ongoing = true, removed = true))
        assertEquals(false, notices.finished("a", "calls", ongoing = true, removed = true))
        assertEquals(false, notices.finished("a", channel, ongoing = false, removed = false))
        repeat(8) { assertEquals(false, notices.finished("a", channel, ongoing = true, removed = false)) }
        assertEquals(false, notices.finished("b", channel, ongoing = false, removed = true))
        assertTrue(notices.finished("a", channel, ongoing = false, removed = false))
        assertEquals(false, notices.finished("a", channel, ongoing = false, removed = true))
        assertEquals(false, notices.finished("a", channel, ongoing = true, removed = false))
        assertTrue(notices.finished("a", channel, ongoing = true, removed = true))
        assertTrue(BackupNotices().finished("a", channel, ongoing = true, removed = true))
    }

    @Test
    fun combinedAndAutomaticChecksSendOnlySmallChangesOnMeteredNetworks() {
        val small = Recording("backup", WHATSAPP_BACKUP, 5L * 1024 * 1024, 100L)
        val large = small.copy(size = small.size + 1)
        for (check in listOf(BackupCheck.AUTOMATIC, BackupCheck.NOTIFICATION, BackupCheck.COMBINED)) {
            assertEquals(false, requiresUnmetered(check, small.size))
            assertEquals(true, requiresUnmetered(check, large.size))
        }
        assertEquals(false, requiresUnmetered(BackupCheck.EXPLICIT, large.size))
        assertEquals(null, backupSkipReason(small.copy(lastModified = 101L), backupKey(small)))
        assertTrue(backupSkipReason(small, backupKey(small))!!.contains("No new backup"))
        assertTrue(backupSkipReason(large.copy(size = MAX_WHATSAPP_BYTES + 1), null)!!.contains("too large"))
    }

    @Test
    fun uploadAcceptanceAloneCannotConfirmAnImport() {
        val confirmation = """{"whatsappImportedAt":"2026-12-01T02:03:04Z"}"""
        assertEquals(1_796_090_584_000L, confirmedImport(Response(200, confirmation)))
        assertEquals(null, confirmedImport(Response(403, confirmation)))
        assertEquals(null, confirmedImport(Response(200, """{"success":true}""")))
        assertEquals(null, confirmedImport(Response(200, """{"whatsappImportedAt":"invalid"}""")))
    }

    @Test
    fun backupTimesKeepTheFiveNewestOnce() {
        assertEquals(listOf(5L), backupTimes("", 5))
        assertEquals(listOf(5L, 3L), backupTimes("5,3", 5))
        assertEquals(listOf(9L, 7L, 5L, 3L, 2L), backupTimes("7,5,3,2,1", 9))
        // A damaged list starts again rather than failing the check.
        assertEquals(listOf(4L), backupTimes("x", 4))
    }
}
