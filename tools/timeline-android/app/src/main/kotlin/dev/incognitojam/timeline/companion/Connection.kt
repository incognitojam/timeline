package dev.incognitojam.timeline.companion

import java.net.ConnectException
import java.net.NoRouteToHostException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URLDecoder
import java.net.UnknownHostException
import javax.net.ssl.SSLException

/**
 * What a `GET /api/upload/whoami` says about the connection, in the owner's terms. A failed name
 * lookup usually means the phone is off the tailnet; a connection that fails, that the Mac is
 * away. Reply text is never shown: only the documented fields and error codes.
 */
fun connectionStatus(host: String, response: Response?, error: Exception?): String {
    when (error) {
        null -> {}
        is UnknownHostException -> return "Can't find $host. Is Tailscale on, and is the address right?"
        is SocketTimeoutException, is ConnectException, is NoRouteToHostException ->
            return "Can't reach the Mac. Is it awake, with Remote Access on in Timeline?"
        is SSLException -> return "Secure connection to $host failed."
        else -> return "Can't connect (${error.javaClass.simpleName})."
    }
    val reply = checkNotNull(response) { "a check ends with a reply or an error" }
    return when (reply.code) {
        200 -> {
            val sources = Regex(""""sources"\s*:\s*\[([^\]]*)]""").find(reply.body)?.groupValues?.get(1)
            val label = jsonString(reply.body, "label")
            when {
                sources == null || label == null -> "Unexpected reply from $host. Is the address right?"
                "\"$SOURCE\"" !in sources && "\"$PIXEL_SOURCE\"" !in sources && "\"$WHATSAPP_SOURCE\"" !in sources -> "Connected, but token “$label” can't upload to $SOURCE."
                else -> "Connected to Timeline with token “$label”."
            }
        }
        401 -> "Token not recognised. It may be mistyped or revoked."
        403 -> when (jsonString(reply.body, "error")) {
            "login_mismatch" -> "Token refused: the phone is signed in to Tailscale as a different user."
            "tailnet_only" -> "Token refused: the request didn't come over the tailnet. Is Tailscale on?"
            // Timeline's public Funnel address answers this before looking at the token.
            null -> if (reply.body.trim() == "Forbidden") "Reached Timeline's public address, not the tailnet. Is Tailscale on?"
                else "Refused by $host (HTTP 403)."
            else -> "Refused by $host (HTTP 403)."
        }
        429 -> "Rate limited; try again later."
        else -> "Unexpected reply from $host: HTTP ${reply.code}."
    }
}

/** An older service can acknowledge the upload without knowing about import confirmations. */
fun confirmedImport(reply: Response): Long? {
    if (reply.code != 200) return null
    val value = jsonString(reply.body, "whatsappImportedAt") ?: return null
    return runCatching { java.time.Instant.parse(value).toEpochMilli() }.getOrNull()
}

/** A top-level JSON string field, unescaping only `\"` and `\\`; enough for whoami's label and error. */
private fun jsonString(body: String, field: String): String? =
    Regex(""""$field"\s*:\s*"((?:[^"\\]|\\.)*)"""").find(body)?.groupValues?.get(1)
        ?.replace(Regex("""\\(["\\])"""), "$1")

/**
 * The address and token from a `timeline-companion://setup?url=…&token=…` link, or null if it
 * isn't one. The address must be a bare origin, so what the owner confirms is where uploads go.
 */
fun parseSetupLink(link: String): Pair<String, String>? {
    val uri = runCatching { URI(link) }.getOrNull() ?: return null
    if (uri.scheme != "timeline-companion" || uri.host != "setup") return null
    val pairs = (uri.rawQuery ?: return null).split('&').map {
        val (key, value) = (it.split('=', limit = 2) + "").take(2)
        key to URLDecoder.decode(value, "UTF-8")
    }
    if (pairs.map { it.first }.let { it.size != it.toSet().size }) return null
    val params = pairs.toMap()
    val server = origin(params["url"] ?: return null) ?: return null
    val token = uploadToken(params["token"]) ?: return null
    return server to token
}

/** [text] trimmed, if it is an upload token; tokens are `tlu_` and URL-safe base64. */
fun uploadToken(text: CharSequence?): String? =
    text?.trim()?.toString()?.takeIf { Regex("tlu_[A-Za-z0-9_-]+").matches(it) }

/** How a saved token is shown: enough to tell two apart, never the whole secret. */
fun maskedToken(token: String) = if (token.length < 12) "saved" else "saved, ending …${token.takeLast(4)}"

/** `scheme://host[:port]` for an http(s) address with nothing else in it, or null. */
fun origin(address: String): String? {
    val uri = runCatching { URI(address.trim()) }.getOrNull() ?: return null
    val host = uri.host ?: return null
    if (uri.scheme !in setOf("https", "http") || uri.rawUserInfo != null || uri.rawQuery != null ||
        uri.rawFragment != null || uri.rawPath !in setOf("", "/")) return null
    return "${uri.scheme}://${host.lowercase()}" + if (uri.port == -1) "" else ":${uri.port}"
}
