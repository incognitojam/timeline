package dev.incognitojam.timeline.companion

import java.io.IOException
import java.net.URLEncoder

/** The inbox source the Mac's configuration names for recordings (see docs/user/source-setup.md). */
const val SOURCE = "phone-recordings"

/** The service refuses form uploads larger than this; a larger file is streamed instead. */
const val MAX_REQUEST_BYTES = 5L * 1024 * 1024

/** The service refuses streamed uploads larger than this. */
const val MAX_STREAMED_BYTES = 100L * 1024 * 1024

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

/** A reply; [streamed] marks one to a streamed upload, which an older Timeline refuses by path. */
class Response(val code: Int, val body: String, val retryAfter: String? = null, val streamed: Boolean = false)

enum class Outcome(val label: String) {
    ELIGIBLE("eligible"),
    UPLOADED("uploaded"),
    WAITING("still being written"),
    TOO_LARGE("too large"),
    CONFLICT("conflict"),
    ERROR("error"),
}

data class FileResult(val name: String, val outcome: Outcome, val detail: String = "")

/** Why a pass stopped before trying every file. */
sealed interface Stop {
    /** The token or the phone's tailnet identity was refused (401 or 403); retrying will not help. */
    data object Rejected : Stop

    /** The token's hourly limit was reached; the service named when to try again. */
    data class RateLimited(val seconds: Long) : Stop

    /** The host was unreachable or answered with something unexpected; worth retrying later. */
    data object Failed : Stop
}

data class PassReport(val results: List<FileResult>, val notTried: Int, val stop: Stop? = null)

/** What keeps background passes from running: a refusal, or a rate limit until a time. */
data class Hold(val rejected: Boolean, val pausedUntil: Long) {
    fun allowsBackground(now: Long) = !rejected && now >= pausedUntil

    /**
     * The hold after a pass that ended with [stop]. A pass that got through clears it; a
     * failure to reach the host says nothing about the token, so it keeps an unexpired limit.
     */
    fun after(stop: Stop?, now: Long): Hold = when (stop) {
        null -> Hold(false, 0)
        Stop.Rejected -> copy(rejected = true)
        is Stop.RateLimited -> Hold(false, now + stop.seconds * 1000)
        Stop.Failed -> this
    }
}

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
    cancelled: () -> Boolean = { false },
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
            again.size > MAX_STREAMED_BYTES -> results += FileResult(file.name, Outcome.TOO_LARGE, "${again.size / 1024} KiB")
            else -> ready += again
        }
    }

    for ((index, file) in ready.withIndex()) {
        if (cancelled()) return PassReport(results, ready.size - index, Stop.Failed)
        val response = try {
            send(file)
        } catch (e: IOException) {
            results += FileResult(file.name, Outcome.ERROR, e.toString())
            return PassReport(results, ready.size - index - 1, Stop.Failed)
        }
        val (outcome, stop) = judge(response)
        if (outcome == Outcome.UPLOADED) onUploaded(file)
        results += FileResult(file.name, outcome, if (outcome == Outcome.UPLOADED) "" else detail(response))
        if (stop != null) return PassReport(results, ready.size - index - 1, stop)
    }
    return PassReport(results, 0)
}

/** Whether [file] goes as a streamed upload, since a form upload of it would be over the limit. */
fun streamed(file: Recording) = Multipart(SOURCE, file.name).length(file.size) > MAX_REQUEST_BYTES

/** The streamed upload path for a file sent to [source], with both percent-encoded. */
fun streamedPath(source: String, name: String) =
    "/api/inbox/upload/" + listOf(source, name).joinToString("/") { URLEncoder.encode(it, "UTF-8").replace("+", "%20") }

/** How an upload's reply counts, and the [Stop] it calls for when it is not about this file. */
fun judge(response: Response): Pair<Outcome, Stop?> {
    val code = response.code
    return when {
        code in 200..299 && ACCEPTED.containsMatchIn(response.body) -> Outcome.UPLOADED to null
        code == 409 -> Outcome.CONFLICT to null
        code == 413 -> Outcome.TOO_LARGE to null
        code == 400 -> Outcome.ERROR to null
        // A Timeline without the streamed route refuses the token on any other path.
        legacyRefusal(response) -> Outcome.TOO_LARGE to null
        code == 401 || code == 403 -> Outcome.ERROR to Stop.Rejected
        // The service always sends seconds; an hour is its whole window otherwise.
        code == 429 -> Outcome.ERROR to Stop.RateLimited(response.retryAfter?.trim()?.toLongOrNull() ?: 3600)
        else -> Outcome.ERROR to Stop.Failed
    }
}

fun detail(response: Response) =
    if (legacyRefusal(response)) "over 5 MiB; update Timeline to send it"
    else "HTTP ${response.code} ${response.body.take(200)}".trim()

private fun legacyRefusal(response: Response) =
    response.streamed && response.code == 403 && Regex(""""error"\s*:\s*"forbidden"""").containsMatchIn(response.body)

/** The upload endpoint's acknowledgement; any other 2xx (a login page, a wrong address) is not one. */
private val ACCEPTED = Regex(""""success"\s*:\s*true""")

private fun isRecording(file: Recording) = file.name.endsWith(".amr", ignoreCase = true)
