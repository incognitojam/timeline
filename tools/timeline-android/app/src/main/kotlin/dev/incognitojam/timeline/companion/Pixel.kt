package dev.incognitojam.timeline.companion

import java.io.File
import java.io.RandomAccessFile

const val PIXEL_SOURCE = "pixel-recorder"

private val recorderName = Regex(
    """(?:(?:0?[1-9]|[12][0-9]|3[01]) (?i:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)|Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday) at (?:[01][0-9]|2[0-3])[_-][0-5][0-9]\.m4a"""
)

fun pixelName(name: String) = recorderName.matches(name)

// Follow the same sample-description path as pixel-recorder/decode.ts. Never search audio
// bytes or tags for the MIME string, and never load the recording into the app heap.
fun hasTranscript(file: File): Boolean = RandomAccessFile(file, "r").use { input ->
    val mime = "application/transcription_2".toByteArray()
    var audio = false
    var transcript = false
    var media = false
    var budget = 100_000
    fun scan(start: Long, end: Long, path: List<String>) {
        var pos = start
        while (pos < end) {
            require(--budget > 0 && end - pos >= 8)
            input.seek(pos)
            val size = input.readInt()
            require(size >= 8 && size <= end - pos)
            val type = String(ByteArray(4).also(input::readFully), Charsets.US_ASCII)
            val next = pos + size
            when {
                path.isEmpty() && type == "mp4a" -> audio = true
                path.isEmpty() && type == "mett" && size >= 16 + mime.size -> {
                    input.seek(pos + 16)
                    if (ByteArray(mime.size).also(input::readFully).contentEquals(mime) &&
                        (input.filePointer == next || input.read() == 0)) transcript = true
                }
                path.firstOrNull() == type -> {
                    val payload = pos + if (type == "stsd") 16 else 8
                    require(payload <= next)
                    scan(payload, next, path.drop(1))
                }
                path.firstOrNull() == "moov" && type == "mdat" && size > 8 -> media = true
            }
            pos = next
        }
    }
    try {
        scan(0, input.length(), listOf("moov", "trak", "mdia", "minf", "stbl", "stsd"))
        audio && transcript && media
    } catch (_: IllegalArgumentException) {
        false
    }
}

data class PixelPreview(val existing: Set<String>, val summary: String)

fun pixelPass(
    first: List<Recording>,
    list: () -> List<Recording>,
    pause: () -> Unit,
    now: () -> Long,
    excluded: Set<String>,
    uploaded: UploadedList,
    cache: File,
    copy: (Recording, File) -> Unit,
    cancelled: () -> Boolean,
    onUploaded: (Recording) -> Unit,
    send: ((Recording, File) -> Response)?,
): PassReport {
    val files = first.filter {
        !it.name.startsWith("Copy of ") && it.name.endsWith(".m4a", true) && it.name !in excluded && it !in uploaded
    }
    if (files.isEmpty()) return PassReport(emptyList(), 0)
    pause()
    val second = list().associateBy { it.id }
    val results = mutableListOf<FileResult>()
    for ((index, file) in files.withIndex()) {
        if (cancelled()) return PassReport(results, files.size - index, Stop.Failed)
        val again = second[file.id]
        fun report(outcome: Outcome, detail: String = "") { results += FileResult(file.name, outcome, detail) }
        when {
            !pixelName(file.name) -> report(Outcome.ERROR, "unsupported name")
            again != file || !settled(file, again, now()) || file.size == 0L -> report(Outcome.WAITING)
            file.size > MAX_STREAMED_BYTES -> report(Outcome.TOO_LARGE)
            else -> {
                // Upload exactly the bytes inspected, even if the provider replaces the original.
                try {
                    copy(file, cache)
                    if (cache.length() != file.size || file !in list()) report(Outcome.WAITING)
                    else if (!hasTranscript(cache)) report(Outcome.ERROR, "no Google transcript or incomplete M4A")
                    else if (send == null) report(Outcome.ELIGIBLE)
                    else {
                        if (cancelled()) return PassReport(results, files.size - index, Stop.Failed)
                        val response = send(file, cache)
                        val (outcome, stop) = judge(response)
                        if (outcome == Outcome.UPLOADED) onUploaded(file)
                        report(outcome, if (outcome == Outcome.UPLOADED) "" else detail(response))
                        if (stop != null) return PassReport(results, files.size - index - 1, stop)
                    }
                } catch (e: java.io.IOException) {
                    report(Outcome.ERROR, e.toString())
                    return PassReport(results, files.size - index - 1, Stop.Failed)
                } finally {
                    cache.delete()
                }
            }
        }
    }
    return PassReport(results, 0)
}
