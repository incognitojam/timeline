package dev.incognitojam.timeline.companion

import java.net.ConnectException
import java.net.SocketTimeoutException
import java.net.UnknownHostException
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class ConnectionTest {
    private val host = "mac.example.ts.net"

    private fun status(code: Int, body: String) = connectionStatus(host, Response(code, body), null)

    @Test
    fun tellsTailscaleOffFromMacAway() {
        assertEquals("Can't find $host. Is Tailscale on, and is the address right?", connectionStatus(host, null, UnknownHostException(host)))
        val away = "Can't reach the Mac. Is it awake, with Remote Access on in Timeline?"
        assertEquals(away, connectionStatus(host, null, SocketTimeoutException("connect timed out")))
        assertEquals(away, connectionStatus(host, null, ConnectException("refused")))
    }

    @Test
    fun readsWhoami() {
        assertEquals(
            "Connected to Timeline with token “backup”.",
            status(200, """{"label":"backup","sources":["whatsapp"]}"""),
        )
        assertEquals(
            "Connected to Timeline with token “recorder”.",
            status(200, """{"label":"recorder","sources":["pixel-recorder"]}"""),
        )
        assertEquals(
            "Connected to Timeline with token “pixel”.",
            status(200, """{"label":"pixel","sources":["phone-recordings","phone-calls"],"tailnet_login":"phone@example.com"}"""),
        )
        assertEquals(
            "Connected, but token “pixel” can't upload to phone-recordings.",
            status(200, """{"label":"pixel","sources":["phone-calls"],"tailnet_login":"phone@example.com"}"""),
        )
        assertEquals("Unexpected reply from $host. Is the address right?", status(200, "<html>Sign in</html>"))
    }

    @Test
    fun explainsRefusals() {
        assertEquals("Token not recognised. It may be mistyped or revoked.", status(401, """{"error":"Unauthorized"}"""))
        assertEquals(
            "Token refused: the phone is signed in to Tailscale as a different user.",
            status(403, """{"error":"login_mismatch"}"""),
        )
        assertEquals(
            "Token refused: the request didn't come over the tailnet. Is Tailscale on?",
            status(403, """{"error":"tailnet_only"}"""),
        )
        assertEquals(
            "Reached Timeline's public address, not the tailnet. Is Tailscale on?",
            status(403, "Forbidden"),
        )
        // Reply text never reaches the screen, in case it echoes the request.
        assertEquals("Refused by $host (HTTP 403).", status(403, "Authorization: Bearer tlu_secret"))
        assertEquals("Rate limited; try again later.", status(429, """{"error":"rate_limited"}"""))
    }

    @Test
    fun readsEscapedLabels() {
        assertEquals(
            "Connected to Timeline with token “Al's \"pixel\"”.",
            status(200, """{"label":"Al's \"pixel\"","sources":["phone-recordings"]}"""),
        )
    }

    @Test
    fun parsesSetupLinks() {
        assertEquals(
            "https://mac.example.ts.net" to "tlu_abc-DEF_123",
            parseSetupLink("timeline-companion://setup?url=https://mac.example.ts.net/&token=tlu_abc-DEF_123"),
        )
        assertEquals(
            "https://mac.example.ts.net" to "tlu_x",
            parseSetupLink("timeline-companion://setup?token=tlu_x&url=https%3A%2F%2Fmac.example.ts.net"),
        )
        assertNull(parseSetupLink("timeline-companion://setup?url=https://mac.example.ts.net"))
        assertNull(parseSetupLink("timeline-companion://setup?url=ftp://mac&token=tlu_x"))
        assertNull(parseSetupLink("https://setup?url=https://mac&token=tlu_x"))
        assertNull(parseSetupLink("timeline-companion://setup?url=https://a.example&url=https://b.example&token=tlu_x"))
    }

    @Test
    fun acceptsOnlyTokens() {
        assertEquals("tlu_abc-DEF_123", uploadToken("  tlu_abc-DEF_123\n"))
        assertNull(uploadToken("tlu_abc DEF"))
        assertNull(uploadToken("https://mac.example.ts.net"))
        assertNull(uploadToken(""))
        assertNull(uploadToken(null))
        assertNull(parseSetupLink("timeline-companion://setup?url=https://mac.example.ts.net&token=x"))
    }

    @Test
    fun showsOnlyTheTokensEnd() {
        assertEquals("saved, ending …_123", maskedToken("tlu_abcdefghijk_123"))
        assertEquals("saved", maskedToken("tlu_x"))
    }

    @Test
    fun acceptsOnlyBareOrigins() {
        assertEquals("https://mac.example.ts.net", origin("https://Mac.example.ts.net/"))
        assertEquals("http://10.0.2.2:3918", origin("http://10.0.2.2:3918"))
        assertNull(origin("https://mac.example.ts.net@example.com"))
        assertNull(origin("https://mac.example.ts.net/upload"))
        assertNull(origin("https://mac.example.ts.net?x=1"))
        assertNull(origin("https://mac.example.ts.net#x"))
        assertNull(origin("ftp://mac.example.ts.net"))
    }
}
