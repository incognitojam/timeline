package dev.incognitojam.timeline.companion

import java.io.IOException

/** The inbox source the Mac's configuration names for recordings (see docs/user/source-setup.md). */
const val SOURCE = "phone-recordings"

/** The service refuses token upload requests larger than this. */
const val MAX_REQUEST_BYTES = 5L * 1024 * 1024

/** A file must have been left alone this long before it is uploaded. */
const val SETTLE_MILLIS = 2 * 60 * 1000L

data class Recording(val id: String, val name: String, val size: Long, val lastModified: Long)

/**
 * Whether Cube has finished writing a file: untouched for [SETTLE_MILLIS], and the same on two
 * looks. A half-written upload would hold the finished file's name, so anything doubtful waits.
 */
fun settled(first: Recording, second: Recording, now: Long): Boolean =
    second.size >= 0 && second.lastModified > 0 &&
        first.size == second.size && first.lastModified == second.lastModified &&
        second.lastModified <= now - SETTLE_MILLIS

/** Files the service accepted, keyed by name, size and modification time; `/` cannot occur in a name. */
class UploadedList(val entries: Set<String>) {
    operator fun contains(file: Recording) = key(file) in entries

    operator fun plus(file: Recording) = UploadedList(entries + key(file))

    /** File names, newest first by Cube's date-stamped names. */
    fun names(): List<String> = entries.map { it.substringAfter('/').substringAfter('/') }.sortedDescending()

    private fun key(file: Recording) = "${file.size}/${file.lastModified}/${file.name}"
}

class Response(val code: Int, val body: String)

enum class Outcome(val label: String) {
    UPLOADED("uploaded"),
    WAITING("still being written"),
    TOO_LARGE("too large"),
    CONFLICT("conflict"),
    ERROR("error"),
}

data class FileResult(val name: String, val outcome: Outcome, val detail: String = "")

data class PassReport(val results: List<FileResult>, val notTried: Int)

/**
 * One upload pass over the folder. [list] is looked at twice, [pause] apart, so only settled
 * files go. A refusal that is not about the file itself (unreachable, token, rate limit) stops
 * the pass, since every remaining file would get the same answer.
 */
fun runPass(
    list: () -> List<Recording>,
    pause: () -> Unit,
    now: () -> Long,
    uploaded: UploadedList,
    send: (Recording) -> Response,
    onUploaded: (Recording) -> Unit,
): PassReport {
    val first = list().filter { isRecording(it) && it !in uploaded }
    if (first.isEmpty()) return PassReport(emptyList(), 0)
    pause()
    val second = list().associateBy { it.id }
    val time = now()

    val results = mutableListOf<FileResult>()
    val ready = mutableListOf<Recording>()
    for (file in first.sortedBy { it.name }) {
        val again = second[file.id] ?: continue
        when {
            !Multipart.sendable(file.name) -> results += FileResult(file.name, Outcome.ERROR, "name has a quote or line break")
            !settled(file, again, time) -> results += FileResult(file.name, Outcome.WAITING)
            Multipart(SOURCE, again.name).length(again.size) > MAX_REQUEST_BYTES ->
                results += FileResult(file.name, Outcome.TOO_LARGE, "${again.size / 1024} KiB")
            else -> ready += again
        }
    }

    for ((index, file) in ready.withIndex()) {
        val response = try {
            send(file)
        } catch (e: IOException) {
            results += FileResult(file.name, Outcome.ERROR, e.toString())
            return PassReport(results, ready.size - index - 1)
        }
        val code = response.code
        val detail = "HTTP $code ${response.body.take(200)}".trim()
        when {
            code in 200..299 && ACCEPTED.containsMatchIn(response.body) -> {
                onUploaded(file)
                results += FileResult(file.name, Outcome.UPLOADED)
            }
            code == 409 -> results += FileResult(file.name, Outcome.CONFLICT, detail)
            code == 413 -> results += FileResult(file.name, Outcome.TOO_LARGE, detail)
            code == 400 -> results += FileResult(file.name, Outcome.ERROR, detail)
            else -> {
                results += FileResult(file.name, Outcome.ERROR, detail)
                return PassReport(results, ready.size - index - 1)
            }
        }
    }
    return PassReport(results, 0)
}

/** The upload endpoint's acknowledgement; any other 2xx (a login page, a wrong address) is not one. */
private val ACCEPTED = Regex(""""success"\s*:\s*true""")

private fun isRecording(file: Recording) = file.name.endsWith(".amr", ignoreCase = true)
