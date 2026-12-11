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
        copyBackup(ByteArrayInputStream(file), out, file.size.toLong())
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
    fun backupTimesKeepTheFiveNewestOnce() {
        assertEquals(listOf(5L), backupTimes("", 5))
        assertEquals(listOf(5L, 3L), backupTimes("5,3", 5))
        assertEquals(listOf(9L, 7L, 5L, 3L, 2L), backupTimes("7,5,3,2,1", 9))
        // A damaged list starts again rather than failing the check.
        assertEquals(listOf(4L), backupTimes("x", 4))
    }
}
