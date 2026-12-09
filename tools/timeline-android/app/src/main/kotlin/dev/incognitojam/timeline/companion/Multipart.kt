package dev.incognitojam.timeline.companion

import java.security.SecureRandom

/** A multipart/form-data body with a `source` field and one `file` part, as `/api/inbox/upload` takes. */
class Multipart(source: String, fileName: String, boundary: String = randomBoundary()) {
    init {
        require(sendable(fileName)) { "Cannot send $fileName" }
    }

    val contentType = "multipart/form-data; boundary=$boundary"

    val head: ByteArray = (
        "--$boundary\r\n" +
            "Content-Disposition: form-data; name=\"source\"\r\n\r\n" +
            "$source\r\n" +
            "--$boundary\r\n" +
            "Content-Disposition: form-data; name=\"file\"; filename=\"$fileName\"\r\n" +
            "Content-Type: application/octet-stream\r\n\r\n"
        ).toByteArray()

    val tail: ByteArray = "\r\n--$boundary--\r\n".toByteArray()

    fun length(fileSize: Long): Long = head.size + fileSize + tail.size

    companion object {
        /** The service does not decode escapes in a form-data filename, so names needing one are refused. */
        fun sendable(name: String) = name.none { it == '"' || it == '\r' || it == '\n' }

        private fun randomBoundary(): String {
            val bytes = ByteArray(16).also { SecureRandom().nextBytes(it) }
            return "timeline-" + bytes.joinToString("") { "%02x".format(it) }
        }
    }
}
