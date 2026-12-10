package dev.incognitojam.timeline.companion

import java.io.IOException

/** The inbox source the Mac's configuration names for the call log (see docs/user/source-setup.md). */
const val CALLS_SOURCE = "phone-calls"

/** Calls up to this long before the newest one already sent go again, since a row can be written late. */
const val CALLS_OVERLAP_MILLIS = 24 * 60 * 60 * 1000L

/** Call-log files are split to stay under this, well inside the request limit. */
const val MAX_CALLS_FILE_BYTES = 4L * 1024 * 1024 + 512 * 1024

/**
 * One row of Android's call log. [id] is the provider's row id, which grows with each new row
 * whatever its date; [type] is `CallLog.Calls.TYPE`; [name] is the cached contact name.
 */
data class Call(val id: Long, val number: String, val date: Long, val durationSeconds: Long, val type: Int, val name: String?)

/**
 * The newest row and call date already accepted. New rows are found by id, so a call written late
 * or dated the same as the last one still goes; the date bounds the overlap sent with them.
 */
data class CallCursor(val id: Long, val date: Long)

/**
 * Calls in SMS Backup & Restore's format, which Timeline's `sms-backup-restore` parser reads. It
 * reads attributes quoted either way, so both quote characters are escaped, and it titles a call
 * with its number only when the name is `(Unknown)`.
 */
fun callsXml(calls: List<Call>): String = buildString {
    append("<?xml version='1.0' encoding='UTF-8' standalone='yes' ?>\n")
    append("<calls count=\"${calls.size}\">\n")
    for (call in calls) {
        append("  <call number=\"${escape(call.number)}\" duration=\"${call.durationSeconds}\" date=\"${call.date}\"")
        append(" type=\"${call.type}\" contact_name=\"${escape(call.name?.takeIf { it.isNotBlank() } ?: "(Unknown)")}\" />\n")
    }
    append("</calls>\n")
}

private fun escape(text: String) = buildString {
    var i = 0
    while (i < text.length) {
        val point = text.codePointAt(i)
        when (point) {
            '&'.code -> append("&amp;")
            '<'.code -> append("&lt;")
            '>'.code -> append("&gt;")
            '"'.code -> append("&quot;")
            '\''.code -> append("&apos;")
            // Characters XML 1.0 forbids, such as control characters and lone surrogates.
            else -> if (point == 0x9 || point == 0xA || point == 0xD || point in 0x20..0xD7FF ||
                point in 0xE000..0xFFFD || point in 0x10000..0x10FFFF) appendCodePoint(point) else append('\uFFFD')
        }
        i += Character.charCount(point)
    }
}

/** [calls] split into files of at most [maxBytes] each, oldest first. */
fun callFiles(calls: List<Call>, maxBytes: Long = MAX_CALLS_FILE_BYTES): List<ByteArray> {
    val files = mutableListOf<ByteArray>()
    var start = 0
    while (start < calls.size) {
        var end = calls.size
        var bytes = callsXml(calls.subList(start, end)).toByteArray()
        while (bytes.size > maxBytes) {
            check(end - start > 1) { "One call does not fit in a file" }
            end = start + (end - start) / 2
            bytes = callsXml(calls.subList(start, end)).toByteArray()
        }
        files += bytes
        start = end
    }
    return files
}

/**
 * Sends the call log's new rows, before any recording, so a recording named after a contact finds
 * its call. [calls] are the rows newer than [cursor] by id, and those from [CALLS_OVERLAP_MILLIS]
 * before its date on; nothing is sent unless one is new by id. Each file gets a fresh
 * `calls-<ms>.xml` name. [onSent] gets the new cursor once every file is accepted.
 */
fun sendCallLog(
    calls: List<Call>,
    cursor: CallCursor,
    now: Long,
    send: (name: String, file: ByteArray) -> Response,
    cancelled: () -> Boolean = { false },
    onSent: (CallCursor) -> Unit,
): Pair<List<FileResult>, Stop?> {
    val sorted = calls.sortedBy { it.date }
    if (sorted.none { it.id > cursor.id }) return emptyList<FileResult>() to null
    val results = mutableListOf<FileResult>()
    for ((index, file) in callFiles(sorted).withIndex()) {
        if (cancelled()) return results to Stop.Failed
        val name = "calls-${now + index}.xml"
        val response = try {
            send(name, file)
        } catch (e: IOException) {
            return results + FileResult(name, Outcome.ERROR, e.toString()) to Stop.Failed
        }
        val (outcome, stop) = judge(response)
        results += FileResult(name, outcome, if (outcome == Outcome.UPLOADED) "" else detail(response))
        // A token without the call-log source still uploads recordings.
        if (response.code == 403 && SCOPE_REFUSAL.containsMatchIn(response.body)) return results to null
        // The cursor stays put, so these rows go again next pass; only a refusal of the
        // token or connection stops the recordings too.
        if (outcome != Outcome.UPLOADED) return results to stop
    }
    onSent(CallCursor(maxOf(cursor.id, sorted.maxOf { it.id }), maxOf(cursor.date, sorted.last().date)))
    return results to null
}

internal val SCOPE_REFUSAL = Regex(""""error"\s*:\s*"source_(out_of_scope|not_token_eligible)"""")
