package dev.incognitojam.timeline.companion

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MultipartTest {
    @Test
    fun framesSourceAndFile() {
        val body = Multipart("phone-recordings", "Call_20260101-120000_Bob.amr", boundary = "B")
        val file = "#!AMR\n".toByteArray()
        val bytes = body.head + file + body.tail
        assertEquals("multipart/form-data; boundary=B", body.contentType)
        assertEquals(
            "--B\r\n" +
                "Content-Disposition: form-data; name=\"source\"\r\n\r\n" +
                "phone-recordings\r\n" +
                "--B\r\n" +
                "Content-Disposition: form-data; name=\"file\"; filename=\"Call_20260101-120000_Bob.amr\"\r\n" +
                "Content-Type: application/octet-stream\r\n\r\n" +
                "#!AMR\n" +
                "\r\n--B--\r\n",
            String(bytes),
        )
        assertEquals(bytes.size.toLong(), body.length(file.size.toLong()))
    }

    @Test
    fun onlySendsNamesWithoutQuotesOrLineBreaks() {
        assertTrue(Multipart.sendable("Zoë's call.amr"))
        assertFalse(Multipart.sendable("a\"b.amr"))
        assertFalse(Multipart.sendable("a\nb.amr"))
    }

    @Test
    fun countsNonAsciiNamesInBytes() {
        val body = Multipart("s", "Zoë.amr", boundary = "B")
        assertEquals(body.head.size + 10L + body.tail.size, body.length(10))
    }
}
